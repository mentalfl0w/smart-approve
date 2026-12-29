import { realpathSync } from "node:fs";
import * as path from "node:path";
import type { ExtensionCtx } from "../types";
import { readFamily, RuleHistory } from "./rule-history";
import { PersistentRules } from "./rule-store";
import { cleanRule, type Activity, type ManagedRule, type PersistentLevel, type Suggestion } from "./rule-types";
import { confirmed, covers, sameOperation, type CommandForm } from "./command-form";
import type { CommandEvidence } from "./semantic-scope";

/** The host workspace, never a project inferred from untrusted Bash text. */
export function projectRoot(ctx: ExtensionCtx): string | undefined {
  if (!ctx.cwd || !path.isAbsolute(ctx.cwd)) return;
  try {
    return realpathSync(ctx.cwd);
  } catch {
    return;
  }
}

export interface RuleReview extends CommandEvidence {
  project?: string;
  match?: ManagedRule;
  readMatches?: readonly ManagedRule[];
  firstUncoveredRead?: number;
  exceededLimit?: { max: number; requested: number };
  extension?: ReturnType<typeof increase>;
  storageError?: boolean;
}

function turnGrant(entry: ManagedRule) {
  if (entry.level !== "session" || !entry.project || !confirmed(entry.forms)) return;
  const form = entry.forms[0];
  return form.workflow === "ssh-reads-v1" && form.reads?.length ? form : undefined;
}

// Only a larger bound for the very same operation may replace a grant.
// An old model-mediated grant is never eligible for silent reuse or expansion.
function increase(source: ManagedRule, form: CommandForm) {
  if (!confirmed(source.forms)) return;
  const previous = source.forms[0];
  if (sameOperation(previous, form) && previous.limit &&
      form.limit?.option === previous.limit.option && previous.limit.max < form.limit.max) {
    return { source, option: form.limit.option, from: previous.limit.max, to: form.limit.max };
  }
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
    model: string, root?: string, turnOnly = false, sourceIds?: ReadonlySet<string>,
    options?: { taskReadsOnly: boolean; preapproved: boolean; turnIds?: ReadonlySet<string> },
  ): RuleReview {
    // Never copy an earlier decision or its matched grants into a fresh review.
    const { scope, form, operations, workflowRange, turnReads } = evidence;
    const review: RuleReview = { scope, form, operations, workflowRange, turnReads };
    const entries: ManagedRule[] = [];
    if (root) {
      const relative = path.relative(root, cwd);
      if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        review.project = root;
        try {
          for (const entry of turnOnly ? [] : this.saved(root)) {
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
      const standing = entry.forms?.[0]?.preapproved;
      if (standing && !options?.preapproved) continue;
      if (sourceIds && !sourceIds.has(entry.rule.id)) continue;
      // Ordinary turn reads must carry the same provenance with or without a log.
      const grant = turnGrant(entry);
      if (!standing && !grant?.taskRead && (options?.taskReadsOnly || (options?.preapproved && grant)) &&
          !options.turnIds?.has(entry.rule.id)) continue;
      if (entry.cwd === cwd && entry.model === model && entry.project === review.project) entries.push(entry);
    }
    // Session scopes for new workflows always bind a known project and directory.
    if (!review.project) {
      review.workflowRange = undefined;
      review.turnReads = undefined;
    }
    if (review.storageError) return review;
    entries.reverse();
    if (!turnOnly || review.workflowRange) {
      const eligible = entries.filter(entry => entry.rule.scope === evidence.scope);
      if (!turnOnly) review.match = eligible.find(entry => covers(entry.forms, evidence.form));
      // Prefer the original form, even when a newer session range also covers it.
      const range = review.workflowRange;
      if (!review.match && range) {
        review.match = eligible.find(entry => entry.level === "session" && covers(entry.forms, range));
      }
      const requested = range ?? evidence.form;
      if (!turnOnly && !review.match && requested.limit) {
        const increases = eligible.map(entry => increase(entry, requested)).filter(item => !!item);
        // Reporting the highest applicable limit does not merge or replace grants.
        if (increases.length) {
          const max = increases.reduce((highest, change) => Math.max(highest, change.from), 0);
          review.exceededLimit = { max, requested: requested.limit.max };
        }
        if (!requested.workflow && increases.length === 1) review.extension = increases[0];
      }
    }
    const raw = evidence.rawCountRead;
    if (review.project && raw && !review.match) {
      const source = entries.find(entry => {
        const grant = turnGrant(entry);
        return grant?.rawCount && grant.hostTimeout === undefined && covers(grant.reads, raw);
      });
      if (source) {
        review.readMatches = [source];
        return review;
      }
      // Only the raw-read menu discloses and saves the additional output choices.
      if (review.turnReads) review.turnReads = { ...review.turnReads, rawCount: true, filteredOutputs: true };
    }
    // The outer scope describes the original order. Each read key independently
    // binds its SSH connection, so reordered reads can use different sources.
    const outputs = !turnOnly && review.project && !review.match && evidence.outputReads;
    if (outputs && outputs.length) {
      const sources = outputs.map(read => entries.find(entry => {
        const grant = turnGrant(entry);
        return grant?.filteredOutputs && grant.rawCount && grant.hostTimeout === undefined && covers(grant.reads, read);
      }));
      if (sources.every(s => s !== undefined)) {
        review.readMatches = sources;
        return review;
      }
    }
    const group = review.turnReads;
    if (!review.match && group?.reads.length) {
      const sources = new Set<ManagedRule>();
      for (const [index, read] of group.reads.entries()) {
        const source = entries.find(entry => {
          const grant = turnGrant(entry);
          return grant && (!grant.taskRead || group.taskRead) && grant.hostTimeout === group.hostTimeout && grant.reads?.some(item => covers([item], read));
        });
        if (!source) {
          review.firstUncoveredRead = index + 1;
          return review;
        }
        sources.add(source);
      }
      review.readMatches = [...sources];
    }
    return review;
  }

  /** Check original object identities before charging any part of a combined read. */
  useReads(entries: readonly ManagedRule[], sessionId: string): void {
    const live = this.sessions.get(sessionId);
    const sources = new Set(entries);
    if (!live || !sources.size) throw new Error("Inactive read grant");
    for (const entry of sources) {
      if (!turnGrant(entry) || !live.includes(entry)) throw new Error("Stale session read grant");
    }
    for (const entry of sources) {
      entry.uses++;
      entry.lastUsed = Date.now();
    }
  }

  /** One complete grant must still be live at the point of use. */
  use(entry: ManagedRule, sessionId: string): void {
    if (!confirmed(entry.forms)) throw new Error("Inactive rule");
    if (entry.level === "session") {
      if (!this.sessions.get(sessionId)?.includes(entry)) throw new Error("Stale session rule");
      entry.uses++;
      entry.lastUsed = Date.now();
      return;
    }
    this.store.verify([entry]);
    if (entry.generation) {
      const uses = this.usage.get(entry.generation)?.uses ?? 0;
      this.usage.set(entry.generation, { uses: uses + 1, lastUsed: Date.now() });
    }
  }

  add(sessionId: string, cwd: string, scope: string, model: string, text: string, form: CommandForm, project?: string, activity?: string): string {
    if (form.version !== 2 || !cleanRule(text) || (form.workflow && !project)) throw new Error("Invalid confirmation");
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
    if (!source || form.workflow || source.rule.scope !== review.scope || !increase(source, form)) throw new Error("No limit increase");
    return this.save(source, source.level, text, sessionId, [form]);
  }

  private save(source: ManagedRule, level: ManagedRule["level"], text: string, sessionId: string,
    forms = source.forms): ManagedRule {
    const clean = cleanRule(text);
    if (!confirmed(forms) || !clean || (level === "project" && !source.project)) throw new Error("Invalid rule");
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
    if (!confirmed(source.forms) || source.forms[0].words || source.forms[0].workflow ||
        source.level === "global" || source.level === level) throw new Error("Invalid promotion");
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
    if (form.version !== 2 || form.words || form.workflow) throw new Error("Scope cannot be persisted");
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

  /** New session grants have unique IDs. Extensions may instead return a persisted generation. */
  hasGrant(sessionId: string, saved: string | ManagedRule): boolean {
    const entries = this.sessions.get(sessionId);
    if (typeof saved === "string") return !!entries?.some(entry => entry.rule.id === saved);
    if (saved.level === "session") return !!entries?.includes(saved);
    try {
      this.store.verify([saved]);
      return true;
    } catch {
      return false;
    }
  }

  expireWorkflows(sessionId: string, keep?: string): void {
    const entries = this.sessions.get(sessionId);
    if (entries) this.sessions.set(sessionId, entries.filter(entry => !entry.forms?.[0]?.workflow ||
      entry.forms[0].preapproved || (entry.rule.id === keep && entry.forms[0].taskRead)));
  }

  endSession(sessionId?: string): void {
    if (sessionId) this.sessions.delete(sessionId);
  }
}
