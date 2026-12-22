import type { ReviewContext } from "../models/context";
import type { RiskAnalysis } from "../types";
import type { I18n } from "../i18n";

export interface NativeDecisionInput {
  subject: string;
  tool: string;
  contextSection: ReviewContext;
}
export type NativeDecisionState = Record<string, string | string[]>;
export interface NativeDecisionChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}
export type NativeDecisionQuestions = Record<string, NativeDecisionChoiceQuestion>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function choice(value: unknown): unknown {
  return isRecord(value) && value.type === "choice" ? value.choice : undefined;
}

/** All backends use the same vocabulary. Partial answers can veto only. */
export function verdict(risk: unknown, authorization: unknown, legacy?: unknown): RiskAnalysis | null {
  if (typeof risk === "string") risk = risk.trim().toLowerCase();
  const r = risk === "low" || risk === "medium" || risk === "high" ? risk : undefined;
  const a = authorization === "in_scope" || authorization === "out_of_scope" || authorization === "unclear" ? authorization : undefined;
  if (typeof legacy === "string" && /^(deny|block|reject|no)$/i.test(legacy.trim())) return { risk: r, legacyVeto: true };
  if (legacy !== undefined && a !== "out_of_scope") return r ? { risk: r } : null;
  return r || a ? { risk: r, authorization: a } : null;
}

export class NativeDecisionProtocol {
  state({ tool, subject, contextSection }: NativeDecisionInput): NativeDecisionState {
    if (!contextSection.length) return { tool, subject };
    if (contextSection.every(turn => typeof turn === "string")) return { tool, subject, userRequests: contextSection };
    const dialogue = contextSection.map(turn => typeof turn === "string" ? "user: " + turn : "assistant: " + turn.assistant);
    return { tool, subject, dialogue };
  }

  questions(t: I18n): NativeDecisionQuestions {
    const d = t.nativeDecision;
    const ask = (text: string, criteria: Record<string, string>): NativeDecisionChoiceQuestion =>
      ({ type: "choice", instructions: d.classifyOnly + " " + text, criteria });
    return {
      risk: ask(d.riskInstructions, { low: d.riskLow, medium: d.riskMedium, high: d.riskHigh }),
      authorization: ask(d.authorizationInstructions, { in_scope: d.inside, out_of_scope: d.outside, unclear: d.unclear }),
    };
  }

  parse(result: unknown): RiskAnalysis | null {
    if (!isRecord(result) || ("stopReason" in result && result.stopReason !== "stop") || !isRecord(result.answers)) return null;
    const a = result.answers;
    return verdict(choice(a.risk), choice(a.authorization), "recommend" in a ? choice(a.recommend) ?? null : undefined);
  }
}
