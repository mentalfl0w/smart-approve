import type { SemanticReview } from "../types";

export function cleanRule(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
  return value.trim() || undefined;
}

interface SessionRule {
  id: string;
  text: string;
  scope: string;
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
    sessionId: string, cwd: string, { scope, operations }: Pick<SemanticReview, "scope" | "operations">, model: string,
  ): SemanticReview {
    const rules = this.list(sessionId)
      .filter(rule => rule.cwd === cwd && rule.scope === scope && rule.model === model)
      .map(({ id, text }) => ({ id, text }));
    return { scope, rules, operations };
  }

  matches(sessionId: string, review: SemanticReview, id: string): boolean {
    return review.rules.some(rule => rule.id === id) && this.list(sessionId).some(rule => rule.id === id);
  }

  add(sessionId: string, cwd: string, scope: string, model: string, text: string): string | undefined {
    const rules = this.sessions.get(sessionId) ?? [];
    if (rules.length >= 12) return;
    const id = `r${this.nextId++}`;
    rules.push({ id, cwd, scope, model, text });
    this.sessions.set(sessionId, rules);
    return id;
  }

  revoke(sessionId: string | undefined, id: string): boolean {
    const rules = sessionId && this.sessions.get(sessionId);
    if (!rules) return false;
    const index = rules.findIndex(rule => rule.id === id);
    if (index < 0) return false;
    rules.splice(index, 1);
    return true;
  }

  endSession(sessionId?: string): void {
    if (sessionId) this.sessions.delete(sessionId);
  }
}
