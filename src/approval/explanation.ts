import type { I18n } from "../i18n";
import type { RiskAnalysis } from "../types";
import type { PolicyDecision } from "./policy";

/** Never let model prose add terminal controls or extra dialog rows. */
export function reviewText(text?: string): string {
  return (text ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim()
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----.*$/i, "[redacted]")
    .replace(/\b(?:bearer\s+|(?:api[_-]?key|token|password|passwd|secret|authorization)["']?\s*[:=]\s*)(?:bearer\s+)?(?:"[^"]*"|'[^']*'|\S+)/gi, "[redacted]")
    .replace(/(?:https?|ssh):\/\/\S+|(?:^|\s)(?:~?\/|[A-Za-z]:\\)\S+|[\w.+-]+@[\w.-]+|[\w+/.=-]{24,}/gi, " [redacted]")
    .slice(0, 480);
}

export function modelExplanation(analysis: RiskAnalysis, t: I18n): string {
  const summary = reviewText(analysis.summary);
  const detail = reviewText(analysis.detail);
  return [summary !== detail && summary, detail || t.review.missingDetail].filter(Boolean).join(" ");
}

export function policyExplanation(analysis: RiskAnalysis, decision: PolicyDecision | null, t: I18n): string {
  const r = t.review;
  if (analysis.legacyVeto) return r.veto;
  if (analysis.authorization === "out_of_scope") return r.outside;
  if (decision?.reason === "ai-low-impact") return r.lowImpact;
  if (decision?.verdict === "allow") return r.inScope;
  if (decision?.verdict === "block") return analysis.risk === "high" && analysis.authorization ? r.high : r.threshold;
  return analysis.risk && analysis.authorization === "unclear" ? r.unclear : r.incomplete;
}

// The lifetime signal is unique to one host session and replaced on switch.
// Store only presentation text, never raw subjects, targets, or conversation.
const recent = new WeakMap<AbortSignal, string[]>();

export function rememberReview(owner: AbortSignal, entry: string): void {
  if (owner.aborted) return;
  let entries = recent.get(owner);
  if (!entries) recent.set(owner, entries = []);
  entries.unshift(entry);
  if (entries.length > 20) entries.pop();
}

export function reviewHistory(owner: AbortSignal, t: I18n): string {
  const entries = !owner.aborted && recent.get(owner);
  return entries ? `${t.review.history}\n${entries.join("\n\n")}` : t.review.empty;
}
