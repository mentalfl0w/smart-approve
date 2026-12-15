/**
 * Smart Approve extension entry point.
 *
 * OMP Bash/Eval use same-name native wrappers. Pi keeps native tools and gates
 * them through tool_call; protected paths and tracked proc stdin use the same
 * pre-execution hook on both hosts.
 */

import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCtx,
  HostToolInfo,
  ToolCallEvent,
  ToolResultEvent,
} from "./types";
import { Logger } from "./runtime/logger";
import { detectLang, getI18n } from "./i18n";
import { ProtectedPathMatcher } from "./analysis/paths";
import { SessionLifetimes, sessionIdOf } from "./runtime/session";
import { ConfigStore, getConfigDir } from "./runtime/config";
import { AllowList } from "./approval/allowlist";
import { SessionContextGatherer } from "./models/context";
import { HostResolver, ModelInvoker } from "./models/reviewer";
import { AutoDecisionPolicy } from "./approval/policy";
import { ModeManager, type CoverageSummary } from "./runtime/mode-manager";
import { BashToolGate } from "./tools/bash-tool";
import { EvalToolGate } from "./tools/eval-tool";
import { FileToolGate } from "./tools/file-tool";
import { onServiceResult, serviceCall } from "./tools/proc-events";
import { forgetSessionServices } from "./tools/proc-input-guard";
import type { ToolGate } from "./tools/gate";

function findNativeTool(tools: HostToolInfo[] | undefined, name: string): HostToolInfo | undefined {
  return tools?.find((tool) => tool.name === name && tool.sourceInfo?.source === "builtin");
}

/**
 * Smart Approve extension orchestrator.
 *
 * Thin by design: each concern lives in its own class; this class only
 * constructs the collaborators and routes the two interception surfaces
 * (shadowed tools + tool_call events) through them.
 */
class SmartApprove {
  private readonly logger: Logger;
  private readonly lang = detectLang();
  private readonly t = getI18n(this.lang);
  private readonly configStore: ConfigStore;
  private readonly lifetimes = new SessionLifetimes();
  private readonly allowList: AllowList;
  private readonly modelInvoker: ModelInvoker;
  private readonly files: FileToolGate;
  private readonly coverage: CoverageSummary;
  private readonly modeManager: ModeManager;
  private readonly bashGate: BashToolGate;
  private readonly evalGate: EvalToolGate;
  private readonly eventGate = { bash: false, eval: false };
  private procInputEnabled = false;
  private hostSessionId: string | undefined;
  private toolsInitialized = false;

  constructor(private readonly pi: ExtensionAPI) {
    const dir = getConfigDir(pi);
    this.logger = new Logger(path.join(dir, "logs"));
    this.configStore = new ConfigStore(this.logger, dir);
    this.allowList = new AllowList(this.configStore.allowListPath);
    const pathMatcher = new ProtectedPathMatcher(this.configStore.config.protectedPaths);
    const host = new HostResolver(this.logger);
    this.modelInvoker = new ModelInvoker(
      host, this.logger,
      this.configStore.config.analysisTimeoutMs,
      this.configStore.config.rpcIdleTimeoutMs,
    );
    this.coverage = { bash: false, eval: false, procInput: "false", protectedPaths: false };
    this.modeManager = new ModeManager(this.configStore, this.logger, this.coverage);
    const shared = {
      isEnabled: (ctx: ExtensionCtx) => this.modeManager.enabled(sessionIdOf(ctx)),
      config: this.configStore.config,
      allowList: this.allowList,
      lifetimes: this.lifetimes,
      contextGatherer: new SessionContextGatherer(this.logger),
      modelInvoker: this.modelInvoker,
      policy: new AutoDecisionPolicy(this.configStore.config),
      logger: this.logger,
      lang: this.lang,
      t: this.t,
      protectedPathMatcher: pathMatcher,
      hostTools: () => this.pi.getAllTools?.() ?? [],
    };
    this.bashGate = new BashToolGate(shared);
    this.evalGate = new EvalToolGate(shared);
    this.files = new FileToolGate(shared, pathMatcher);
  }

  private async beforeCall(event: ToolCallEvent, ctx: ExtensionCtx) {
    const { toolName, input } = event;
    const check = async (gate: ToolGate, params: unknown) => {
      const result = await gate.authorize(params, ctx.signal, ctx);
      if (!result.allowed) {
        return { block: true, reason: result.result.content[0]?.text || "Blocked by Smart Approve" };
      }
    };
    if (toolName === "bash" && this.eventGate.bash) return check(this.bashGate, input);
    if (toolName === "eval" && this.eventGate.eval) return check(this.evalGate, input);
    if (toolName === "write" && this.procInputEnabled) {
      const call = serviceCall(event, ctx);
      if (call?.tool === "bash") return check(this.bashGate, call.params);
      if (call?.tool === "eval" && this.configStore.config.coverage.eval) {
        return check(this.evalGate, call.params);
      }
    }
    if (["write", "edit", "apply_patch", "ast_edit"].includes(toolName) &&
        this.modeManager.enabled(sessionIdOf(ctx))) {
      return this.files.authorize(event, ctx);
    }
  }

  register(): void {
    this.pi.on("tool_call", (event, ctx) => this.beforeCall(event, ctx));
    this.pi.on("tool_result", async (event: ToolResultEvent, ctx: ExtensionCtx) => {
      if (this.procInputEnabled) onServiceResult(event, ctx);
    });

    this.pi.on("session_start", async (_event, ctx: ExtensionCtx) => {
      this.hostSessionId = sessionIdOf(ctx);
      this.modeManager.start(this.hostSessionId);
      this.initializeHostTools(ctx);
      this.updateStatus(ctx);
      // The unified flow no longer auto-allows operations without a model
      // verdict.  Tell users who explicitly configured the deprecated key
      // instead of silently changing its effect.
      if (this.configStore.wasConfigured("autoFallback")) {
        ctx.ui.notify?.(this.t.autoFallbackDeprecated, "warning");
      }
    });

    this.pi.registerCommand("smart-approve", {
      description: "Manage approval mode and session review (auto|interactive|off|on|status, --persist for off/on)",
      handler: async (args: unknown, ctx: ExtensionCtx) => {
        await this.handleCommand(args, ctx);
      },
    });

    this.pi.on("session_switch", (_event, ctx) => {
      this.endSession(this.hostSessionId);
      this.hostSessionId = sessionIdOf(ctx);
      this.modeManager.start(this.hostSessionId);
      ctx.ui.setStatus("smart-approve", undefined);
      this.updateStatus(ctx);
    });

    this.pi.on("session_shutdown", (_event, ctx) => {
      const id = sessionIdOf(ctx) ?? this.hostSessionId;
      this.endSession(id);
      if (this.hostSessionId === id) this.hostSessionId = undefined;
    });
  }

  private endSession(id?: string): void {
    this.lifetimes.end(id);
    this.modeManager.end(id);
    this.allowList.endSession(id);
    forgetSessionServices(id);
    this.modelInvoker.dispose();
  }

  /** Runtime actions such as getAllTools() are unavailable during factory loading. */
  private initializeHostTools(ctx: ExtensionCtx): void {
    if (this.toolsInitialized) return;
    this.toolsInitialized = true;

    const toolInventory = this.pi.getAllTools?.();
    const nativeBash = findNativeTool(toolInventory, "bash");
    const nativeEval = findNativeTool(toolInventory, "eval");
    const nativeWrite = findNativeTool(toolInventory, "write");
    const sessionId = sessionIdOf(ctx);
    this.hostSessionId = sessionId;

    if (!toolInventory) {
      this.bashGate.register(this.pi);
      this.coverage.bash = true;
      if (this.configStore.config.coverage.eval) {
        this.evalGate.register(this.pi);
        this.coverage.eval = true;
      }
    } else if (nativeBash && nativeEval) {
      this.bashGate.register(this.pi, nativeBash);
      this.coverage.bash = true;
      if (this.configStore.config.coverage.eval) {
        this.evalGate.register(this.pi, nativeEval);
        this.coverage.eval = true;
      }
      // Proc stdin tracking needs both a public proc:// write target and a
      // stable session id for ownership/cleanup.
      this.procInputEnabled = nativeWrite !== undefined && sessionId !== undefined;
      this.coverage.procInput = this.procInputEnabled
        ? this.coverage.eval ? "tracked" : "shell-only"
        : "false";
    } else {
      this.eventGate.bash = toolInventory.some((tool) => tool.name === "bash");
      this.eventGate.eval =
        this.configStore.config.coverage.eval && toolInventory.some((tool) => tool.name === "eval");
      this.coverage.bash = this.eventGate.bash;
      this.coverage.eval = this.eventGate.eval;
      // Fallback hosts may still expose the public write tool and a stable
      // session id even when the native Bash/Eval wrappers are incomplete.
      this.procInputEnabled = nativeWrite !== undefined && sessionId !== undefined;
      this.coverage.procInput = this.procInputEnabled
        ? this.coverage.eval ? "tracked" : "shell-only"
        : "false";
    }

    this.coverage.protectedPaths =
      !toolInventory ||
      this.coverage.eval ||
      toolInventory.some((tool) => ["write", "edit", "apply_patch", "ast_edit"].includes(tool.name));
  }

  // ── slash command: /smart-approve [auto|interactive|off|on|status] ─

  private updateStatus(ctx: ExtensionCtx): void {
    const enabled = this.modeManager.enabled(sessionIdOf(ctx));
    ctx.ui.setStatus("smart-approve-mode", enabled ? this.configStore.config.mode : "off");
  }

  private async handleCommand(args: unknown, ctx: ExtensionCtx): Promise<void> {
    const arg = String(args ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    const sessionId = sessionIdOf(ctx);
    const toggle = /^(on|off)( --persist)?$/.exec(arg);
    if (arg === "" || arg === "auto" || arg === "interactive") {
      const { mode, saved } = this.modeManager.setMode(arg || undefined);
      const active = this.modeManager.enabled(sessionId);
      ctx.ui.notify?.(active ? this.t.modeSwitched(mode) : this.t.modeWhileOff(mode), active ? "info" : "warning");
      if (!saved) ctx.ui.notify?.(this.t.saveFailed, "warning");
    } else if (toggle) {
      const enabled = toggle[1] === "on";
      const persist = !!toggle[2];
      if (persist && !enabled) {
        const lifetime = this.lifetimes.signal(sessionId);
        if (!ctx.hasUI || !(await ctx.ui.confirm(this.t.disableTitle, this.t.disableBody)) ||
            lifetime.aborted || ctx.signal?.aborted || sessionIdOf(ctx) !== sessionId) {
          ctx.ui.notify?.(this.t.disableCancelled, "warning");
          return;
        }
      }
      const ok = this.modeManager.setEnabled(sessionId, enabled, persist);
      ctx.ui.notify?.(this.t.enabledSwitched(enabled, persist && ok), enabled ? "info" : "warning");
      if (!ok) ctx.ui.notify?.(this.t.saveFailed, "warning");
    } else if (arg === "status") {
      ctx.ui.notify?.(this.modeManager.status(sessionId), "info");
    } else {
      ctx.ui.notify?.(this.t.cmdHelp, "info");
    }
    this.updateStatus(ctx);
  }


}

// Extension host expects a default export: (pi) => void, registering hooks.
export default function smartApprove(pi: ExtensionAPI): void {
  new SmartApprove(pi).register();
}
