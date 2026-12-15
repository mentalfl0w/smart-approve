import { executableSource } from "../analysis/shell/syntax";
import * as path from "node:path";
import { resolveFilesystemPathCandidates } from "../analysis/paths";
import type { ExtensionCtx, AgentToolResult, DangerAnalysis, ZodLike } from "../types";
import { ToolGate, type ToolUpdateCallback } from "./gate";
import { analyzeBashOperation, analyzeCommand } from "../analysis/shell/analyze";
import { sessionIdOf } from "../runtime/session";
import { forgetProcService, trackInteractiveService } from "./proc-input-guard";
import {
  UNRESOLVED_CWD_LABEL,
  isUnresolvedCwd,
  collectCdTargets,
  resolveCwdCandidate,
  resolveRequestedCwd,
  isExistingDirectory,
  resolveEffectiveCwd,
} from "../analysis/shell/cwd";

export class BashToolGate extends ToolGate {
  readonly toolName = "bash";
  protected readonly toolLabel = "Bash";
  protected readonly toolDescription =
    "Executes a bash command. Risky commands (force-push, rm -rf, " +
    "writes to system paths, etc.) are routed through the configured " +
    "review policy; the riskiest always require your confirmation. Safe " +
    "commands execute with zero interruption.";
  protected readonly rememberScope = "both" as const;
  protected get strict(): boolean | undefined { return true; }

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
    const cwd = this.resolveCwd(params, ctx);
    const leadingUnresolved = isUnresolvedCwd(cwd);
    const sessionBase = path.resolve(ctx.cwd || process.cwd());
    const sessionCandidates = resolveFilesystemPathCandidates(sessionBase, sessionBase);
    const sessionCwd = sessionCandidates[sessionCandidates.length - 1] ?? sessionBase;

    const analysis = leadingUnresolved
      // An unresolved cwd cannot vouch for relative targets; only absolute
      // temporary paths may be exempt from the recursive-delete check.
      ? analyzeCommand(subject, path.parse(process.cwd()).root, "")
      : analyzeBashOperation(subject, cwd, sessionCwd);

    let requiresUserApproval = analysis.requiresUserApproval;
    let denyTier = analysis.denyTier;
    let requiresConfirmation = analysis.requiresConfirmation ?? false;
    let memoryEligible = analysis.memoryEligible !== false;
    const behaviors = [...analysis.behaviors];
    const labels = [...analysis.labels];
    const merge = (extra: DangerAnalysis): void => {
      for (const behavior of extra.behaviors) {
        if (!behaviors.includes(behavior)) behaviors.push(behavior);
      }
      for (const label of extra.labels) {
        if (!labels.some((item) => item.en === label.en && item.zh === label.zh)) {
          labels.push(label);
        }
      }
      if (extra.requiresUserApproval) requiresUserApproval = true;
      if (extra.denyTier) denyTier = true;
      if (extra.requiresConfirmation) requiresConfirmation = true;
      if (extra.memoryEligible === false) memoryEligible = false;
    };

    const scanned = collectCdTargets(executableSource(subject));
    const initialCwd = resolveRequestedCwd(requestedCwd, sessionBase);
    const initialSentinel = isUnresolvedCwd(initialCwd);
    const initialVirtual = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(initialCwd);
    let chainUnknown =
      leadingUnresolved ||
      scanned.dynamic ||
      initialSentinel ||
      (initialVirtual && scanned.targets.length > 0);
    let chainTrusted =
      !leadingUnresolved && !scanned.dynamic && !initialSentinel && !initialVirtual;
    let currentCwd = initialCwd;
    for (const target of scanned.targets) {
      const absoluteTarget = path.isAbsolute(target);
      if (!chainTrusted) {
        if (!absoluteTarget) continue;
        // Once the relative chain is unknown, an absolute cd can still enter
        // a sensitive directory and must be checked independently.
        merge(analyzeBashOperation("", resolveCwdCandidate(target, sessionCwd), sessionCwd));
        continue;
      }
      const resolved = resolveCwdCandidate(path.resolve(currentCwd, target), currentCwd);
      // Check sensitivity before existence so a missing sensitive target still
      // requires user approval instead of downgrading to a generic confirmation.
      merge(analyzeBashOperation("", resolved, sessionCwd));
      if (isUnresolvedCwd(resolved) || !isExistingDirectory(resolved)) {
        chainTrusted = false;
        continue;
      }
      currentCwd = resolved;
    }
    if (!chainTrusted && scanned.targets.length > 0) chainUnknown = true;

    if (chainUnknown) {
      requiresConfirmation = true;
      denyTier = true;
      // The same command text can resolve to different paths when the
      // runtime working directory changes; a remembered decision would be
      // stale, so this operation is not memory-eligible.
      memoryEligible = false;
      if (!behaviors.includes("bash-unresolved-working-directory")) {
        behaviors.push("bash-unresolved-working-directory");
      }
      if (
        !labels.some(
          (item) => item.en === UNRESOLVED_CWD_LABEL.en && item.zh === UNRESOLVED_CWD_LABEL.zh,
        )
      ) {
        labels.push(UNRESOLVED_CWD_LABEL);
      }
    }

    return {
      ...analysis,
      behaviors,
      labels,
      requiresUserApproval,
      denyTier,
      requiresConfirmation,
      memoryEligible,
    };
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
