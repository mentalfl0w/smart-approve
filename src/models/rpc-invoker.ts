/**
 * Smart Approve — persistent RPC model invoker.
 *
 * Spawns ONE `omp --mode rpc` child process and reuses it for every
 * one-shot risk analysis, instead of cold-starting `omp -p` per call.
 * This amortizes extension loading (provider-retry-proxy, etc.) and
 * process startup across analyses.
 *
 * Protocol (docs/rpc.md):
 *   - `prompt` is acknowledged immediately; completion arrives via
 *     `agent_end` (messages) events
 *   - model switching (e.g. @smol -> @default) respawns the child with
 *     `--model`, since RPC `set_model` needs provider/modelId while our
 *     specs are role aliases
 *
 * The child is lazily spawned on first use and killed on session
 * shutdown. A crashed child is respawned on the next call.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as child_process from "node:child_process";
import * as readline from "node:readline";
import { withDeadline } from "./deadline";
import type { Logger } from "../runtime/logger";
import { currentModel, type CurrentModel } from "./current-model";
import {
  enqueueSerialized,
  extractAssistantText,
  shouldClearProcRef,
  shouldSettleAgentEnd,
} from "./analysis-policy";

interface RpcFrame {
  type: string;
  id?: string;
  command?: string;
  success?: boolean;
  error?: string;
  protocolVersion?: number;
  messages?: unknown;
  [k: string]: unknown;
}

interface PendingPrompt {
  current?: CurrentModel;
  awaitingState?: RpcFrame;
  verifiedStream?: boolean;
  resolve: (text: string | null) => void;
  reject: (error: Error) => void;
  /** Accumulated text_delta deltas from message_update frames, used when
   *  agent_end.messages carries no assistant text. */
  deltaBuffer: string;
}

interface PromptOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  fresh?: boolean;
  current?: CurrentModel;
  ompHost?: boolean;
}

function sameModel(model: unknown, expected: CurrentModel): boolean {
  const actual = currentModel(model);
  return actual?.key === expected.key && actual.selector === expected.selector;
}

export class RpcModelInvoker {
  private proc: child_process.ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private readonly shutdown = new AbortController();
  private disposed = false;
  private currentModel: string | null = null;
  private overlay: "none" | "normal" | "pinned" = "none";
  private seq = 0;
  private pending: PendingPrompt | null = null;
  private chain: Promise<string | null> = Promise.resolve(null);
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly bin: string;
  private readonly logger: Logger;
  private readonly idleTimeoutMs: number;
  private configDir: string | null = null;
  private configPath: string | null = null;

  /** @param idleTimeoutMs Reap the child after this long without prompts (0 = keep alive). */
  constructor(bin: string, logger: Logger, idleTimeoutMs: number) {
    this.bin = bin;
    this.logger = logger;
    this.idleTimeoutMs = idleTimeoutMs;
  }

  /** True when a spawn attempt has been made and the process is alive. */
  get isAlive(): boolean {
    return !!this.proc && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  /** Run a one-shot prompt on the given model spec. Returns raw text or null. */
  prompt(model: string, promptText: string, opts: PromptOptions): Promise<string | null> {
    const parent = opts.signal
      ? AbortSignal.any([this.shutdown.signal, opts.signal])
      : this.shutdown.signal;
    return withDeadline(opts.timeoutMs, parent, async (signal) => {
      // Expiring a queued request must never retire another request's worker.
      this.chain = enqueueSerialized(this.chain, async () => {
        if (signal.aborted) return null;
        const onAbort = () => this.kill();
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          return await this.runPrompt(model, promptText, { ...opts, signal });
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      });
      return this.chain;
    });
  }

  /** Retire the worker before releasing its slot to the next prompt. */
  private kill(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.proc && this.isAlive) {
      this.logger.log("rpc: killing model invoker process");
      const retiring = this.proc;
      retiring.kill("SIGTERM");
      const force = setTimeout(() => {
        if (retiring.exitCode === null && retiring.signalCode === null) retiring.kill("SIGKILL");
      }, 500);
      force.unref();
      retiring.once("exit", () => clearTimeout(force));
    }
    this.proc = null;
    this.rl?.close();
    this.rl = null;
    this.settle(null);
  }

  /** Kill the child and remove its process-local configuration overlay. */
  dispose(): void {
    this.disposed = true;
    this.shutdown.abort();
    this.kill();
    this.removeConfigOverlay();
  }

  // ── internals ─────────────────────────────────────────────────────

  private async runPrompt(
    model: string,
    promptText: string,
    opts: PromptOptions & { signal: AbortSignal },
  ): Promise<string | null> {
    if (this.disposed || opts.signal?.aborted) return null;

    // Restart only when this request owns the RPC slot, including fresh retries.
    const overlay = opts.ompHost ? (opts.current ? "pinned" : "normal") : "none";
    if (opts.fresh || model !== this.currentModel || overlay !== this.overlay || !this.isAlive) {
      this.logger.log(`rpc: restarting invoker (${this.currentModel ?? "(none)"} -> ${model})`);
      this.kill();
      if (overlay !== this.overlay) this.removeConfigOverlay();
      this.overlay = overlay;
      await this.spawn(model, opts.signal);
      if (this.disposed || opts.signal?.aborted) {
        this.kill();
        return null;
      }
    }

    // Cancel any pending idle reap — the child is active again.
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    const id = `sa-${++this.seq}`;
    this.logger.log(`rpc: prompt ${id} model=${model}`);

    const { promise, resolve, reject } = Promise.withResolvers<string | null>();
    const pending: PendingPrompt = { resolve, reject, deltaBuffer: "", current: opts.current };
    this.pending = pending;

    const proc = this.proc;

    const prompt = { id, type: "prompt", message: promptText };
    if (opts.current) {
      // Verify the worker before sending command text, even on reuse. The same
      // deadline and abort handler cover both the handshake and the verdict.
      pending.awaitingState = prompt;
      this.write({ id: `${id}-state`, type: "get_state" });
    } else {
      this.write(prompt);
    }

    return promise.finally(() => {
      // Only reap the child that served this prompt.
      if (proc && this.proc === proc && this.idleTimeoutMs > 0) {
        this.idleTimer = setTimeout(() => {
          this.logger.log(`rpc: idle ${this.idleTimeoutMs}ms, reaping child`);
          this.kill();
        }, this.idleTimeoutMs);
      }
    });
  }
  /** Create a private, process-local OMP config overlay disabling quota-reset waits. */
  private createConfigOverlay(): string {
    if (this.configPath) return this.configPath;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-omp-"));
    try {
      fs.chmodSync(dir, 0o700);
      const configPath = path.join(dir, "config.yaml");
      const retry = ["retry:", "  waitForUsageReset: false"];
      if (this.overlay === "pinned") {
        retry.push("  enabled: false", "  modelFallback: false", "  usageAwareFallback: false");
      }
      fs.writeFileSync(configPath, retry.join("\n") + "\n", {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      this.configDir = dir;
      this.configPath = configPath;
      return configPath;
    } catch (error) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
      throw error;
    }
  }

  private removeConfigOverlay(): void {
    if (!this.configDir) return;
    try {
      fs.rmSync(this.configDir, { recursive: true, force: true });
    } catch (error) {
      this.logger.log(`rpc: failed to remove temporary config overlay: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.configDir = null;
      this.configPath = null;
    }
  }


  /** Spawn the RPC child and wait for the ready frame. */
  private spawn(model: string, signal: AbortSignal): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const args = [
      "--mode", "rpc",
      "--model", model,
      "--no-tools",
      "--no-session",
      "--no-lsp",
      "--no-skills",
      "--no-rules",
      "--no-title",
      "--no-prewalk",
      "--no-pty",
      "--no-extensions",
      "--thinking=off",
      "--max-time=300",
    ];
    if (this.overlay !== "none") {
      args.push("--config", this.createConfigOverlay());
    }
    const proc = child_process.spawn(this.bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PI_MEMORY_BACKEND: "off" },
    });
    this.proc = proc;
    proc.stdin?.on("error", () => {
      if (this.proc === proc) this.kill();
    });
    this.currentModel = model;
    this.logger.log(`rpc: spawned ${this.bin} --mode rpc --model ${model} pid=${proc.pid}`);

    let stderrBuf = "";
    proc.stderr?.on("data", (d: Buffer) => {
      stderrBuf = (stderrBuf + d.toString()).slice(-2000);
    });

    const rl = readline.createInterface({ input: proc.stdout!, crlfDelay: Infinity });
    this.rl = rl;

    // Release the queue even if the child never emits ready or exits.
    const stopWaiting = () => resolve();
    signal.addEventListener("abort", stopWaiting, { once: true });
    let ready = false;
    const onLine = (line: string) => {
      if (this.proc !== proc) return;
      let frame: RpcFrame;
      try {
        frame = JSON.parse(line);
      } catch {
        return;
      }
      if (!ready) {
        if (frame.type === "ready") {
          ready = true;
          this.logger.log(`rpc: ready protocol=${frame.protocolVersion}`);
          resolve();
        }
        // ignore pre-ready frames
        return;
      }
      this.handleFrame(frame);
    };
    rl.on("line", onLine);

    proc.on("error", (err) => {
      this.logger.log(`rpc: spawn error: ${err.message}`);
      if (shouldClearProcRef(this.proc, proc)) {
        this.proc = null;
        this.rl = null;
        if (ready) this.failPending(`process error: ${err.message}`);
      }
      if (!ready) reject(err);
    });
    proc.on("exit", (code, signal) => {
      this.logger.log(`rpc: process exited code=${code} signal=${signal} stderr=${stderrBuf.slice(-500)}`);
      if (shouldClearProcRef(this.proc, proc)) {
        this.proc = null;
        this.rl = null;
        if (ready) this.failPending(`process exited (code ${code})`);
      }
      if (!ready) reject(new Error(`rpc process exited before ready (code ${code})`));
    });
    return promise.finally(() => signal.removeEventListener("abort", stopWaiting));
  }

  /** Validate the source of both streaming deltas and terminal verdicts. */
  private matchesCurrent(frame: RpcFrame, pending: PendingPrompt, expected: CurrentModel): boolean {
    const verified = (message: unknown) => {
      if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant") return false;
      return "provider" in message && "model" in message &&
        typeof message.provider === "string" && typeof message.model === "string" &&
        `${message.provider}/${message.model}` === expected.key;
    };
    if (frame.type === "config_update" && "model" in frame) return sameModel(frame.model, expected);
    if (frame.type === "message_start" || frame.type === "message_update" || frame.type === "message_end") {
      const message = frame.message as { role?: string } | undefined;
      if (message?.role === "assistant") {
        if (!verified(message)) return false;
        if (frame.type === "message_start") {
          pending.deltaBuffer = "";
          pending.verifiedStream = false;
        }
        if (frame.type === "message_end") pending.verifiedStream = true;
      } else if (frame.type === "message_update") {
        return false;
      }
    }
    if (frame.type === "agent_end" && shouldSettleAgentEnd({ isTerminal: frame.isTerminal })) {
      const messages = Array.isArray(frame.messages) ? frame.messages : [];
      const assistants = messages.filter(m => m?.role === "assistant");
      // A genuinely empty result still qualifies for one fresh-worker retry.
      if (!assistants.length) return !pending.deltaBuffer.trim() || pending.verifiedStream === true;
      return assistants.every(verified);
    }
    return true;
  }

  /** Dispatch an inbound frame after ready. */
  private handleFrame(frame: RpcFrame): void {
    const pending = this.pending;
    if (pending?.current) {
      const prompt = pending.awaitingState;
      if (prompt) {
        if (frame.type !== "response" || frame.command !== "get_state" || frame.id !== `${prompt.id}-state`) return;
        const state = frame.data as { model?: unknown } | undefined;
        if (frame.success === true && sameModel(state?.model, pending.current)) {
          pending.awaitingState = undefined;
          this.write(prompt);
        } else {
          pending.reject(new Error("RPC worker did not confirm the requested model and route"));
          this.kill();
        }
        return;
      }
      if (!this.matchesCurrent(frame, pending, pending.current)) {
        pending.reject(new Error("Missing or unexpected RPC assistant identity"));
        this.kill();
        return;
      }
    }
    switch (frame.type) {
      case "response": {
        if (frame.command === "prompt") {
          const agentInvoked = (frame.data as { agentInvoked?: boolean } | undefined)?.agentInvoked;
          if (agentInvoked === false) {
            // Local-only completion: no agent turn will start, so no
            // agent_end will arrive. Settle now instead of waiting out
            // the timeout.
            this.logger.log("rpc: prompt resolved locally (agentInvoked=false)");
            this.settle(null);
          } else if (frame.success !== true) {
            this.logger.log(`rpc: prompt rejected: ${frame.error}`);
            this.settle(null);
          }
        }
        break;
      }
      case "message_update": {
        // Accumulate streaming text deltas so an agent_end with an empty
        // messages array (the canonical protocol shape) still yields text.
        const ev = (frame as { assistantMessageEvent?: { type?: string; delta?: string } }).assistantMessageEvent;
        if (ev?.type === "text_delta" && typeof ev.delta === "string" && this.pending) {
          this.pending.deltaBuffer += ev.delta;
        }
        break;
      }
      case "agent_end": {
        if (!shouldSettleAgentEnd({ isTerminal: frame.isTerminal })) {
          this.logger.log("rpc: ignoring non-terminal agent_end");
          break;
        }
        const text = extractAssistantText(frame.messages, this.pending?.deltaBuffer ?? "");
        if (!text) {
          this.logger.log("rpc: agent_end with no assistant text");
        }
        this.settle(text || null);
        break;
      }
      case "prompt_result": {
        if ((frame as { agentInvoked?: boolean }).agentInvoked === false) {
          this.logger.log("rpc: prompt resolved locally (prompt_result)");
          this.settle(null);
        }
        break;
      }
      case "extension_error":
        this.logger.log(`rpc: extension_error: ${String(frame.error ?? "")}`);
        break;
      default:
        break;
    }
  }

  /** Settle the in-flight prompt. */
  private settle(text: string | null): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    p.resolve(text);
  }

  /** Fail the in-flight prompt (process death). */
  private failPending(reason: string): void {
    this.logger.log(`rpc: prompt failed: ${reason}`);
    this.settle(null);
  }

  /** Write one JSONL frame to the child stdin. */
  private write(frame: RpcFrame): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify(frame) + "\n");
  }
}
