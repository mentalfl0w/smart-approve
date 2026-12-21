import type { RiskAnalysis } from "../types";
import type { SmartApproveConfig } from "../runtime/config";

// This is the longest permitted lifetime. The call must still qualify.
export function logReview(config: SmartApproveConfig): "normal" | "turn" | "task" {
  if (config.requireTurnApprovalForLogs === true) return "turn";
  if (config.taskScopedApprovals !== true) return "normal";
  return config.mode === "interactive" && !config.reviewAll ? "task" : "turn";
}

export type NoUIReason = "mandatory" | "interactive" | "headless-disabled";

type ReviewPlan =
  | { kind: "blocked"; reason: NoUIReason }
  | { kind: "human" }
  | { kind: "auto"; askOnDeny: boolean; askOnMissing: boolean };

/** Decide who may authorize this request before spending a model call.
 * A switch to interactive takes effect immediately. A pending human review
 * stays human even if the operator enables auto while the model is running. */
export function reviewPlan(
  config: Pick<SmartApproveConfig, "mode" | "autoInHeadless" | "autoAskOnDeny">,
  hasUI: boolean,
  mandatory: boolean,
  initialMode = config.mode,
): ReviewPlan {
  if (mandatory || config.mode === "interactive" || initialMode === "interactive") {
    return hasUI ? { kind: "human" }
      : { kind: "blocked", reason: mandatory ? "mandatory" : "interactive" };
  }
  if (!hasUI && !config.autoInHeadless) return { kind: "blocked", reason: "headless-disabled" };
  return { kind: "auto", askOnDeny: hasUI && config.autoAskOnDeny, askOnMissing: hasUI };
}

/** The same policy drives model calls and host configuration hints. */
export function usesModel(setting: SmartApproveConfig["llmAnalysis"], plan: ReviewPlan): boolean {
  return plan.kind !== "blocked" && (setting === true || (setting === "auto-only" && plan.kind === "auto"));
}

/** One resolved verdict for the auto-mode path. */
export interface PolicyDecision {
  verdict: "allow" | "block";
  /** Stable machine id for logging; not user-facing. */
  reason: "ai-risk" | "ai-recommend";
}

function normalizeRisk(raw: string | undefined): "low" | "medium" | "high" | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return v === "low" || v === "medium" || v === "high" ? v : null;
}

function normalizeRecommend(raw: string | undefined): "allow" | "deny" | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "allow" || v === "approve" || v === "yes") return "allow";
  if (v === "deny" || v === "block" || v === "reject" || v === "no") return "deny";
  return null;
}

/**
 * Auto-mode decision policy.
 *
 * Rules:
 *  - recommend = deny        -> block (explicit model veto)
 *  - risk >= autoBlockRisk   -> block ("high" always blocks; "medium" also
 *    blocks when autoBlockRisk is "medium")
 *  - risk = high but recommend = allow -> block (contradiction resolves to
 *    the stricter signal; the command text is untrusted input)
 *  - no usable verdict       -> null (the flow asks the user or blocks)
 */
export class AutoDecisionPolicy {
  constructor(private readonly config: SmartApproveConfig) {}

  /** Decide from a model analysis.  null means "no usable verdict". */
  decide(analysis: RiskAnalysis | null): PolicyDecision | null {
    const recommend = normalizeRecommend(analysis?.recommend);
    const risk = normalizeRisk(analysis?.risk);

    if (recommend === "deny") return { verdict: "block", reason: "ai-recommend" };

    if (risk === "high") return { verdict: "block", reason: "ai-risk" };
    if (risk === "medium" && this.config.autoBlockRisk === "medium") {
      return { verdict: "block", reason: "ai-risk" };
    }

    // A veto stands on its own. Allow needs agreement on both fields.
    if (recommend === "allow" && risk !== null) return { verdict: "allow", reason: "ai-risk" };

    return null;
  }
}
