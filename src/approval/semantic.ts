import type { RiskAnalysis, SemanticReview } from "../types";

export function cleanRule(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
  return value.trim() || undefined;
}

const RULE_JSON_BUDGET = 4096;
type Rule = SemanticReview["rules"][number];

interface SessionRule {
  rule: Rule;
  jsonChars: number;
  cwd: string;
  model: string;
}

/** Keep the local directory out of the reviewer's copy. IDs are never recycled:
 * revoking and re-adding a rule must not revive an in-flight match. */
export class SemanticRules {
  private readonly sessions = new Map<string, SessionRule[]>();
  private nextId = 1;

  list(sessionId?: string): readonly Readonly<SessionRule>[] {
    return sessionId ? this.sessions.get(sessionId) ?? [] : [];
  }

  review(
    sessionId: string, cwd: string,
    { scope, operations, operationScopes }: Pick<SemanticReview, "scope" | "operations" | "operationScopes">,
    model: string,
  ): SemanticReview {
    const session = this.list(sessionId);
    const rules: Rule[] = [];
    let remaining = RULE_JSON_BUDGET - 2; // Array brackets, then commas between complete entries.
    let rulesOmitted = false;
    const include = (entry: Readonly<SessionRule>) => {
      const cost = entry.jsonChars + (rules.length ? 1 : 0);
      if (cost > remaining) {
        rulesOmitted = true;
        return false;
      }
      remaining -= cost;
      rules.push(entry.rule);
      return true;
    };

    // Reserve a candidate for each executable before filling up on one busy scope.
    const scopes = operationScopes && new Set(operationScopes);
    let reserved: Map<string, Rule> | undefined;
    if (scopes && scopes.size > 1) {
      reserved = new Map();
      for (let i = session.length - 1; i >= 0 && reserved.size < scopes.size; i--) {
        const entry = session[i];
        const key = entry.rule.scope;
        if (entry.cwd !== cwd || entry.model !== model || !scopes.has(key) || reserved.has(key)) continue;
        if (include(entry)) reserved.set(key, entry.rule);
      }
    }
    for (let i = session.length - 1; i >= 0; i--) {
      const entry = session[i];
      const key = entry.rule.scope;
      if (entry.cwd !== cwd || entry.model !== model || reserved?.get(key) === entry.rule) continue;
      if (key === scope || scopes?.has(key)) include(entry);
    }
    return { scope, rules: rules.reverse(), rulesOmitted, operations, operationScopes };
  }

  coverage(sessionId: string, review: SemanticReview, analysis: RiskAnalysis): {
    covered: boolean; missing?: string[];
  } {
    // Only accept IDs offered on this call and still live after inference.
    const live = this.list(sessionId);
    const matches = (id: string | null | undefined, scope: string | undefined) =>
      review.rules.some(rule => rule.id === id && rule.scope === scope) && live.some(entry => entry.rule.id === id);
    const { operations, operationScopes, scope } = review;
    if (!operations) return { covered: matches(analysis.matchedRuleId, scope) };

    const ids = analysis.operationRuleIds;
    if (!ids || ids.length !== operations.length) return { covered: false };
    const workflow = analysis.matchedRuleId;
    const missing: string[] = [];
    for (const [i, id] of ids.entries()) {
      const covered = workflow ? id === workflow && matches(id, scope) : matches(id, operationScopes?.[i]);
      if (!covered) missing.push(`#${i + 1} ${operations[i]}`);
    }
    return { covered: !missing.length && analysis.combinedEffectsCovered === true, missing };
  }

  add(sessionId: string, cwd: string, scope: string, model: string, text: string): string {
    const rules = this.sessions.get(sessionId) ?? [];
    const rule = { id: `r${this.nextId++}`, text, scope };
    rules.push({ rule, cwd, model, jsonChars: JSON.stringify(rule).length });
    this.sessions.set(sessionId, rules);
    return rule.id;
  }

  revoke(sessionId: string | undefined, id: string): boolean {
    const rules = sessionId && this.sessions.get(sessionId);
    if (!rules) return false;
    const index = rules.findIndex(entry => entry.rule.id === id);
    if (index < 0) return false;
    rules.splice(index, 1);
    return true;
  }

  endSession(sessionId?: string): void {
    if (sessionId) this.sessions.delete(sessionId);
  }
}
