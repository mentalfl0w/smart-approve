import { realpathSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionCtx, RiskAnalysis, SemanticReview } from "../types";
import { readFamily, RuleHistory } from "./rule-history";
import { PersistentRules } from "./rule-store";
import { cleanRule, type Activity, type ManagedRule, type PersistentLevel, type Suggestion } from "./rule-types";
import { covers, type CommandForm } from "./command-form";
import type { CommandEvidence } from "./semantic-scope";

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
  form: CommandForm;
  operationScopes?: readonly string[];
  extension?: ReturnType<typeof increase>;
  storageError?: boolean;
}

// Only a larger bound for the very same operation may replace a grant.
// Legacy bundles remain usable and revocable, never expanded as a unit.
function increase(source: ManagedRule, form: CommandForm) {
  const previous = source.forms?.[0];
  if (source.forms?.length === 1 && previous?.key === form.key && previous.limit &&
      form.limit?.option === previous.limit.option && previous.limit.max < form.limit.max) {
    return { source, option: form.limit.option, from: previous.limit.max, to: form.limit.max };
  }
}

interface Coverage {
  covered: boolean;
  missing?: string[];
  matches: ManagedRule[];
}

/** Only public rule fields enter the request. Context, usage and project paths stay local. */
function selectRules(review: RuleReview, entries: ManagedRule[], evidence: CommandEvidence): void {
  const { scope, form, operations, operationScopes, operationForms } = evidence;
  const steps = operationScopes && operationForms?.length === operations?.length ? operationForms : undefined;
  const slots = steps?.map((): string[] => []) ?? [];
  const candidates: { entry: ManagedRule; positions: number[] }[] = [];
  const extensions: NonNullable<RuleReview["extension"]>[] = [];
  // Each position must match one complete form from one grant.
  for (const entry of entries.reverse()) {
    const { forms, rule } = entry;
    if (!forms) continue;
    if (rule.scope === scope) {
      if (covers(forms, form)) candidates.push({ entry, positions: [] });
      else {
        const change = increase(entry, form);
        if (change) extensions.push(change);
      }
    } else if (steps && operationScopes) {
      const positions: number[] = [];
      steps.forEach((step, i) => {
        if (rule.scope === operationScopes[i] && covers(forms, step)) positions.push(i);
      });
      if (positions.length) candidates.push({ entry, positions });
    }
  }
  if (extensions.length === 1 && candidates.every(c => c.positions.length > 0)) review.extension = extensions[0];

  // Reserve coverage before filling spare space. Charge IDs at every occurrence.
  let remaining = RULE_JSON_BUDGET - 2 - (steps ? JSON.stringify(slots).length : 0);
  for (const reserve of steps ? [true, false] : [false]) {
    for (const { entry, positions } of candidates) {
      if (reserve && positions.every(i => slots[i].length)) continue;
      if (!reserve && review.candidates.includes(entry)) continue;
      const { id } = entry.rule;
      const cost = JSON.stringify(entry.rule).length + (review.candidates.length ? 1 : 0)
        + positions.reduce((size, i) => size + id.length + (slots[i].length ? 3 : 2), 0);
      if (cost > remaining) continue;
      remaining -= cost;
      review.candidates.push(entry);
      for (const i of positions) slots[i].push(id);
    }
  }
  if (review.candidates.length < candidates.length) review.rulesOmitted = true;
  if (steps) review.operationRuleCandidates = slots;
  review.rules = review.candidates.map(entry => entry.rule).reverse();
}

export class SemanticRules {
  private readonly sessions = new Map<string, ManagedRule[]>();
  // Display-only counters belong to this instance. No grant file write on a hit.
  private readonly usage = new Map<string, { uses: number; lastUsed: number }>();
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
    const saved = this.saved(project).map(({ lastUsed: _, ...entry }) => ({
      ...entry, uses: 0, ...(entry.generation ? this.usage.get(entry.generation) : undefined),
    }));
    return sessionId ? [...this.sessions.get(sessionId) ?? [], ...saved] : saved;
  }

  review(
    sessionId: string, cwd: string,
    evidence: CommandEvidence,
    model: string, root?: string,
  ): RuleReview {
    const { scope, form, operations, operationScopes, prefixSteps } = evidence;
    const review: RuleReview = { scope, form, rules: [], candidates: [], operations, operationScopes, prefixSteps };
    const entries: ManagedRule[] = [];
    if (root) {
      const relative = path.relative(root, cwd);
      if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        review.project = root;
        try {
          for (const entry of this.saved(root)) {
            // Pre-integration grants did not preserve the directory or workflow.
            if (entry.model === model && entry.forms && entry.generation && entry.directory === (relative || ".")) entries.push(entry);
          }
        } catch {
          // Do not use partial grants from an unreadable profile.
          review.storageError = true;
        }
      }
    }
    for (const entry of this.sessions.get(sessionId) ?? []) {
      if (entry.cwd === cwd && entry.model === model && entry.project === review.project) entries.push(entry);
    }
    selectRules(review, entries, evidence);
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
    const workflowMatch = workflow && match(workflow, scope);
    const missing: string[] = [];
    for (const [i, id] of ids.entries()) {
      const covered = (i >= firstTask || id === ids[firstTask]) && (workflow
        ? id === workflow && workflowMatch
        : !!id && review.operationRuleCandidates?.[i]?.includes(id) && match(id, operationScopes?.[i]));
      if (!covered) missing.push(`#${i + 1} ${operations[i]}`);
    }
    return { covered: !missing.length && analysis.combinedEffectsCovered === true, missing, matches };
  }

  /** Recheck all durable matches under the writer lock before counting any hit. */
  use(matches: readonly ManagedRule[]): void {
    const durable = matches.filter(entry => entry.level !== "session");
    this.store.verify(durable);
    const now = Date.now();
    for (const entry of new Set(matches)) {
      if (entry.level === "session") {
        entry.uses++;
        entry.lastUsed = now;
      } else if (entry.generation) {
        const uses = this.usage.get(entry.generation)?.uses ?? 0;
        this.usage.set(entry.generation, { uses: uses + 1, lastUsed: now });
      }
    }
  }

  add(sessionId: string, cwd: string, scope: string, model: string, text: string, form: CommandForm, project?: string, activity?: string): string {
    const rules = this.sessions.get(sessionId) ?? [];
    const family = activity ? readFamily(activity) : undefined;
    const duplicate = rules.find(entry => entry.cwd === cwd && entry.model === model && entry.project === project &&
      entry.rule.scope === scope && entry.rule.text === text && JSON.stringify(entry.forms) === JSON.stringify([form]));
    if (duplicate) {
      if (family) duplicate.family ??= family;
      return duplicate.rule.id;
    }
    const rule = { id: `r${this.nextId++}`, text, scope };
    rules.push({ rule, forms: [form], cwd, model, project, family, level: "session", uses: 0 });
    this.sessions.set(sessionId, rules);
    return rule.id;
  }

  extend(review: RuleReview, sessionId: string, text: string): ManagedRule {
    const source = review.extension?.source;
    const { form } = review;
    if (!source || source.rule.scope !== review.scope || !increase(source, form)) throw new Error("No limit increase");
    return this.save(source, source.level, text, sessionId, [form]);
  }

  private save(source: ManagedRule, level: ManagedRule["level"], text: string, sessionId: string,
    forms = source.forms): ManagedRule {
    const clean = cleanRule(text);
    if (!forms || !clean || (level === "project" && !source.project)) throw new Error("Invalid rule");
    const rule = { ...source.rule, text: clean };
    const family = clean === source.rule.text ? source.family : undefined;
    if (source.level === "session") {
      const session = this.sessions.get(sessionId);
      const index = session?.indexOf(source) ?? -1;
      if (!session || index < 0) throw new Error("Stale session rule");
      if (level === "session") {
        const duplicate = session.find(entry => entry !== source && entry.cwd === source.cwd &&
          entry.model === source.model && entry.project === source.project &&
          entry.rule.scope === rule.scope && entry.rule.text === clean && JSON.stringify(entry.forms) === JSON.stringify(forms));
        if (duplicate) {
          session.splice(index, 1);
          return duplicate;
        }
        const edited = { ...source, forms, family, rule: { ...rule, id: `r${this.nextId++}` }, uses: 0, lastUsed: undefined };
        session[index] = edited;
        return edited;
      }
      if (!source.project || !source.cwd) throw new Error("Unbound session grant");
      const directory = path.relative(source.project, source.cwd) || ".";
      const saved = this.store.save(level, { ...source, rule, family, directory });
      session.splice(index, 1);
      return saved;
    }
    if (level === "session" || !source.generation) throw new Error("Invalid persistent rule");
    const saved = this.store.save(level, { ...source, forms, rule, family }, source);
    this.usage.delete(source.generation);
    return saved;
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
    if (entry.generation) this.usage.delete(entry.generation);
    return true;
  }

  record(input: Activity, sessionId: string): void {
    this.history.record(input, sessionId);
  }

  suggestion(input: Activity): Suggestion | undefined {
    const item = this.history.suggestion(input);
    return item && this.store.unconsumed([item])[0];
  }

  suggestions(project: string, model: string): Suggestion[] {
    return this.store.unconsumed(this.history.suggestions(project, model));
  }

  accept(suggestion: Suggestion, level: PersistentLevel, text: string, form: CommandForm, onHistoryError: () => void): ManagedRule {
    const { project, model } = suggestion;
    const lookup = () => this.history.suggestions(project, model).find(item => item.key === suggestion.key);
    const current = lookup();
    if (!current || (level === "global" && current.level !== "global")) throw new Error("Stale suggestion");
    const saved = this.store.save(level, {
      project, model, forms: [form], family: readFamily(current.activity), rule: { id: "", scope: current.scope, text },
    }, undefined, { item: current, current: () => !!lookup() });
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
