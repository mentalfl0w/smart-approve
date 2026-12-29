import type { RiskAnalysis } from "../types";
import type { SmartApproveConfig } from "../runtime/config";

// This is the longest permitted lifetime. The call must still qualify.
export function logReview(config: SmartApproveConfig): "normal" | "turn" | "task" {
  if (config.requireTurnApprovalForLogs === true) return "turn";
  if (config.taskScopedApprovals !== true) return "normal";
  return config.mode === "interactive" && !config.reviewAll ? "task" : "turn";
}

export function turnReadsEnabled(config: SmartApproveConfig): boolean {
  return !!(config.taskScopedApprovals && config.consentReview && config.rememberDecisions &&
    !config.reviewAll && !config.requireTurnApprovalForLogs);
}

/** The preapproval choice discloses that later matches get one fresh review. */
export function preapprovalEnabled(config: SmartApproveConfig): boolean {
  return turnReadsEnabled(config) && config.contextMaxChars > 0 &&
    (config.llmAnalysis === true || (config.mode === "auto" && config.llmAnalysis === "auto-only"));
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
  reason: "ai-risk" | "ai-recommend" | "ai-low-impact";
}

export function requiresRiskReview(analysis: RiskAnalysis | null): boolean {
  return analysis?.risk === "high" && !analysis.legacyVeto &&
    (analysis.authorization === "in_scope" || analysis.authorization === "unclear");
}

export class AutoDecisionPolicy {
  constructor(private readonly config: SmartApproveConfig) {}

  decide(analysis: RiskAnalysis | null, lowImpact = false): PolicyDecision | null {
    if (analysis?.legacyVeto || analysis?.authorization === "out_of_scope")
      return { verdict: "block", reason: "ai-recommend" };
    const risk = analysis?.risk;
    if (risk === "high" || (risk === "medium" && this.config.autoBlockRisk === "medium"))
      return { verdict: "block", reason: "ai-risk" };
    if ((risk === "low" || risk === "medium") && analysis?.authorization === "in_scope")
      return { verdict: "allow", reason: "ai-risk" };
    if (risk === "low" && analysis?.authorization === "unclear" && lowImpact)
      return { verdict: "allow", reason: "ai-low-impact" };
    return null;
  }
}
