import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionCtx, ToolCallEvent, ToolResultEvent } from "../types";
import { resolveFilesystemPathCandidates } from "../analysis/paths";
import { UNRESOLVED_CWD, collectCdTargets, isUnresolvedCwd } from "../analysis/shell/cwd";
import { extractEvalWriteTargets } from "../analysis/eval/write-targets";
import { sessionIdOf } from "../runtime/session";
import {
  applyProcServiceMode,
  forgetProcService,
  getTrackedServiceCwd,
  procServiceKillName,
  procServiceModeChange,
  resolveTrackedServiceInput,
  setTrackedServiceCwd,
  type TrackedProcInput,
} from "./proc-input-guard";

/** Apply ordered literal chdir targets to a tracked service cwd. */
function applyCwdTargets(
  currentCwd: string,
  targets: string[],
  dynamic: boolean,
  conservativeEvalTargets: boolean,
): string {
  if (dynamic || isUnresolvedCwd(currentCwd)) return UNRESOLVED_CWD;
  let cwd = currentCwd;
  for (const target of targets) {
    if (conservativeEvalTargets && /[~$`]/.test(target)) return UNRESOLVED_CWD;
    const absolute = path.resolve(cwd, target);
    const candidates = resolveFilesystemPathCandidates(absolute, cwd);
    cwd = candidates[candidates.length - 1] ?? absolute;
    try {
      if (!fs.statSync(cwd).isDirectory()) return UNRESOLVED_CWD;
    } catch {
      return UNRESOLVED_CWD;
    }
  }
  return cwd;
}

function nextServiceCwd(input: TrackedProcInput, currentCwd: string): string {
  if (input.runtime === "shell") {
    const changes = collectCdTargets(input.command);
    return applyCwdTargets(currentCwd, changes.targets, changes.dynamic, false);
  }
  const changes = extractEvalWriteTargets(
    input.command,
    input.runtime === "python" ? "py" : "js",
  );
  return applyCwdTargets(currentCwd, changes.cwdPaths, changes.cwdDynamic, true);
}

/** Reuse the regular Bash/Eval gates for input sent to a tracked service. */
export function serviceCall(event: ToolCallEvent, ctx: ExtensionCtx) {
  const input = resolveTrackedServiceInput(
    event.input.path, event.input.content, ctx.cwd || process.cwd(), sessionIdOf(ctx),
  );
  if (!input) return;
  const { command, cwd, runtime } = input;
  if (runtime === "shell") return { tool: "bash", params: { command, cwd } } as const;
  const language = runtime === "python" ? "py" : "js";
  return { tool: "eval", params: { language, code: command, cwd } } as const;
}

export function onServiceResult(event: ToolResultEvent, ctx: ExtensionCtx): void {
  if (event.toolName !== "write" || event.isError) return;
  const workspace = ctx.cwd || process.cwd();
  const modeChange = procServiceModeChange(event.input.path, event.input.content);
  if (modeChange) {
    // detached/persist services stay routable after the owner session
    // ends, so their classification is retained for the host lifetime.
    applyProcServiceMode(
      modeChange.name,
      modeChange.mode,
      workspace,
      sessionIdOf(ctx),
    );
    return;
  }
  const killedName = procServiceKillName(event.input.path);
  // A kill result is authoritative for the project-unique service, so it
  // forgets regardless of which session observed it.
  if (killedName) {
    forgetProcService(killedName, workspace);
    return;
  }

  const processInput = resolveTrackedServiceInput(
    event.input.path,
    event.input.content,
    workspace,
    sessionIdOf(ctx),
  );
  if (!processInput) return;
  const currentCwd = getTrackedServiceCwd(processInput.name, workspace);
  if (currentCwd === undefined) return;
  const nextCwd = nextServiceCwd(processInput, currentCwd);
  if (nextCwd !== currentCwd) {
    setTrackedServiceCwd(processInput.name, nextCwd, workspace);
  }
}
