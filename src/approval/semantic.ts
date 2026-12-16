import { realpathSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionCtx, RiskAnalysis, SemanticReview } from "../types";
import { RuleHistory } from "./rule-history";
import { PersistentRules } from "./rule-store";
import { cleanRule, type Activity, type ManagedRule, type PersistentLevel, type Rule, type Suggestion } from "./rule-types";
import { validScope } from "./semantic-scope";

const RULE_JSON_BUDGET = 4096;

/** The host workspace, never a project inferred from untrusted Bash text. */
export function projectRoot(ctx: ExtensionCtx): string | undefined {
  if (!ctx.cwd || !path.isAbsolute(ctx.cwd)) return;
  try {
    return realpathSync(ctx.cwd);
  } catch {
    return;
  }
}

export interface RuleReview extends SemanticReview {
  project?: string;
  candidates: ManagedRule[];
  storageError?: boolean;
}

interface Coverage {
  covered: boolean;
  missing?: string[];
  matches: ManagedRule[];
}

/** Only public rule fields enter the request. Context, usage and project paths stay local. */
function selectRules(review: RuleReview, entries: ManagedRule[]): void {
  const rules: Rule[] = [];
  let remaining = RULE_JSON_BUDGET - 2;
  const include = (entry: ManagedRule): boolean => {
    const cost = JSON.stringify(entry.rule).length + (rules.length ? 1 : 0);
    if (cost > remaining) {
      review.rulesOmitted = true;
      return false;
    }
    remaining -= cost;
    rules.push(entry.rule);
    review.candidates.push(entry);
    return true;
  };

  // First give each executable a chance, then fill the budget with recent rules.
  const scopes = review.operationScopes && new Set(review.operationScopes);
  let reserved: Map<string, Rule> | undefined;
  if (scopes && scopes.size > 1) {
    reserved = new Map();
    for (let i = entries.length - 1; i >= 0 && reserved.size < scopes.size; i--) {
      const entry = entries[i];
      const key = entry.rule.scope;
      if (!reserved.has(key) && scopes.has(key) && include(entry)) reserved.set(key, entry.rule);
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const key = entry.rule.scope;
    if (reserved?.get(key) === entry.rule) continue;
    if (key === review.scope || scopes?.has(key)) include(entry);
  }
  review.rules = rules.reverse();
}

export class SemanticRules {
  private readonly sessions = new Map<string, ManagedRule[]>();
  private nextId = 1;
  private readonly store: PersistentRules;
  private readonly history: RuleHistory;

  constructor(dir: string) {
    this.store = new PersistentRules(path.join(dir, "smart-approve-rules.json"));
    this.history = new RuleHistory(path.join(dir, "smart-approve-history.json"));
  }

  private saved(project?: string): ManagedRule[] {
    return this.store.list().filter(entry => entry.level === "global" || entry.project === project);
  }

  managed(sessionId: string | undefined, project: string | undefined): ManagedRule[] {
    const saved = this.saved(project);
    return sessionId ? [...this.sessions.get(sessionId) ?? [], ...saved] : saved;
  }

  review(
    sessionId: string, cwd: string,
    { scope, operations, operationScopes }: Pick<SemanticReview, "scope" | "operations" | "operationScopes">,
    model: string, root?: string,
  ): RuleReview {
    const review: RuleReview = { scope, rules: [], candidates: [], operations, operationScopes };
    const entries: ManagedRule[] = [];
    if (root) {
      const relative = path.relative(root, cwd);
      if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        review.project = root;
        try {
          for (const entry of this.saved(root)) if (entry.model === model) entries.push(entry);
          if (validScope(scope)) review.knownActivities = this.history.activities(scope, model);
        } catch {
          // A broken store must not turn a missing candidate into an unconditional auto allow.
          review.storageError = true;
        }
      }
    }
    for (const entry of this.sessions.get(sessionId) ?? []) {
      if (entry.cwd === cwd && entry.model === model) entries.push(entry);
    }
    selectRules(review, entries);
    if (review.project && review.candidates.some(entry => entry.level !== "session")) {
      review.workingDirectory = path.relative(review.project, cwd) || ".";
    }
    return review;
  }

  coverage(sessionId: string, review: RuleReview, analysis: RiskAnalysis): Coverage {
    const matches: ManagedRule[] = [];
    const live = this.sessions.get(sessionId);
    const match = (id: string | null | undefined, scope: string | undefined): boolean => {
      const entry = review.candidates.find(item => item.rule.id === id && item.rule.scope === scope);
      if (!entry || (entry.level === "session" && !live?.includes(entry))) return false;
      if (!matches.includes(entry)) matches.push(entry);
      return true;
    };
    const { operations, operationScopes, scope } = review;
    if (!operations) return { covered: match(analysis.matchedRuleId, scope), matches };
    const ids = analysis.operationRuleIds;
    if (!ids || ids.length !== operations.length) return { covered: false, matches };
    const workflow = analysis.matchedRuleId;
    const missing: string[] = [];
    for (const [i, id] of ids.entries()) {
      const covered = workflow ? id === workflow && match(id, scope) : match(id, operationScopes?.[i]);
      if (!covered) missing.push(`#${i + 1} ${operations[i]}`);
    }
    return { covered: !missing.length && analysis.combinedEffectsCovered === true, missing, matches };
  }

  /** Commit usage only after the policy, target and every step passed. The store
   * rechecks durable grants under the writer lock after the model returns. */
  use(matches: readonly ManagedRule[]): void {
    const durable = matches.filter(entry => entry.level !== "session");
    if (durable.length) this.store.recordUse(durable);
    for (const entry of matches) {
      if (entry.level !== "session") continue;
      entry.uses++;
      entry.lastUsed = Date.now();
    }
  }

  add(sessionId: string, cwd: string, scope: string, model: string, text: string, project?: string): string {
    const rules = this.sessions.get(sessionId) ?? [];
    const rule = { id: `r${this.nextId++}`, text, scope };
    rules.push({ rule, cwd, model, project, level: "session", uses: 0 });
    this.sessions.set(sessionId, rules);
    return rule.id;
  }

  private save(source: ManagedRule, level: ManagedRule["level"], text: string, sessionId: string): ManagedRule {
    const clean = cleanRule(text);
    if (!clean || (level === "project" && !source.project)) throw new Error("Invalid rule");
    const rule = { ...source.rule, text: clean };
    if (source.level === "session") {
      const session = this.sessions.get(sessionId);
      const index = session?.indexOf(source) ?? -1;
      if (!session || index < 0) throw new Error("Stale session rule");
      if (level === "session") {
        const edited = { ...source, rule: { ...rule, id: `r${this.nextId++}` }, uses: 0, lastUsed: undefined };
        session[index] = edited;
        return edited;
      }
      const saved = this.store.save(level, { ...source, rule });
      session.splice(index, 1);
      return saved;
    }
    if (level === "session") throw new Error("Invalid persistent rule");
    return this.store.save(level, { ...source, rule }, source);
  }

  promote(source: ManagedRule, level: PersistentLevel, text: string, sessionId: string): ManagedRule {
    if (source.level === "global" || source.level === level) throw new Error("Invalid promotion");
    return this.save(source, level, text, sessionId);
  }

  edit(source: ManagedRule, text: string, sessionId: string): ManagedRule {
    return this.save(source, source.level, text, sessionId);
  }

  revoke(sessionId: string | undefined, id: string, project?: string): boolean {
    if (id.startsWith("r")) {
      const rules = sessionId && this.sessions.get(sessionId);
      if (!rules) return false;
      const index = rules.findIndex(entry => entry.rule.id === id);
      if (index < 0) return false;
      rules.splice(index, 1);
      return true;
    }
    const entry = this.saved(project).find(item => item.rule.id === id);
    if (!entry) return false;
    this.store.revoke(entry);
    return true;
  }

  record(input: Activity, sessionId: string): void {
    if (validScope(input.scope)) this.history.record(input, sessionId);
  }

  suggestions(project: string, model: string): Suggestion[] {
    return this.history.suggestions(project, model);
  }

  accept(suggestion: Suggestion, level: PersistentLevel, text: string, onHistoryError: () => void): ManagedRule {
    const { project, model } = suggestion;
    const current = this.suggestions(project, model).find(item => item.key === suggestion.key);
    if (!current || (level === "global" && current.level !== "global")) throw new Error("Stale suggestion");
    const saved = this.store.save(level, { project, model, rule: { id: "", scope: current.scope, text } });
    try {
      this.history.dismiss(current, "accepted", level);
    } catch {
      // The durable grant is already visible to other hosts. Report its ID even if history is locked.
      onHistoryError();
    }
    return saved;
  }

  dismiss(suggestion: Suggestion, action: "later" | "never"): void {
    this.history.dismiss(suggestion, action);
  }

  endSession(sessionId?: string): void {
    if (sessionId) this.sessions.delete(sessionId);
  }
}
