import * as path from "node:path";
import { resolveFilesystemPathCandidates } from "../analysis/paths";

import type { ExtensionCtx, HostToolInfo } from "../types";
import { ToolGate } from "./gate";
import { EvalCodeBehaviorAnalyzer } from "../analysis/eval/analyze";
import { writeTargetsFor } from "../analysis/eval/write-targets";
import { prepareCell } from "../analysis/eval/source";
import type { EvalHostToolContext } from "../analysis/eval/bridge";
import { reviewCellWrites } from "../analysis/eval/write-review";
import { isUnresolvedCwd, UNRESOLVED_CWD } from "../analysis/shell/cwd";

/** Derive the Eval MCP surface from the live session-tool inventory.  OMP
 *  publishes `mcpServerName` for MCP-backed tools even while `mcp.evalNamespaces`
 *  keeps the tools out of the active top-level list. */
function collectEvalHostContext(
  tools: readonly HostToolInfo[] | undefined,
): EvalHostToolContext | undefined {
  if (!tools || tools.length === 0) return undefined;
  const mcpToolNames = new Set<string>();
  const mcpServerNames = new Set<string>();
  for (const tool of tools) {
    if (typeof tool.mcpServerName === "string" && tool.mcpServerName) {
      mcpServerNames.add(tool.mcpServerName);
      if (tool.name) mcpToolNames.add(tool.name);
    } else if (tool.name.startsWith("mcp__")) {
      mcpToolNames.add(tool.name);
    }
  }
  return mcpToolNames.size === 0 && mcpServerNames.size === 0
    ? undefined
    : { mcpToolNames, mcpServerNames };
}

export class EvalToolGate extends ToolGate {
  readonly toolName = "eval";
  protected readonly rememberScope = "session" as const;

  private readonly analyzer = new EvalCodeBehaviorAnalyzer();

  private hostToolContext(): EvalHostToolContext | undefined {
    try {
      return collectEvalHostContext(this.deps.hostTools?.());
    } catch {
      // Inventory is optional.  Direct `tool.mcp__*` names still match the
      // MCP prefix; namespace globals need the inventory to be recognized.
      return undefined;
    }
  }

  protected extractSubject(params: unknown): string {
    const p = params as { code?: unknown };
    return typeof p.code === "string" ? p.code : "";
  }

  protected resolveCwd(params: unknown, ctx: ExtensionCtx): string {
    let cwd: unknown;
    if (typeof params === "object" && params !== null && "cwd" in params) cwd = params.cwd;
    const base = ctx.cwd || process.cwd();
    if (typeof cwd !== "string" || !cwd) return base;
    if (isUnresolvedCwd(cwd)) return UNRESOLVED_CWD;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(cwd)) return cwd;
    const candidates = resolveFilesystemPathCandidates(cwd, base);
    return candidates[candidates.length - 1] ?? path.resolve(base, cwd);
  }

  protected analyze(subject: string, params: unknown, ctx: ExtensionCtx) {
    const language = typeof params === "object" && params !== null && "language" in params
      ? params.language === "py" ? "py" : "js"
      : undefined;
    const cwd = this.resolveCwd(params, ctx);
    const sessionCwd = ctx.cwd || process.cwd();
    const cell = prepareCell(subject, language);
    const writeTargets = writeTargetsFor(cell);
    const analysis = this.analyzer.analyzeCell(cell, writeTargets, cwd, sessionCwd, this.hostToolContext());
    return reviewCellWrites(analysis, writeTargets, cwd, sessionCwd, this.deps.protectedPathMatcher);
  }

  protected buildKey(subject: string, params?: unknown): string {
    const language = params && typeof params === "object" && "language" in params
      ? params.language : undefined;
    return JSON.stringify([language, subject]);
  }

  protected subjectDisplayLabel(): string {
    return this.deps.t.code;
  }

  protected promptSubjectLabel(): string {
    return this.deps.t.promptCode;
  }
}
