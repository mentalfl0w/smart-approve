import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PersistentRules } from "./rule-store";
import type { ManagedRule } from "./rule-types";

function profile(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "sa-rules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "profile", "rules.json");
  return { file, first: new PersistentRules(file), second: new PersistentRules(file) };
}

const source: ManagedRule = {
  level: "session", project: "/workspace/one", cwd: "/workspace/one/private", model: "@current",
  rule: { id: "p99", scope: "ssh -p 2222 alice@host", text: "Inspect service status" },
  forms: [{ key: "f".repeat(64) }], uses: 12, lastUsed: 123,
};

test("missing profiles stay absent on read; durable records omit session details and retain exact targets", t => {
  const { file, first, second } = profile(t);
  assert.deepEqual(first.list(), []);
  first.verify([]);
  assert.equal(existsSync(dirname(file)), false);
  const project = first.save("project", source);
  const global = second.save("global", {
    ...source, model: "provider/org/id", rule: { id: "g99", scope: "/usr/bin/git", text: "  Read history  " },
  });
  assert.match(project.rule.id, /^p[1-9]\d*$/);
  assert.notEqual(project.rule.id, "p99");
  assert.match(global.rule.id, /^g[1-9]\d*$/);
  assert.notEqual(global.rule.id, "g99");
  assert.deepEqual(new PersistentRules(file).list(), [
    { level: "project", model: "@current", project: "/workspace/one", uses: 0, directory: ".", generation: project.generation, forms: source.forms,
      rule: { id: project.rule.id, scope: "ssh -p 2222 alice@host", text: "Inspect service status" } },
    { level: "global", model: "provider/org/id", uses: 0, directory: ".", generation: global.generation, forms: source.forms,
      rule: { id: global.rule.id, scope: "/usr/bin/git", text: "Read history" } },
  ]);
});

test("all occurrences revalidate under lock without rewriting the file or its legacy statistics", t => {
  const { file, first, second } = profile(t);
  const project = first.save("project", source);
  const global = second.save("global", source);
  const before = readFileSync(file, "utf8");
  second.verify([project, project]);
  first.verify([project, global, global]);
  assert.throws(() => first.verify([global, project, { ...project, model: "@tiny" }]));
  assert.equal(readFileSync(file, "utf8"), before);
  second.revoke(global);
  assert.throws(() => first.verify([project, global]));
  assert.deepEqual(first.list(), [project]);
});

test("editing, promoting and re-adding after deleting the last rule cannot revive old matches", t => {
  const { first, second } = profile(t);
  const original = first.save("project", source);
  first.verify([original]);
  const edited = second.save("project", source, original);
  assert.notEqual(edited.rule.id, original.rule.id);
  assert.throws(() => first.verify([original]));
  assert.throws(() => first.revoke(original));
  assert.throws(() => first.save("global", source, original));
  assert.deepEqual(first.list(), [edited]);
  const promoted = first.save("global", edited, edited);
  assert.match(promoted.rule.id, /^g[1-9]\d*$/);
  assert.equal("project" in promoted, false);
  assert.throws(() => second.verify([edited]));
  assert.deepEqual(second.list(), [promoted]);
  second.revoke(promoted);
  const restored = first.save("global", source);
  assert.notEqual(restored.rule.id, promoted.rule.id);
  assert.throws(() => second.verify([promoted]));
  assert.deepEqual(second.list(), [restored]);
});

test("an ID alone cannot authorize use, revocation or replacement after a manual profile edit", t => {
  const { first, second, file } = profile(t);
  const original = first.save("project", source);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  for (const change of [
    { project: "/workspace/two" }, { model: "@tiny" },
    { rule: { ...original.rule, text: "Read logs" } },
    { rule: { ...original.rule, scope: "ssh -p 22 alice@host" } },
  ]) {
    const current = { ...original, ...change };
    writeFileSync(file, JSON.stringify({ ...stored, rules: [current] }));
    assert.throws(() => first.verify([original]));
    assert.throws(() => first.revoke(original));
    assert.throws(() => first.save("global", source, original));
    assert.deepEqual(second.list(), [current]);
  }
  assert.throws(() => first.verify([{ ...second.list()[0], level: "session" }]));
});

test("repeated saves reuse the live ID, without conflating scopes or replacing a conflicting edit", t => {
  const { first, second } = profile(t);
  const a = first.save("project", source);
  const b = second.save("project", { ...source, rule: { ...source.rule, text: "List services" } });
  const c = first.save("project", { ...source, project: "/workspace/two" });
  const d = second.save("project", { ...source, model: "@tiny" });
  const e = first.save("project", { ...source, rule: { ...source.rule, scope: "ssh alice@host" } });
  first.verify([a]);
  const duplicate = second.save("project", { ...source, rule: { ...source.rule, text: ` ${source.rule.text}` } });
  assert.equal(duplicate.rule.id, a.rule.id);
  assert.equal(duplicate.uses, 0);
  assert.throws(() => second.save("project", a, b));
  assert.deepEqual(first.list(), [duplicate, b, c, d, e]);
});

test("invalid new permissions cannot replace a valid record", t => {
  const { first, second } = profile(t);
  const original = first.save("project", source);
  for (const bad of [
    { forms: undefined }, { forms: [] }, { project: undefined }, { project: "relative" }, { project: "/repo/../other" }, { project: "/bad\u0000root" },
    { model: "" }, { model: "not a selector" }, { model: "provider/\u202eid" },
    ...["", " ", "a\nb", "\u202ehidden", "x".repeat(301)].map(text => ({ rule: { ...source.rule, text } })),
    ...["", "*", "git log", "ssh", "ssh $host", "ssh -p 65536 host", "ssh host id"]
      .map(scope => ({ rule: { ...source.rule, scope } })),
  ]) assert.throws(() => first.save("project", { ...source, ...bad }, original));
  assert.deepEqual(second.list(), [original]);
});

test("unreadable, ambiguous and unsafe profiles never yield rules or get overwritten", t => {
  const { first, file } = profile(t);
  const a = first.save("project", source);
  const b = first.save("global", source);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  const ruleWith = (patch: object) => ({ ...a, rule: { ...a.rule, ...patch } });
  const malformed = [
    null, [], {}, { ...stored, version: 2 }, { ...stored, unknown: true }, { ...stored, rules: {} },
    ...[0, 1, 2, 3.5, "3", Number.MAX_SAFE_INTEGER + 1].map(nextId => ({ ...stored, nextId })),
    { ...stored, rules: [a, ruleWith({ text: "Read logs" })] },
    { ...stored, rules: [a, ruleWith({ id: "p2" })] },
    ...[
      null, { ...a, cwd: "/hidden" }, { ...a, level: "session" }, { ...a, project: undefined },
      { ...a, project: "relative" }, { ...b, project: "/extra" }, { ...a, model: "" }, { ...a, rule: null },
      { ...a, uses: -1 }, { ...a, uses: 0.1 }, { ...a, uses: 1 }, { ...a, uses: 1, lastUsed: -1 },
      { ...a, lastUsed: 1 }, { ...a, uses: 1, lastUsed: "today" },
      ruleWith({ text: "   " }), ruleWith({ text: " untrimmed" }), ruleWith({ text: "bad\nrule" }),
      ruleWith({ scope: "ssh -p 0 host" }), ruleWith({ command: "private" }),
      ...["g1", "r1", "p0", "p01", "p1e0", "p3", "p9", "p9007199254740992", 1].map(id => ruleWith({ id })),
    ].map(bad => ({ ...stored, rules: [bad] })),
  ];
  for (const raw of ["{", ...malformed.map(value => JSON.stringify(value))]) {
    writeFileSync(file, raw);
    assert.throws(() => first.list(), raw);
    assert.throws(() => first.save("global", { ...source, model: "@tiny" }), raw);
    assert.throws(() => first.revoke(a), raw);
    assert.throws(() => first.verify([a]), raw);
    assert.equal(readFileSync(file, "utf8"), raw);
    assert.equal(existsSync(`${file}.lock`), false);
  }
});

test("exhausted ID counters block writes but legacy usage cannot veto a valid batch", t => {
  const { file, first, second } = profile(t);
  const a = first.save("project", source);
  const b = first.save("global", source);
  const full = { ...b, uses: Number.MAX_SAFE_INTEGER, lastUsed: 123 };
  writeFileSync(file, JSON.stringify({ version: 1, nextId: Number.MAX_SAFE_INTEGER, rules: [a, full] }));
  assert.throws(() => first.save("project", source, a));
  second.verify([a, b]);
  assert.deepEqual(first.list(), [a, full]);
  second.revoke(b);
  assert.deepEqual(first.list(), [a]);
});

test("a competing writer blocks all mutations without consuming its lock or changing visible grants", t => {
  const { file, first, second } = profile(t);
  const a = first.save("project", source);
  writeFileSync(`${file}.lock`, "busy");
  assert.throws(() => second.save("global", source, a));
  assert.throws(() => second.verify([a]));
  assert.throws(() => second.revoke(a));
  assert.equal(readFileSync(`${file}.lock`, "utf8"), "busy");
  assert.deepEqual(first.list(), [a]);
  rmSync(`${file}.lock`);
  second.verify([a]);
  assert.equal(first.list()[0].uses, 0);
});

test("recreating the profile cannot revive an in-flight grant even when its public ID repeats", t => {
  const { first, second, file } = profile(t);
  const stale = first.save("project", source);
  rmSync(file);
  const replacement = second.save("project", source);
  assert.equal(stale.rule.id, replacement.rule.id);
  assert.ok(replacement.generation && replacement.generation !== stale.generation);
  assert.throws(() => first.verify([stale]));
  assert.throws(() => first.revoke(stale));
  assert.throws(() => first.save("global", source, stale));
  assert.deepEqual(second.list(), [replacement]);
});

test("durable directory constraints are canonical, distinct and checked again on use", t => {
  const { first, second } = profile(t);
  const root = first.save("project", source);
  const nested = first.save("project", { ...source, directory: "test" });
  assert.notEqual(nested.rule.id, root.rule.id);
  for (const directory of ["", "..", "../outside", "/absolute", "a/../b", "a/", "./a", "a\nb"]) {
    assert.throws(() => first.save("project", { ...source, directory }));
  }
  assert.throws(() => second.verify([root, { ...nested, directory: "." }]));
  assert.deepEqual(first.list(), [root, nested]);
});

test("form edits invalidate stale matches even when the generation and text are unchanged", t => {
  const { first, second, file } = profile(t);
  const form = { key: "a".repeat(64), limit: { option: "--tail" as const, max: 20 } };
  const saved = first.save("project", { ...source, forms: [form] });
  const stored = JSON.parse(readFileSync(file, "utf8"));
  const replace = (forms: unknown) => writeFileSync(file, JSON.stringify({ ...stored, rules: [{ ...saved, forms }] }));
  for (const forms of [[], {}, [form, form], [{ key: "short" }], [{ ...form, keyword: true }],
    [{ ...form, limit: { option: "--unknown", max: 50 } }], [{ ...form, limit: { ...form.limit, max: -1 } }]]) {
    replace(forms);
    assert.throws(() => second.list());
  }
  replace([{ ...form, limit: { ...form.limit, max: 10 } }]);
  assert.throws(() => first.verify([saved]));
  assert.throws(() => first.revoke(saved));
  assert.throws(() => first.save("global", saved, saved));
  assert.equal(second.list()[0].uses, 0);
});

test("durable v2 grants reject keyword lists, legacy wildcards and multiple alternatives", t => {
  const { first } = profile(t);
  const form = { version: 2 as const, key: "a".repeat(64) };
  for (const forms of [
    [{ ...form, words: ["Retry"], lines: 10 }],
    [{ ...form, keyword: true as const }],
    [form, { ...form, key: "b".repeat(64) }],
    [{ key: "b".repeat(64) }, form],
  ]) {
    assert.throws(() => first.save("project", { ...source, forms }));
  }
  assert.deepEqual(first.list(), []);
});
