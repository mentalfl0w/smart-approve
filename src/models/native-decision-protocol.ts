import type { ReviewContext } from "../models/context";
import type { RiskAnalysis } from "../types";
import type { I18n } from "../i18n";
import type { ReviewEvidence } from "./reviewer";

export interface NativeDecisionInput {
  subject: string;
  tool: string;
  contextSection: ReviewContext;
  evidence?: ReviewEvidence;
}
export type NativeDecisionState = Record<string, string | string[] | boolean>;
export interface NativeDecisionChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}
export type NativeDecisionQuestions = Record<string, NativeDecisionChoiceQuestion>;

export const reviewRisks = ["low", "medium", "high"] as const;
const legacyAuthorizations = ["in_scope", "out_of_scope", "unclear"] as const;
export const consentAuthorizations = [...legacyAuthorizations, "confirmation_required", "prohibited"] as const;

export function isChoice<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return typeof value === "string" && (choices as readonly string[]).includes(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function choice(value: unknown): unknown {
  return isRecord(value) && value.type === "choice" ? value.choice : undefined;
}

/** All backends use the same vocabulary. Partial answers can veto only. */
export function verdict(risk: unknown, authorization: unknown, legacy?: unknown, explicitConstraints = false): RiskAnalysis | null {
  if (typeof risk === "string") risk = risk.trim().toLowerCase();
  const r = isChoice(risk, reviewRisks) ? risk : undefined;
  const a = isChoice(authorization, explicitConstraints ? consentAuthorizations : legacyAuthorizations) ? authorization : undefined;
  if (typeof legacy === "string" && /^(deny|block|reject|no)$/i.test(legacy.trim())) return { risk: r, legacyVeto: true };
  if (legacy !== undefined && a !== "out_of_scope" &&
      a !== "confirmation_required" && a !== "prohibited") return r ? { risk: r } : null;
  return r || a ? { risk: r, authorization: a } : null;
}

export class NativeDecisionProtocol {
  constructor(readonly explicitConstraints = false) {}

  state({ tool, subject, contextSection, evidence }: NativeDecisionInput): NativeDecisionState {
    const state: NativeDecisionState = { tool, subject };
    if (evidence) {
      state.cwd = evidence.cwd;
      if (evidence.projectRoot !== undefined) state.projectRoot = evidence.projectRoot;
      state.behaviors = evidence.behaviors;
      state.targets = evidence.targets;
      if (evidence.contentTruncated !== undefined) state.contentTruncated = evidence.contentTruncated;
      state.contextStatus = evidence.contextStatus;
    }
    if (contextSection.every(turn => typeof turn === "string")) {
      if (contextSection.length) state.userRequests = contextSection as string[];
    } else {
      state.dialogue = contextSection.map(turn => typeof turn === "string" ? "user: " + turn : "assistant: " + turn.assistant);
    }
    return state;
  }

  questions(t: I18n): NativeDecisionQuestions {
    const d = t.nativeDecision;
    const ask = (text: string, criteria: Record<string, string>): NativeDecisionChoiceQuestion =>
      ({ type: "choice", instructions: d.classifyOnly + " " + text, criteria });
    return {
      risk: ask(this.explicitConstraints ? `${d.riskInstructions} ${d.effectInstructions}` : d.riskInstructions,
        { low: d.riskLow, medium: d.riskMedium, high: d.riskHigh }),
      authorization: ask(this.explicitConstraints ? `${d.authorizationInstructions} ${d.consentInstructions}` : d.authorizationInstructions, {
        in_scope: d.inside, out_of_scope: this.explicitConstraints ? d.unapproved : d.outside, unclear: d.unclear,
        ...(this.explicitConstraints ? {
          confirmation_required: d.confirmationRequired, prohibited: d.prohibited,
        } : {}),
      }),
    };
  }

  outputInstruction(t: I18n): string {
    return this.explicitConstraints ? t.nativeDecision.consentOutput : t.promptOutput;
  }

  parseVerdict(risk: unknown, authorization: unknown, legacy?: unknown): RiskAnalysis | null {
    return verdict(risk, authorization, legacy, this.explicitConstraints);
  }

  parse(result: unknown): RiskAnalysis | null {
    if (!isRecord(result) || ("stopReason" in result && result.stopReason !== "stop") || !isRecord(result.answers)) return null;
    const a = result.answers;
    return this.parseVerdict(choice(a.risk), choice(a.authorization), "recommend" in a ? choice(a.recommend) ?? null : undefined);
  }
}
