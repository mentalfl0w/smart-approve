import { SessionContextGatherer } from "../models/context";
import { SessionLifetimes } from "../runtime/session";
import { makeHarness } from "../tools/gate-harness";
import type { RiskAnalysis } from "../types";

/** In-memory history with both the message list and its parent links. */
export function approvalSession(cwd: string, analyzeResult?: RiskAnalysis) {
  const h = makeHarness({ mode: "auto", llmAnalysis: "auto-only", autoAskOnDeny: false }, { analyzeResult });
  h.ctx.cwd = cwd;
  h.deps.lifetimes = new SessionLifetimes();
  h.deps.contextGatherer = new SessionContextGatherer();
  const entries: { id: string; parentId: string | null; type: string; message: { role: string; content: string } }[] = [];
  const history = {
    getSessionId: () => "synthetic", getBranch: () => entries,
    getLeafId: () => entries.at(-1)?.id ?? null, getEntry: (id: string) => entries[Number(id)],
  };
  h.ctx.sessionManager = history;
  function append(content: string, role = "user") {
    entries.push({ id: String(entries.length), parentId: history.getLeafId(), type: "message", message: { role, content } });
  }
  return { h, append };
}
