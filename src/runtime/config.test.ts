import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtectedPathMatcher } from "../analysis/paths";
import { ConfigStore } from "./config";

function profile(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "sa-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (raw?: string) => {
    if (raw !== undefined) writeFileSync(join(dir, "smart-approve.json"), raw);
    return new ConfigStore(undefined, dir);
  };
}

test("missing config uses defaults while unreadable JSON cannot start a model or reuse grants", t => {
  const load = profile(t);
  assert.equal(load().config.llmAnalysis, true);
  assert.equal(load().config.reviewAll, false);
  assert.equal(load().config.consentReview, true);
  assert.equal(load().config.requireTurnApprovalForLogs, false);
  assert.equal(load().config.taskScopedApprovals, false);
  for (const raw of ["{", "null", "[]", "false"]) {
    const store = load(raw);
    assert.deepEqual(store.issues, ["smart-approve.json"]);
    assert.equal(store.config.llmAnalysis, false);
    assert.equal(store.config.rememberDecisions, false);
    assert.equal(store.config.enabled, true);
    assert.equal(store.persist({ mode: "auto" }), false);
    assert.equal(readFileSync(store.configPath, "utf8"), raw);
  }
});

test("omitted history budget stays limited; explicit model capacity and numeric limits survive saves", t => {
  const load = profile(t);
  const missing = load();
  assert.equal(missing.config.contextMaxChars, 3000);
  const implicit = load("{}");
  assert.equal(implicit.config.contextMaxChars, 3000);
  assert.equal(implicit.config.contextUsesModelCapacity, false);
  assert.ok(implicit.persist({ mode: "auto" }));
  assert.equal(load().config.contextMaxChars, 3000);
  assert.ok(implicit.setContextBudget("model"));
  assert.equal(load().config.contextMaxChars, Number.MAX_SAFE_INTEGER);
  assert.equal(load().config.contextUsesModelCapacity, true);
  assert.ok(implicit.persist({ mode: "interactive" }));
  assert.equal(load().config.contextUsesModelCapacity, true);
  assert.ok(implicit.setContextBudget(3000));
  assert.equal(load().config.contextMaxChars, 3000);
  assert.equal(load().wasConfigured("contextMaxChars"), true);
  for (const limit of [0, 3000, 2_147_483_647]) {
    const store = load(JSON.stringify({ contextMaxChars: limit }));
    assert.equal(store.config.contextMaxChars, limit);
    assert.equal(store.config.contextUsesModelCapacity, false);
    assert.ok(store.persist({ mode: "auto" }));
    const reloaded = load();
    assert.equal(reloaded.config.contextMaxChars, limit);
    assert.equal(reloaded.config.contextUsesModelCapacity, false);
  }
});

test("a stale budget choice cannot overwrite another process's newer choice", t => {
  const load = profile(t);
  const stale = load("{}");
  const other = load();
  assert.ok(other.setContextBudget(3000));
  assert.equal(stale.setContextBudget("model"), false);
  assert.equal(load().config.contextMaxChars, 3000);
  assert.equal(stale.config.contextMaxChars, 3000);
  const fresh = load();
  assert.ok(fresh.setContextBudget("model"));
  assert.equal(load().config.contextUsesModelCapacity, true);
});

test("invalid legacy history limits cannot silently enable external review on upgrade", t => {
  const load = profile(t);
  for (const contextMaxChars of [2_147_483_648, Number.MAX_SAFE_INTEGER, -1, 0.5, "3000", null]) {
    const store = load(JSON.stringify({ contextMaxChars }));
    assert.deepEqual(store.issues, ["contextMaxChars"]);
    assert.equal(store.config.llmAnalysis, false);
    assert.equal(store.config.rememberDecisions, false);
    assert.equal(store.setReview({ llmAnalysis: true }), false);
    assert.ok(store.persist({ mode: "auto" }));
    assert.equal(JSON.parse(readFileSync(store.configPath, "utf8")).contextMaxChars, contextMaxChars);
    assert.equal(load().config.llmAnalysis, false);
  }
});

test("opening a pre-task profile preserves its policy and bytes", t => {
  const raw = JSON.stringify({ mode: "auto", reviewAll: true, rememberDecisions: true });
  const store = profile(t)(raw);
  assert.deepEqual(store.issues, []);
  assert.equal(store.config.mode, "auto");
  assert.equal(store.config.reviewAll, true);
  assert.equal(store.config.rememberDecisions, true);
  assert.equal(store.config.taskScopedApprovals, false);
  assert.equal(store.config.requireTurnApprovalForLogs, false);
  assert.equal(readFileSync(store.configPath, "utf8"), raw);
});

test("invalid path lists keep built-ins and usable additions, valid lists still replace defaults", t => {
  const load = profile(t);
  const store = load(JSON.stringify({ protectedPaths: ["!.env", "custom.file", null, "!"] }));
  const matcher = new ProtectedPathMatcher(store.config.protectedPaths);
  assert.deepEqual(store.issues, ["protectedPaths"]);
  for (const name of [".env", "custom.file", ".npmrc"]) assert.ok(matcher.isProtected(name), name);
  const empty = load('{"protectedPaths":[]}');
  assert.deepEqual(empty.config.protectedPaths, []);
  assert.deepEqual(empty.issues, []);
  const windows = load(JSON.stringify({ protectedPaths: ["**\\secrets\\*.txt"] }));
  assert.equal(new ProtectedPathMatcher(windows.config.protectedPaths).isProtected("secrets/key.txt"), true);
});

test("bad model, context and coverage fields report names and keep review local", t => {
  const load = profile(t);
  for (const [key, value] of Object.entries({
    contextMaxChars: -1, analysisTimeoutMs: 2 ** 31, shareProtectedContent: "yes", reviewAll: "yes", consentReview: "yes",
    model: "bad value", llmAnalysis: "false", mode: "automatic", autoBlockRisk: 0, coverage: [],
  })) {
    const store = load(JSON.stringify({ [key]: value }));
    assert.deepEqual(store.issues, [key]);
    assert.equal(store.config.llmAnalysis, false);
    assert.equal(store.config.rememberDecisions, false);
    assert.equal(store.config.shareProtectedContent, false);
  }
});

test("a valid profile keeps custom settings and accepts nested model IDs", t => {
  const store = profile(t)(JSON.stringify({
    llmAnalysis: "auto-only", reviewAll: true, experimentalBashConsent: false, consentReview: false, taskScopedApprovals: true, requireTurnApprovalForLogs: true, contextMaxChars: 0, analysisTimeoutMs: 0,
    model: "provider/Org/Model-1:beta", extra: "untouched",
  }));
  assert.deepEqual(store.issues, []);
  assert.equal(store.config.llmAnalysis, "auto-only");
  assert.equal(store.config.reviewAll, true);
  assert.equal(store.config.consentReview, false);
  assert.equal(store.config.requireTurnApprovalForLogs, true);
  assert.equal(store.config.taskScopedApprovals, true);
  assert.equal(store.config.model, "provider/Org/Model-1:beta");
  assert.equal(store.config.analysisTimeoutMs, 0);
  assert.equal(store.config.contextMaxChars, 0);
  assert.ok(store.persist({ mode: "interactive" }));
  assert.equal(JSON.parse(readFileSync(store.configPath, "utf8")).extra, "untouched");
  assert.equal(JSON.parse(readFileSync(store.configPath, "utf8")).reviewAll, true);
  assert.equal(JSON.parse(readFileSync(store.configPath, "utf8")).experimentalBashConsent, false);
});

test("a busy profile keeps the current reviewer and preserves another host's settings", t => {
  const load = profile(t);
  const initial = { model: "@current", rpcIdleTimeoutMs: 700, coverage: { eval: false } };
  const store = load(JSON.stringify(initial));
  const signal = store.reviewSignal;
  const lock = store.configPath + ".lock";
  writeFileSync(lock, "busy");
  assert.equal(store.setReview({ model: "provider/next" }), false);
  assert.equal(store.config.model, "@current");
  assert.equal(signal.aborted, false);
  assert.equal(readFileSync(lock, "utf8"), "busy");
  rmSync(lock);
  assert.ok(load().persist({ mode: "auto" }));
  assert.ok(store.setReview({ llmAnalysis: "auto-only" }));
  assert.deepEqual(JSON.parse(readFileSync(store.configPath, "utf8")), {
    ...initial, mode: "auto", llmAnalysis: "auto-only",
  });
});

test("OMP leaves room for a missing verdict within the host deadline unless configured explicitly", t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const omp = { zod: undefined, pi: { getAgentDir: () => dir } };
  const load = () => new ConfigStore(undefined, undefined, omp);
  assert.equal(load().config.analysisTimeoutMs, 25_000);
  assert.equal(new ConfigStore(undefined, dir, { zod: undefined }).config.analysisTimeoutMs, 30_000);
  for (const analysisTimeoutMs of [0, 2_500, 50_000]) {
    writeFileSync(join(dir, "smart-approve.json"), JSON.stringify({ analysisTimeoutMs }));
    assert.equal(load().config.analysisTimeoutMs, analysisTimeoutMs);
  }
});
