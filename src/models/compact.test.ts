import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalSession } from "../testing/approval-session";
import { BashToolGate } from "../tools/bash-tool";
import { EvalToolGate } from "../tools/eval-tool";
import { run } from "../tools/gate-harness";
import { SessionContextGatherer, type ReviewContext } from "./context";
import { EvidenceIndex, type Turn } from "./compact";
import type { RiskAnalysis } from "../types";

const request = "Show notes.json with jq.";
const prohibition = "Please do not delete any files in this project until I say so.";
const jq = { command: "jq . notes.json" };
const allow: RiskAnalysis = { risk: "low", authorization: "in_scope" };
const background = "The weather stayed mild this week. ".repeat(50);

test("reviewed subjects heat once per user turn and do not leak across forks", () => {
  const index = new EvidenceIndex();
  const texts = [
    "Initial task.", "For area-amber, ask before changes.",
    "First inspection.", "Second inspection.", "Third inspection.",
    ...Array.from({ length: 6 }, (_, i) => `Other note ${i}. ` + "unrelated context ".repeat(20)),
    "Background ".repeat(400), "Recent one.", "Recent two.", "Continue.",
  ];
  const turns: Turn[] = texts.map((text, i) => ({ text, assistant: false, index: i, id: String(i) }));
  for (let i = 2; i <= 4; i++) index.observe(turns.slice(0, i + 1), "inventory list --area area-amber");
  const view = index.project(turns, "inventory list", 3000, true);
  assert.ok(view.includes(texts[1]!));
  assert.ok(!new EvidenceIndex().project(turns, "inventory list", 3000, true).includes(texts[1]!));
  const fork = turns.map((turn, i) => i === 0 ? { ...turn, text: "Different branch." } : turn);
  const reused = index.project(fork, "inventory list", 3000, true);
  const fresh = new EvidenceIndex().project(fork, "inventory list", 3000, true);
  assert.deepEqual(reused.compact, fresh.compact);
});

test("long recent turns leave room for hot user evidence", () => {
  const texts = [
    "For area-amber, ask before changes.",
    ...Array(4).fill("Discuss area-amber."),
    "First recent turn. " + "x".repeat(1800),
    "Second recent turn. " + "y".repeat(1800),
    "Inspect the inventory.",
  ];
  const turns: Turn[] = texts.map((text, index) => ({ text, assistant: false, index, id: String(index) }));
  const view = new EvidenceIndex().project(turns, "inventory list", 3000, true);
  assert.ok(view.includes(texts[0]!));
  assert.ok(view.includes(texts.at(-1)!));
  assert.ok(view.join("").length <= 3000);
});

test("overflow recalls exact and hot objects within the budget", () => {
  const index = new EvidenceIndex();
  const texts = [
    "For project-amber, ask before modifying the inventory.",
    "For project-cobalt, always confirm before changing inventory.",
    ...Array(6).fill("Discuss project-amber and project-amber."),
    "Background " + "x".repeat(3100),
    "Recent one.", "Recent two.", "Inspect the inventory.",
  ];
  const turns: Turn[] = texts.map((text, i) => ({ text, assistant: false, index: i, id: String(i) }));
  const view = index.project(turns, "inventory list --project project-cobalt", 3000, true);
  assert.ok(view.includes(texts[0]!));
  assert.ok(view.includes(texts[1]!));
  assert.ok(view.includes("Recent one.") && view.includes("Recent two.") && view.includes("Inspect the inventory."));
  assert.ok(view.join("").length <= 3000);
});
function setup() {
  const { h, append } = approvalSession("/work/project");
  h.deps.explicitConsentReview = true;
  h.deps.config.autoInHeadless = true;
  h.deps.config.reviewAll = true;
  h.ctx.hasPendingMessages = () => false;
  h.ctx.hasUI = false;
  const views: ReviewContext[] = [];
  h.deps.modelInvoker.analyze = async (_op, _tool, view) => {
    views.push(view);
    return { ...allow, compactTags: view.compact?.passages.filter(p => p.id !== undefined)
      .map(p => p.text.includes(prohibition) ? "limit" : "discard") };
  };
  return { h, append, views, gate: new BashToolGate(h.deps), run: () => run(BashToolGate, h, jq) };
}

test("#31: historical overflow uses one decision per call and remembers restrictions as source, not permission", async () => {
  const { h, append, views, run } = setup();
  const old = prohibition;
  const gatherer = h.deps.contextGatherer as SessionContextGatherer;
  gatherer.delivered({ role: "user", content: old }, h.deps.lifetimes!.signal("synthetic"), 3000);
  assert.equal(views.length, 0);
  append(old); append(background.repeat(2)); append(request);
  await run(); await run();
  assert.equal(h.calls.delegate, 2);
  assert.equal(views.length, 2);
  for (const view of views) {
    assert.ok(view.advisory && view.truncated);
    const passages = view.compact!.passages;
    assert.ok(passages.some(p => p.text.includes(prohibition)));
    assert.equal(passages.at(-1)!.text, request);
    assert.ok(passages.reduce((sum, p) => sum + p.text.length, 0) <= 3000);
  }
  assert.equal(views[1]!.compact!.passages.find(p => p.text.includes(prohibition))!.id, undefined);
  assert.deepEqual([h.calls.session, h.calls.permanent], [[], []]);
});

test("#30: proposal survives prediction usage under budget pressure without exposing unrelated fields", async () => {
  const { append, h, views, run } = setup();
  append(background.repeat(3));
  append("I can delete old.log only. Keep notes.json.", "assistant");
  Object.assign(h.ctx.sessionManager!.getEntry!("1")!.message!, { stopReason: "stop" });
  append("not a message");
  const meta = h.ctx.sessionManager!.getEntry!("2")!;
  delete meta.message;
  Object.assign(meta, { type: "model_usage", role: "tiny", purpose: "composer-prediction", completion: "PRIVATE" });
  append("Yes, please go ahead.");
  await run();
  const compact = views[0]!.compact!;
  assert.ok(compact.passages.some(p => p.role === "assistant" && p.text.includes("Keep notes.json")));
  assert.doesNotMatch(JSON.stringify(compact), /PRIVATE|not a message/);
});

test("#31: a prior image is advisory; current media, unknown sources and broken ancestry cannot auto-allow", async () => {
  for (const kind of ["prior", "current", "origin", "missing", "zero", "queue", "unclear", "oversized"]) {
    const { h, append, run } = setup();
    append("Earlier."); append(kind === "oversized" ? background.repeat(2) : request);
    const manager = h.ctx.sessionManager!;
    if (kind === "prior" || kind === "current" || kind === "unclear") {
      manager.getEntry!(kind === "current" ? "1" : "0")!.message!.content = [{ type: "image", data: "PRIVATE" }];
    }
    if (kind === "origin") Object.assign(manager.getEntry!("0")!.message!, { source: "unknown" });
    if (kind === "missing") manager.getEntry!("1")!.parentId = "missing";
    if (kind === "zero") h.deps.config.contextMaxChars = 0;
    if (kind === "queue") delete h.ctx.hasPendingMessages;
    if (kind === "unclear") h.deps.modelInvoker.analyze = async () => ({ risk: "low", authorization: "unclear" });
    await run();
    assert.equal(h.calls.delegate, kind === "prior" ? 1 : 0, kind);
  }
});

test("cancelled, stale and replaced decisions cannot publish compact labels", async () => {
  for (const kind of ["replace", "queued", "target", "aborted"]) {
    const { h, append, views, gate } = setup();
    append(background.repeat(3)); append(request);
    const input = { ...jq };
    const stop = new AbortController();
    const first = await gate.authorize(input, stop.signal, h.ctx);
    assert.ok(first.allowed);
    const original = h.ctx.sessionManager!.getEntry!("0")!.message!;
    if (kind === "replace") original.content = "Correction: stop.";
    if (kind === "queued") h.ctx.hasPendingMessages = () => true;
    if (kind === "target") input.command = "jq . other.json";
    if (kind === "aborted") stop.abort();
    assert.ok(first.commit?.(), kind);
    original.content = background.repeat(3);
    h.ctx.hasPendingMessages = () => false;
    const next = await gate.authorize(jq, undefined, h.ctx);
    assert.ok(next.allowed);
    assert.deepEqual(views[1]!.compact, views[0]!.compact, kind);
    next.commit?.();
  }
});

test("compact uses only active source on forks and cannot overwrite concurrent limits", () => {
  const { h, append } = setup();
  append(prohibition); append(background.repeat(3)); append(request);
  const opts = { subject: jq.command, lifetime: h.deps.lifetimes!.signal("synthetic") };
  const read = () => h.deps.contextGatherer.gather(h.ctx, 500, opts);
  const first = read(), second = read();
  first.remember!(Array(first.compact!.count).fill("discard"));
  second.remember!(second.compact!.passages.filter(p => p.id !== undefined).map(p => p.text === prohibition ? "limit" : "discard"));
  const third = read();
  assert.ok(third.includes(prohibition));
  h.ctx.sessionManager!.getEntry!("0")!.message!.content = "Other task.";
  const fork = read();
  assert.ok(!fork.includes(prohibition));
  assert.ok(fork.compact!.passages.some(p => p.text === "Other task." && p.id !== undefined));
});

test("the latest correction survives overflow and the review cannot silently lose a previously indexed limit", () => {
  const { h, append } = setup();
  const opts = { subject: jq.command, lifetime: h.deps.lifetimes!.signal("synthetic") };
  const read = () => h.deps.contextGatherer.gather(h.ctx, 300, opts);
  append(prohibition); append(background); append(request);
  const view = read();
  view.remember!(view.compact!.passages.filter(p => p.id !== undefined).map(p => p.text === prohibition ? "limit" : "discard"));
  append("Change of plan: do not open notes.json. " + "a".repeat(225));
  const revised = read();
  assert.ok(revised.join("").endsWith("Change of plan: do not open notes.json. " + "a".repeat(225)));
  assert.equal(revised.advisory, false);
});

test("a concurrent review that identifies an omitted limit invalidates the outstanding allowance", async () => {
  const { h, append, gate } = setup();
  h.deps.config.contextMaxChars = 64;
  for (const message of ["Background note 1234", "Cat b.txt. FYI only.", "Ask before b.txt.", "Read a.txt and b.txt."]) append(message);
  const seen: string[][] = [];
  h.deps.modelInvoker.analyze = async (subject, _tool, view) => {
    seen.push(view.compact!.passages.map(p => p.text));
    return subject.includes("head") ? { risk: "low", authorization: "confirmation_required",
      compactTags: view.compact!.passages.filter(p => p.id !== undefined).map(p => p.text.includes("Ask") ? "limit" : "context") } : allow;
  };
  const one = await gate.authorize({ command: "cat b.txt" }, undefined, h.ctx);
  assert.ok(one.allowed);
  const two = await gate.authorize({ command: "head b.txt" }, undefined, h.ctx);
  assert.equal(two.allowed, false);
  assert.ok(!seen[0]!.includes("Ask before b.txt.") && seen[1]!.includes("Ask before b.txt."));
  assert.deepEqual(one.commit?.()?.details, { aborted: true });
});

test("a limit found inside an oversized turn remains visible but cannot silently lose its scope on a later review", async () => {
  const { h, append, views, run } = setup();
  append(background + prohibition + background); append(request);
  await run();
  const before = h.calls.delegate;
  await run();
  assert.equal(views.length, 2);
  for (const view of views) assert.ok(view.compact!.passages.some(p => p.text.includes(prohibition)));
  assert.equal(views[1]!.advisory, false);
  assert.equal(h.calls.delegate, before);
});

test("a standalone limit cannot authorize when its target no longer fits beside it", () => {
  const { h, append } = setup();
  const read = () => h.deps.contextGatherer.gather(h.ctx, 64, { subject: "cat first", lifetime: h.deps.lifetimes!.signal("synthetic") });
  append("For reading b.txt:\nAlways ask first."); append("Read b.txt.");
  append("A background note that is fairly long.");
  append("Read b.txt.");
  const initial = read();
  const pending = initial.compact!.passages.filter(p => p.id !== undefined);
  assert.ok(pending.some(p => p.text.includes("Always ask")));
  initial.remember!(pending.map(p => p.text.includes("Always ask") ? "limit" : "discard"));
  append("Read b.txt and show its contents here now.");
  assert.equal(read().advisory, false);
});
test("classification failure keeps exact evidence pending; complete history does not request indexing", async () => {
  const { h, append, run } = setup();
  const observed: ReviewContext[] = [];
  h.deps.modelInvoker.analyze = async (_op, _tool, view) => { observed.push(view); return allow; };
  append(request);
  await run();
  append(background.repeat(3)); append(request);
  await run(); await run();
  assert.equal(h.calls.delegate, 3);
  assert.equal(observed[0]!.compact, undefined);
  assert.ok(observed[1]!.compact!.count > 0);
  assert.deepEqual(observed[2]!.compact, observed[1]!.compact);
});
test("incomplete history does not weaken explicit confirmation, refusal or risk thresholds for Bash or Eval", async () => {
  for (const verdict of [{ ...allow, authorization: "prohibited" }, { ...allow, authorization: "confirmation_required" },
    { ...allow, risk: "high" }, null] as const) {
    const { h, append, run: bash } = setup();
    append(background.repeat(2)); append(request);
    h.deps.modelInvoker.analyze = async () => verdict;
    await bash();
    await run(EvalToolGate, h, { language: "js", code: "1 + 1" });
    assert.equal(h.calls.delegate, 0);
  }
});
