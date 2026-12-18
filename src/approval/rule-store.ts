import { validForms } from "./command-form";
import { randomUUID } from "node:crypto";
import { isAbsolute, normalize, resolve, sep } from "node:path";
import { validSelector } from "../runtime/config";
import { readJson, updateJson } from "../runtime/json-file";
import { cleanRule, type ManagedRule, type PersistentLevel } from "./rule-types";
import { validScope } from "./semantic-scope";
import { readFamily } from "./rule-history";

interface RuleFile {
  version: 1;
  nextId: number;
  rules: ManagedRule[];
  /** Consuming an offer and adding its grant commit in the same atomic rename. */
  consumed?: string[];
}

const FILE_FIELDS = ["version", "nextId", "rules", "consumed"];
const ENTRY_FIELDS = ["level", "project", "model", "rule", "uses", "lastUsed", "family", "directory", "generation", "forms"];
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
  const { directory, generation } = value;
  if (value.forms !== undefined && (!generation || !validForms(value.forms))) return false;
  if ((directory === undefined) !== (generation === undefined)) return false;
  if (directory !== undefined && (typeof directory !== "string" || !directory || UNSAFE.test(directory) ||
      isAbsolute(directory) || normalize(directory) !== directory || directory === ".." ||
      directory.startsWith(`..${sep}`) || directory.endsWith(sep))) return false;
  if (generation !== undefined && (typeof generation !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(generation))) return false;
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
  if (raw.consumed !== undefined && (!Array.isArray(raw.consumed) ||
      !raw.consumed.every(key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key)))) {
    throw new Error("Invalid consumed suggestions");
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
    const key = JSON.stringify([entry.project, entry.directory, entry.model, scope, text, entry.forms]);
    if (grants.has(key)) throw new Error("Duplicate persistent rule");
    grants.add(key);
  }
  return { version: 1, nextId: raw.nextId, rules: raw.rules, consumed: raw.consumed };
}

function sameGrant(a: ManagedRule, b: ManagedRule): boolean {
  return a.directory === b.directory && a.level === b.level && a.project === b.project && a.model === b.model &&
    a.rule.scope === b.rule.scope && a.rule.text === b.rule.text && JSON.stringify(a.forms) === JSON.stringify(b.forms);
}

function currentIndex(rules: ManagedRule[], expected: ManagedRule): number {
  const index = rules.findIndex(entry => entry.rule.id === expected.rule.id);
  if (index < 0 || rules[index].generation !== expected.generation || !sameGrant(rules[index], expected)) {
    throw new Error("Persistent rule changed or revoked");
  }
  return index;
}

export class PersistentRules {
  constructor(private readonly file: string) {}

  unconsumed<T extends { key: string }>(items: T[]): T[] {
    if (!items.length) return [];
    const consumed = new Set(ruleFile(readJson(this.file)).consumed);
    return items.filter(item => !consumed.has(item.key));
  }

  /** All durable grants in creation order. An edit is a new grant. */
  list(): ManagedRule[] {
    return ruleFile(readJson(this.file)).rules;
  }

  save(
    level: PersistentLevel, source: Pick<ManagedRule, "model" | "project" | "rule" | "family" | "directory" | "forms">,
    replace?: ManagedRule, offer?: { key: string; current: () => boolean },
  ): ManagedRule {
    let saved!: ManagedRule;
    updateJson(this.file, raw => {
      const data = ruleFile(raw);
      if (offer) {
        if (data.consumed?.includes(offer.key) || !offer.current()) throw new Error("Stale suggestion");
        (data.consumed ??= []).push(offer.key);
      }
      if (replace !== undefined) data.rules.splice(currentIndex(data.rules, replace), 1);
      if (data.nextId === Number.MAX_SAFE_INTEGER) throw new Error("Persistent rule IDs exhausted");
      const text = cleanRule(source.rule.text);
      if (!text) throw new Error("Invalid persistent rule text");
      saved = {
        forms: source.forms,
        generation: randomUUID(), directory: source.directory ?? ".",
        level, model: source.model, ...(level === "project" ? { project: source.project } : {}),
        ...(source.family ? { family: source.family } : {}),
        rule: { id: `${level[0]}${data.nextId}`, scope: source.rule.scope, text }, uses: 0,
      };
      if (!saved.forms || !validEntry(saved)) throw new Error("Invalid persistent rule");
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
