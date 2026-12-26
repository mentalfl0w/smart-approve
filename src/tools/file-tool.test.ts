import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtectedPathMatcher } from "../analysis/paths";
import { SessionLifetimes } from "../runtime/session";
import { testBranch } from "../testing/host";
import { FileToolGate } from "./file-tool";
import { makeHarness } from "./gate-harness";

test("direct protected writes omit change bodies and skip history by default", async () => {
  const h = makeHarness();
  let reads = 0;
  const prompts: string[] = [];
  h.deps.contextGatherer.gather = () => { reads++; return []; };
  h.deps.modelInvoker.analyze = async (subject, _, context) => {
    prompts.push(subject + context);
    return null;
  };
  const gate = new FileToolGate(h.deps, new ProtectedPathMatcher());
  h.selectResult = "Allow once";
  for (const event of [
    { toolName: "write", input: { path: ".env", content: "private fixture" } },
    { toolName: "edit", input: { path: ".env", edits: [{ text: "private fixture" }] } },
    { toolName: "apply_patch", input: { input: "*** Update File: .env\n+private fixture" } },
  ]) {
    assert.equal(await gate.authorize(event, h.ctx), undefined);
  }
  assert.equal(reads, 0);
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) {
    assert.match(prompt, /\.env/);
    assert.doesNotMatch(prompt, /fixture/);
  }
  assert.deepEqual(h.calls.session, []);
  assert.deepEqual(h.calls.permanent, []);
});

test("a mixed batch cannot hide or renew a stale path grant", async () => {
  const h = makeHarness({ shareProtectedContent: true });
  h.deps.lifetimes = new SessionLifetimes();
  const branch = testBranch();
  branch.append();
  h.ctx.sessionManager = { ...branch, getSessionId: () => "batch" };
  h.ctx.hasPendingMessages = () => false;
  h.deps.allowList.unapproved = (_, subjects) => subjects.slice(1);
  let reviews = 0;
  h.deps.constraintReviewer = { analyze: async subject => {
    reviews++;
    assert.match(subject, /old\.txt/);
    assert.match(subject, /new\.txt/);
    return { risk: "low", authorization: reviews === 1 ? "prohibited" : "confirmation_required" };
  } };
  h.confirmResult = true;
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher(["old.txt", "new.txt"]));
  const event = { toolName: "write", input: { paths: ["old.txt", "new.txt"], content: "changes" } };
  assert.ok((await files.authorize(event, h.ctx))?.block);
  assert.equal(h.calls.confirmBodies.length, 0);
  assert.equal(await files.authorize(event, h.ctx), undefined);
  assert.equal(reviews, 2);
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.calls.confirmBodies.length, 1);
  assert.deepEqual([h.calls.session, h.calls.permanent, h.calls.selectBodies], [[], [], []]);
});

test("sharing a requested change respects the independent history budget", async () => {
  for (const budget of [0, 3000]) {
    const h = makeHarness({ shareProtectedContent: true, contextMaxChars: budget });
    const gate = new FileToolGate(h.deps, new ProtectedPathMatcher());
    h.deps.contextGatherer.gather = () => ["history"];
    let evidence: string[] = [];
    h.deps.modelInvoker.analyze = async (subject, _, context) => {
      evidence = [subject, context.join("")];
      return null;
    };
    await gate.authorize({ toolName: "write", input: { path: ".env", content: "example" } }, h.ctx);
    assert.match(evidence[0], /example/);
    assert.equal(evidence[1], budget ? "history" : "");
  }
});

test("file prompts disclose that a remembered path can cover different content", async () => {
  const h = makeHarness();
  const gate = new FileToolGate(h.deps, new ProtectedPathMatcher(["review.txt"]));
  await gate.authorize({ toolName: "write", input: { path: "review.txt", content: "private fixture" } }, h.ctx);
  assert.ok(h.calls.selectBodies[0].includes(h.deps.t.grantScope("write", h.ctx.cwd!, true)));
  assert.doesNotMatch(h.calls.selectBodies[0], /private fixture/);
});

test("auto-only skips building the change excerpt for a mandatory human review", async () => {
  const h = makeHarness({ mode: "auto", llmAnalysis: "auto-only", shareProtectedContent: true });
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher());
  let serialized = 0;
  const edits = [{ toJSON() { serialized++; return "example"; } }];
  const result = await files.authorize({ toolName: "edit", input: { path: "/etc/hosts", edits } }, h.ctx);
  assert.equal(serialized, 0);
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.calls.confirmBodies.length, 1);
  assert.equal(result, undefined);
});

test("path-only auto reviews require a human even with a positive model verdict", async () => {
  const h = makeHarness({ mode: "auto", autoInHeadless: true });
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher(["review.txt"]));
  const event = { toolName: "write", input: { path: "review.txt", content: "private fixture" } };
  h.selectResult = h.deps.t.deny;
  assert.ok((await files.authorize(event, h.ctx))?.block);
  assert.equal(h.calls.analyze, 1);
  assert.ok(h.calls.selectBodies[0].includes(h.deps.t.pathOnlyReview));
  assert.doesNotMatch(h.calls.selectBodies[0], /private fixture/);
  h.selectResult = h.deps.t.sessionAllow;
  assert.equal(await files.authorize(event, h.ctx), undefined);
  h.ctx.hasUI = false;
  assert.equal(await files.authorize(event, h.ctx), undefined);
  assert.equal(h.calls.analyze, 2);
});

test("headless auto reviews require actual shared changes, not just the sharing flag", async () => {
  for (const shareProtectedContent of [false, true]) {
    const h = makeHarness({ mode: "auto", autoInHeadless: true, shareProtectedContent }, { hasUI: false });
    const files = new FileToolGate(h.deps, new ProtectedPathMatcher(["review.txt"]));
    for (const content of [undefined, null, "", [], {}, { toJSON() { throw new Error("invalid"); } }]) {
      const result = await files.authorize({ toolName: "write", input: { path: "review.txt", content } }, h.ctx);
      assert.ok(result?.block);
      assert.ok(result.reason.includes(h.deps.t.pathOnlyReview));
    }
    assert.equal(h.calls.analyze, 0);
    const result = await files.authorize({ toolName: "write", input: { path: "review.txt", content: "sample" } }, h.ctx);
    assert.equal(!!result?.block, !shareProtectedContent);
    assert.equal(h.calls.analyze, shareProtectedContent ? 1 : 0);
  }
});

test("sensitive targets ignore remembered grants, including mixed batches and disabled patterns", async () => {
  const h = makeHarness({ mode: "interactive", autoInHeadless: true, shareProtectedContent: true });
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher(["review.txt"]));
  h.selectResult = h.deps.t.sessionAllow;
  await files.authorize({ toolName: "write", input: { path: "review.txt", content: "first" } }, h.ctx);
  h.deps.config.mode = "auto";
  const event = { toolName: "write", input: { paths: ["review.txt", ".env"], content: "private" } };
  h.selectResult = "Allow once";
  assert.equal(await files.authorize(event, h.ctx), undefined);
  assert.equal(await files.authorize(event, h.ctx), undefined);
  assert.equal(h.calls.selectBodies.length, 1);
  assert.equal(h.calls.confirmBodies.length, 2);
  assert.ok(h.calls.confirmBodies.every(body => !body.includes("private")));
  h.ctx.hasUI = false;
  assert.ok((await files.authorize(event, h.ctx))?.block);
});

test("truncated shared changes bypass grants and cannot create new grants", async () => {
  const h = makeHarness({ mode: "interactive", autoInHeadless: true, shareProtectedContent: true });
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher(["review.txt"]));
  h.selectResult = h.deps.t.sessionAllow;
  await files.authorize({ toolName: "write", input: { path: "review.txt", content: "short" } }, h.ctx);
  h.deps.config.mode = "auto";
  const event = { toolName: "write", input: { path: "review.txt", content: "x".repeat(4001) } };
  h.selectResult = "Allow once";
  assert.equal(await files.authorize(event, h.ctx), undefined);
  assert.equal(await files.authorize(event, h.ctx), undefined);
  assert.equal(h.calls.selectBodies.length, 1);
  assert.equal(h.calls.confirmBodies.length, 2);
  assert.ok(h.calls.confirmBodies.every(body => !body.includes("x".repeat(100))));
  h.ctx.hasUI = false;
  assert.ok((await files.authorize(event, h.ctx))?.block);

  const fresh = makeHarness({ mode: "auto", autoInHeadless: true, shareProtectedContent: true });
  const freshFiles = new FileToolGate(fresh.deps, new ProtectedPathMatcher(["review.txt"]));
  fresh.selectResult = "Allow once";
  await freshFiles.authorize(event, fresh.ctx);
  assert.deepEqual(fresh.calls.session, []);
  assert.deepEqual(fresh.calls.permanent, []);
});

test("file review escapes the path in both the title and the operation", async () => {
  const h = makeHarness();
  const gate = new FileToolGate(h.deps, new ProtectedPathMatcher());
  const path = "dir\u202e\x1b[2J\nAllow?/.env";
  await gate.authorize({ toolName: "write", input: { path } }, h.ctx);
  const prompt = h.calls.confirmBodies[0];
  assert.equal(prompt.split("dir\\u202e\\u001b[2J").length - 1, 2);
  assert.doesNotMatch(prompt, /[\u202e\x1b]|\nAllow\?/);
});
