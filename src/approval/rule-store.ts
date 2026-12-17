import { isAbsolute, resolve } from "node:path";
import { validSelector } from "../runtime/config";
import { readJson, updateJson } from "../runtime/json-file";
import { cleanRule, type ManagedRule, type PersistentLevel } from "./rule-types";
import { validScope } from "./semantic-scope";
import { readFamily } from "./rule-history";

interface RuleFile {
  version: 1;
  nextId: number;
  rules: ManagedRule[];
}

const FILE_FIELDS = ["version", "nextId", "rules"];
const ENTRY_FIELDS = ["level", "project", "model", "rule", "uses", "lastUsed", "family"];
const RULE_FIELDS = ["id", "scope", "text"];
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

function hasOnly(value: unknown, fields: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const key in value) if (!fields.includes(key)) return false;
  return true;
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validEntry(value: unknown): value is ManagedRule {
  if (!hasOnly(value, ENTRY_FIELDS)) return false;
  const { level, project, model, rule, uses, lastUsed } = value;
  if (!hasOnly(rule, RULE_FIELDS)) return false;
  if (value.family !== undefined && (typeof value.family !== "string" || readFamily(value.family) !== value.family)) return false;
  // The host canonicalizes roots. Do not resolve links again: other projects may be offline.
  if (level === "project") {
    if (typeof project !== "string" || UNSAFE.test(project) ||
        !isAbsolute(project) || resolve(project) !== project) return false;
  } else if (level !== "global" || project !== undefined) return false;
  return typeof model === "string" && !UNSAFE.test(model) && validSelector(model) &&
    typeof rule.id === "string" && validScope(rule.scope) &&
    typeof rule.text === "string" && cleanRule(rule.text) === rule.text &&
    counter(uses) && (uses === 0 ? lastUsed === undefined : counter(lastUsed) && lastUsed <= 8_640_000_000_000_000);
}

/** One monotonically increasing sequence across both levels, even when all rules are revoked. */
function ruleFile(raw: unknown): RuleFile {
  if (raw === undefined) return { version: 1, nextId: 1, rules: [] };
  if (!hasOnly(raw, FILE_FIELDS) || raw.version !== 1 || !counter(raw.nextId) || !raw.nextId || !Array.isArray(raw.rules)) {
    throw new Error("Invalid persistent rule file");
  }
  let previous = 0;
  const grants = new Set<string>();
  for (const entry of raw.rules) {
    if (!validEntry(entry)) throw new Error("Invalid persistent rule");
    const { id, scope, text } = entry.rule;
    const serial = Number(id.slice(1));
    if (!Number.isSafeInteger(serial) || serial <= previous || serial >= raw.nextId || id !== `${entry.level[0]}${serial}`) {
      throw new Error("Invalid persistent rule ID");
    }
    previous = serial;
    const key = JSON.stringify([entry.project, entry.model, scope, text]);
    if (grants.has(key)) throw new Error("Duplicate persistent rule");
    grants.add(key);
  }
  return { version: 1, nextId: raw.nextId, rules: raw.rules };
}

function sameGrant(a: ManagedRule, b: ManagedRule): boolean {
  return a.level === b.level && a.project === b.project && a.model === b.model &&
    a.rule.scope === b.rule.scope && a.rule.text === b.rule.text;
}

function currentIndex(rules: ManagedRule[], expected: ManagedRule): number {
  const index = rules.findIndex(entry => entry.rule.id === expected.rule.id);
  if (index < 0 || !sameGrant(rules[index], expected)) throw new Error("Persistent rule changed or revoked");
  return index;
}

export class PersistentRules {
  constructor(private readonly file: string) {}

  /** All durable grants in creation order. An edit is a new grant. */
  list(): ManagedRule[] {
    return ruleFile(readJson(this.file)).rules;
  }

  save(
    level: PersistentLevel, source: Pick<ManagedRule, "model" | "project" | "rule" | "family">, replace?: ManagedRule,
  ): ManagedRule {
    let saved!: ManagedRule;
    updateJson(this.file, raw => {
      const data = ruleFile(raw);
      if (replace !== undefined) data.rules.splice(currentIndex(data.rules, replace), 1);
      if (data.nextId === Number.MAX_SAFE_INTEGER) throw new Error("Persistent rule IDs exhausted");
      const text = cleanRule(source.rule.text);
      if (!text) throw new Error("Invalid persistent rule text");
      saved = {
        level, model: source.model, ...(level === "project" ? { project: source.project } : {}),
        ...(source.family ? { family: source.family } : {}),
        rule: { id: `${level[0]}${data.nextId}`, scope: source.rule.scope, text }, uses: 0,
      };
      if (!validEntry(saved)) throw new Error("Invalid persistent rule");
      const duplicate = data.rules.find(entry => sameGrant(entry, saved));
      if (duplicate) {
        if (replace) throw new Error("Conflicting rule edit");
        if (saved.family) duplicate.family ??= saved.family;
        saved = duplicate;
        return data;
      }
      data.nextId++;
      data.rules.push(saved);
      return data;
    });
    return saved;
  }

  revoke(expected: ManagedRule): void {
    updateJson(this.file, raw => {
      const data = ruleFile(raw);
      data.rules.splice(currentIndex(data.rules, expected), 1);
      return data;
    });
  }

  recordUse(expected: readonly ManagedRule[], family?: string): void {
    if (!expected.length) return;
    updateJson(this.file, raw => {
      const data = ruleFile(raw);
      const used = new Set<ManagedRule>();
      // Validate even repeated IDs before accounting for a multi-operation review.
      for (const match of expected) used.add(data.rules[currentIndex(data.rules, match)]);
      const now = Date.now();
      for (const entry of used) {
        if (family && used.size === 1 && readFamily(family) === family) entry.family ??= family;
        if (entry.uses === Number.MAX_SAFE_INTEGER) throw new Error("Persistent rule use count exhausted");
        entry.uses++;
        entry.lastUsed = now;
      }
      return data;
    });
  }
}
