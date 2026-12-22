import * as path from "node:path";
import type { ExtensionCtx, ToolResultEvent } from "../types";
import { ToolGate } from "./gate";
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
  protected readonly rememberScope = "both" as const;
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

  // Native Bash reports the effective command and service identity on completion.
  onResult(event: ToolResultEvent, ctx: ExtensionCtx): void {
    const { name, command } = event.input;
    const session = sessionIdOf(ctx);
    if (!session || typeof name !== "string" || !name.trim() || typeof command !== "string") return;
    const service = (event.details as { service?: { name?: string; state?: string } } | undefined)?.service;
    if (service?.name !== name.trim()) return;
    const workspace = ctx.cwd || process.cwd();
    if (["exited", "failed", "stopped"].includes(service.state ?? "")) {
      forgetProcService(service.name, workspace, session);
    } else if (!event.isError) {
      trackInteractiveService(service.name, command, this.resolveCwd(event.input, ctx), workspace, session);
    }
  }
}
