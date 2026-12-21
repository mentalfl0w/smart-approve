import * as path from "node:path";
import type { ExtensionCtx, AgentToolResult, ZodLike } from "../types";
import { ToolGate, type ToolUpdateCallback } from "./gate";
import { analyzeBashOperation } from "../analysis/shell/analyze";
import { sessionIdOf } from "../runtime/session";
import { forgetProcService, trackInteractiveService } from "./proc-input-guard";
import {
  resolveCwdCandidate,
  resolveRequestedCwd,
  resolveEffectiveCwd,
} from "../analysis/shell/cwd";

export class BashToolGate extends ToolGate {
  readonly toolName = "bash";
  protected readonly toolLabel = "Bash";
  protected readonly toolDescription =
    "Executes a bash command. Risky commands (force-push, rm -rf, " +
    "writes to system paths, etc.) are routed through the configured " +
    "review policy; the riskiest always require your confirmation. Safe " +
    "commands execute with zero interruption. For repeated SSH diagnostics, prefer a direct " +
    "ssh call with the known literal destination and a quoted, static remote command. " +
    "Session rules cannot bind a shell variable as the destination. " +
    "Keep dependent pipelines and conditional steps together. Never split a command to avoid review.";
  protected readonly rememberScope = "both" as const;
  protected get strict(): boolean | undefined { return true; }

  override async execute(
    params: unknown, signal: AbortSignal | undefined, onUpdate: ToolUpdateCallback, ctx: ExtensionCtx,
  ): Promise<AgentToolResult> {
    // Capture the caller's tool data, including nested service readiness options,
    // once before any await. Review and native delegation share this snapshot.
    return super.execute(structuredClone(params), signal, onUpdate, ctx);
  }

  protected buildSchema(zod: ZodLike): unknown {
    return zod.object({
      command: zod.string().describe("The bash command to execute"),
      timeout: zod.number().optional().describe("Timeout in seconds (max 3600)"),
      cwd: zod.string().optional().describe("Working directory"),
    });
  }

  protected extractSubject(params: unknown): string {
    if (typeof params !== "object" || params === null || !("command" in params)) return "";
    return typeof params.command === "string" ? params.command : "";
  }

  protected resolveCwd(params: unknown, ctx: ExtensionCtx): string {
    const raw = typeof params === "object" && params !== null
      ? params as Record<string, unknown>
      : {};
    return resolveEffectiveCwd(
      typeof raw.command === "string" ? raw.command : "",
      typeof raw.cwd === "string" ? raw.cwd : undefined,
      ctx.cwd || process.cwd(),
    );
  }

  protected analyze(subject: string, params: unknown, ctx: ExtensionCtx) {
    const rawParams = typeof params === "object" && params !== null
      ? params as Record<string, unknown>
      : {};
    const requestedCwd = typeof rawParams.cwd === "string" ? rawParams.cwd : undefined;
    const base = path.resolve(ctx.cwd || process.cwd());
    const initial = resolveRequestedCwd(requestedCwd, base);
    // The command analyzer applies the leading cd itself. Only the grant
    // key and tracked service use the directory after that cd.
    return analyzeBashOperation(subject, initial, resolveCwdCandidate(base, base));
  }

  protected buildKey(subject: string): string {
    return subject;
  }

  protected subjectDisplayLabel(): string {
    return this.deps.t.command;
  }

  protected promptSubjectLabel(): string {
    return this.deps.t.promptCommand;
  }

  /** Empty command → "(no command)", matching the native tool's shape. */
  protected async onEmpty(): Promise<AgentToolResult> {
    return { content: [{ type: "text", text: "(no command)" }] };
  }

  protected async delegate(
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ToolUpdateCallback,
    ctx: ExtensionCtx,
  ): Promise<AgentToolResult> {
    if (!ctx.invokeTool) {
      this.deps.logger.log("bash: ctx.invokeTool unavailable — cannot delegate");
      return {
        content: [{ type: "text", text: "Error: native bash tool delegation unavailable in this host" }],
        details: { error: "invokeTool-unavailable" },
        isError: true,
      };
    }

    // Tool schemas guarantee an object; retain the native input unchanged so
    // OMP's async, PTY, and named-service fields reach the built-in.
    const nativeParams = params as Record<string, unknown>;
    const serviceName = typeof nativeParams.name === "string" && nativeParams.name.trim()
      ? nativeParams.name.trim()
      : undefined;
    const command = typeof nativeParams.command === "string" ? nativeParams.command : "";
    const workspaceCwd = ctx.cwd || process.cwd();
    const sessionId = sessionIdOf(ctx);
    try {
      const result = await ctx.invokeTool(nativeParams, { signal, onUpdate });
      if (serviceName && sessionId) {
        const details = result.details;
        const service = details && typeof details === "object" && "service" in details
          ? details.service
          : undefined;
        const serviceNameFromResult =
          service && typeof service === "object" && "name" in service ? service.name : undefined;
        const state =
          service && typeof service === "object" && "state" in service ? service.state : undefined;
        const terminal = ["exited", "failed", "stopped"].includes(String(state));
        if (serviceNameFromResult === serviceName) {
          if (terminal) {
            // The public service exited; retained registrations ignore owner checks.
            forgetProcService(serviceName, workspaceCwd, sessionId);
          } else {
            trackInteractiveService(
              serviceName,
              command,
              this.resolveCwd(params, ctx),
              workspaceCwd,
              sessionId,
            );
          }
        }
      }
      return result;
    } catch (error) {
      // A thrown invocation does not prove the public service exited.
      // Keep any existing registration rather than untrack a routable name.
      throw error;
    }
}
}
