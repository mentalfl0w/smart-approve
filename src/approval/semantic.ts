import { realpathSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionCtx, RiskAnalysis, SemanticReview } from "../types";
import { readFamily, RuleHistory } from "./rule-history";
import { PersistentRules } from "./rule-store";
import { cleanRule, familyKey, type Activity, type ManagedRule, type PersistentLevel, type Rule, type Suggestion } from "./rule-types";
import { covers, type CommandForm } from "./command-form";
import { validScope, type CommandEvidence } from "./semantic-scope";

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
  extension?: { source: ManagedRule; previous?: CommandForm };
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

  // Reserve space per operation, even when several steps use the same executable.
  const reserved = new Set<ManagedRule>();
  const slots = review.operationRuleCandidates;
  if (slots) {
    const missing = slots.map(ids => new Set(ids));
    for (const entry of entries) {
      const id = entry.rule.id;
      if (!missing.some(slot => slot.has(id)) || !include(entry)) continue;
      reserved.add(entry);
      for (const slot of missing) if (slot.has(id)) slot.clear();
    }
  }
  for (const entry of entries) {
    if (!reserved.has(entry) && !include(entry)) review.rulesOmitted = true;
  }
  if (slots) {
    const sent = new Set(review.candidates.map(e => e.rule.id));
    review.operationRuleCandidates = slots.map(ids => ids.filter(id => sent.has(id)));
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
    evidence: CommandEvidence,
    model: string, root?: string,
  ): RuleReview {
    const { scope, form, operations, operationScopes, operationForms, prefixSteps } = evidence;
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
        if (!relative && validScope(scope)) {
          try {
            review.knownActivities = this.history.activities(scope, model, root);
          } catch {
            // Suggestions are optional. A broken history cannot invalidate confirmed grants.
          }
        }
      }
    }
    for (const entry of this.sessions.get(sessionId) ?? []) {
      if (entry.cwd === cwd && entry.model === model && entry.project === review.project) entries.push(entry);
    }
    const eligible = new Set<ManagedRule>();
    const extensions: ManagedRule[] = [];
    // Resolve each complete form against one grant. Never mix fixed arguments from one
    // grant with a numeric bound from another, or use an unbound legacy entry.
    for (const entry of entries) {
      if (entry.rule.scope !== scope || !entry.forms) continue;
      if (covers(entry.forms, form)) eligible.add(entry);
      else extensions.push(entry);
    }
    if (!eligible.size) {
      const same = extensions.filter(entry => entry.forms?.some(item => item.key === form.key));
      const choices = same.length ? same : extensions;
      if (choices.length === 1) {
        const source = choices[0];
        review.extension = { source, previous: source.forms?.find(item => item.key === form.key) };
      }
    }
    if (operationScopes && operationForms && operationForms.length === operations?.length) {
      review.operationRuleCandidates = operationForms.map((step, i) => {
        const ids: string[] = [];
        for (const entry of entries) {
          if (entry.rule.scope !== operationScopes[i] || !entry.forms || !covers(entry.forms, step)) continue;
          eligible.add(entry);
          ids.push(entry.rule.id);
        }
        return ids;
      });
    }
    selectRules(review, entries.filter(entry => eligible.has(entry)).reverse());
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

  extend(review: RuleReview, sessionId: string): ManagedRule {
    const source = review.extension?.source;
    if (!source?.forms || source.rule.scope !== review.scope) throw new Error("No extension available");
    const retained = source.forms.filter(item => item.key !== review.form.key);
    return this.save(source, source.level, source.rule.text, sessionId, [...retained, review.form]);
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
    return this.store.save(level, { ...source, forms, rule, family }, source);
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
    }, undefined, { key: current.key, current: () => !!lookup() });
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
