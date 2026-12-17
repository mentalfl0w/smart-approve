import { realpathSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionCtx, RiskAnalysis, SemanticReview } from "../types";
import { readFamily, RuleHistory } from "./rule-history";
import { PersistentRules } from "./rule-store";
import { cleanRule, familyKey, type Activity, type ManagedRule, type PersistentLevel, type Rule, type Suggestion } from "./rule-types";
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
  type Alternative = Pick<Rule, "id" | "text">;
  const packed = new Map<string, Rule | { scope: string; anyOf: Alternative[] }>();
  let remaining = RULE_JSON_BUDGET - 2;
  const include = (entry: ManagedRule): boolean => {
    const key = familyKey(entry);
    const previous = packed.get(key);
    if (previous) {
      const { id, text, scope } = entry.rule;
      const clause = { id, text };
      if ("anyOf" in previous) {
        const cost = JSON.stringify(clause).length + 1;
        if (cost > remaining) return false;
        previous.anyOf.push(clause);
        remaining -= cost;
      } else {
        const bundle = { scope, anyOf: [{ id: previous.id, text: previous.text }, clause] };
        const cost = JSON.stringify(bundle).length - JSON.stringify(previous).length;
        if (cost > remaining) return false;
        packed.set(key, bundle);
        remaining -= cost;
      }
    } else {
      const cost = JSON.stringify(entry.rule).length + (packed.size ? 1 : 0);
      if (cost > remaining) return false;
      packed.set(key, entry.rule);
      remaining -= cost;
    }
    review.candidates.push(entry);
    return true;
  };

  // First give each executable a chance, then fill the budget with recent rules.
  const scopes = review.operationScopes && new Set(review.operationScopes);
  const originalScope = review.prefixSteps ? review.operations?.[0] : undefined;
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
    if ((key === review.scope || scopes?.has(key)) && !include(entry)) review.rulesOmitted = true;
  }
  // Keep old set/echo grants available only for the original whole workflow,
  // without displacing grants for the actual task.
  if (originalScope && originalScope !== review.scope && !scopes?.has(originalScope)) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].rule.scope === originalScope && !include(entries[i])) review.rulesOmitted = true;
    }
  }
  for (const item of packed.values()) if ("anyOf" in item) item.anyOf.reverse();
  review.rules = Array.from(packed.values()).reverse();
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
    { scope, operations, operationScopes, prefixSteps }: Pick<SemanticReview, "scope" | "operations" | "operationScopes" | "prefixSteps">,
    model: string, root?: string,
  ): RuleReview {
    // A literal preamble participates in review under the task's scope, not an unrelated set/echo grant.
    if (prefixSteps && operationScopes) operationScopes = operationScopes.map((key, i) => i < prefixSteps ? scope : key);
    const review: RuleReview = { scope, rules: [], candidates: [], operations, operationScopes, prefixSteps };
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
    const firstTask = review.prefixSteps ?? 0;
    const workflowMatch = workflow && (match(workflow, scope) || (firstTask > 0 && match(workflow, operations[0])));
    const missing: string[] = [];
    for (const [i, id] of ids.entries()) {
      const covered = (i >= firstTask || id === ids[firstTask]) &&
        (workflow ? id === workflow && workflowMatch : match(id, operationScopes?.[i]));
      if (!covered) missing.push(`#${i + 1} ${operations[i]}`);
    }
    return { covered: !missing.length && analysis.combinedEffectsCovered === true, missing, matches };
  }

  /** Commit usage only after the policy, target and every step passed. The store
   * rechecks durable grants under the writer lock after the model returns. */
  use(matches: readonly ManagedRule[], activity?: string): void {
    const family = activity && matches.length === 1 ? readFamily(activity) : undefined;
    const durable = matches.filter(entry => entry.level !== "session");
    if (durable.length) this.store.recordUse(durable, family);
    for (const entry of matches) {
      if (entry.level !== "session") continue;
      if (family) entry.family ??= family;
      entry.uses++;
      entry.lastUsed = Date.now();
    }
  }

  add(sessionId: string, cwd: string, scope: string, model: string, text: string, project?: string, activity?: string): string {
    const rules = this.sessions.get(sessionId) ?? [];
    const family = activity ? readFamily(activity) : undefined;
    const duplicate = rules.find(entry => entry.cwd === cwd && entry.model === model && entry.project === project &&
      entry.rule.scope === scope && entry.rule.text === text);
    if (duplicate) {
      if (family) duplicate.family ??= family;
      return duplicate.rule.id;
    }
    const rule = { id: `r${this.nextId++}`, text, scope };
    rules.push({ rule, cwd, model, project, family, level: "session", uses: 0 });
    this.sessions.set(sessionId, rules);
    return rule.id;
  }

  private save(source: ManagedRule, level: ManagedRule["level"], text: string, sessionId: string): ManagedRule {
    const clean = cleanRule(text);
    if (!clean || (level === "project" && !source.project)) throw new Error("Invalid rule");
    const rule = { ...source.rule, text: clean };
    const family = clean === source.rule.text ? source.family : undefined;
    if (source.level === "session") {
      const session = this.sessions.get(sessionId);
      const index = session?.indexOf(source) ?? -1;
      if (!session || index < 0) throw new Error("Stale session rule");
      if (level === "session") {
        const duplicate = session.find(entry => entry !== source && entry.cwd === source.cwd &&
          entry.model === source.model && entry.project === source.project &&
          entry.rule.scope === rule.scope && entry.rule.text === clean);
        if (duplicate) {
          session.splice(index, 1);
          return duplicate;
        }
        const edited = { ...source, family, rule: { ...rule, id: `r${this.nextId++}` }, uses: 0, lastUsed: undefined };
        session[index] = edited;
        return edited;
      }
      const saved = this.store.save(level, { ...source, rule, family });
      session.splice(index, 1);
      return saved;
    }
    if (level === "session") throw new Error("Invalid persistent rule");
    return this.store.save(level, { ...source, rule, family }, source);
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

  record(input: Activity, sessionId: string, aliases?: readonly string[]): string | undefined {
    if (validScope(input.scope)) return this.history.record(input, sessionId, aliases);
  }

  suggestion(input: Activity): Suggestion | undefined {
    return this.history.suggestion(input);
  }

  suggestions(project: string, model: string): Suggestion[] {
    return this.history.suggestions(project, model);
  }

  accept(suggestion: Suggestion, level: PersistentLevel, text: string, onHistoryError: () => void): ManagedRule {
    const { project, model } = suggestion;
    const current = this.suggestions(project, model).find(item => item.key === suggestion.key);
    if (!current || (level === "global" && current.level !== "global")) throw new Error("Stale suggestion");
    const saved = this.store.save(level, {
      project, model, family: readFamily(current.activity), rule: { id: "", scope: current.scope, text },
    });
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
