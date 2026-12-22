import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtectedPathMatcher } from "../analysis/paths";
import { FileToolGate } from "./file-tool";
import { makeHarness } from "./gate-harness";

test("direct protected writes omit change bodies and skip history by default", async () => {
  const h = makeHarness();
  let reads = 0;
  const prompts: string[] = [];
  h.deps.contextGatherer.gather = () => ++reads;
  h.deps.contextGatherer.format = () => "conversation fixture";
  h.deps.modelInvoker.analyze = async (subject, _, __, context) => {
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

test("sharing a requested change respects the independent history budget", async () => {
  for (const budget of [0, 3000]) {
    const h = makeHarness({ shareProtectedContent: true, contextMaxChars: budget });
    const gate = new FileToolGate(h.deps, new ProtectedPathMatcher());
    h.deps.contextGatherer.format = () => "history";
    let evidence: string[] = [];
    h.deps.modelInvoker.analyze = async (subject, _, __, context) => {
      evidence = [subject, context];
      return null;
    };
    await gate.authorize({ toolName: "write", input: { path: ".env", content: "example" } }, h.ctx);
    assert.match(evidence[0], /example/);
    assert.equal(evidence[1], budget ? "history" : "");
  }
});

test("file prompts disclose that a remembered path can cover different content", async () => {
  const h = makeHarness();
  const gate = new FileToolGate(h.deps, new ProtectedPathMatcher());
  await gate.authorize({ toolName: "write", input: { path: ".env", content: "private fixture" } }, h.ctx);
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
  assert.equal(h.calls.selectBodies.length, 1);
  assert.equal(result?.block, true);
});

test("path-only auto reviews require a human even with a positive model verdict", async () => {
  const h = makeHarness({ mode: "auto", autoInHeadless: true });
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher());
  const event = { toolName: "write", input: { path: ".env", content: "private fixture" } };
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
    const files = new FileToolGate(h.deps, new ProtectedPathMatcher());
    for (const content of [undefined, null, "", [], {}, { toJSON() { throw new Error("invalid"); } }]) {
      const result = await files.authorize({ toolName: "write", input: { path: ".env", content } }, h.ctx);
      assert.ok(result?.block);
      assert.ok(result.reason.includes(h.deps.t.pathOnlyReview));
    }
    assert.equal(h.calls.analyze, 0);
    const result = await files.authorize({ toolName: "write", input: { path: ".env", content: "sample" } }, h.ctx);
    assert.equal(!!result?.block, !shareProtectedContent);
    assert.equal(h.calls.analyze, shareProtectedContent ? 1 : 0);
  }
});

test("file review escapes the path in both the title and the operation", async () => {
  const h = makeHarness();
  const gate = new FileToolGate(h.deps, new ProtectedPathMatcher());
  const path = "dir\u202e\x1b[2J\nAllow?/.env";
  await gate.authorize({ toolName: "write", input: { path } }, h.ctx);
  const prompt = h.calls.selectBodies[0];
  assert.equal(prompt.split("dir\\u202e\\u001b[2J").length - 1, 2);
  assert.doesNotMatch(prompt, /[\u202e\x1b]|\nAllow\?/);
});
