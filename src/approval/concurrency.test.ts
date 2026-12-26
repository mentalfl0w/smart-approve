import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionLifetimes } from "../runtime/session";
import { BashToolGate } from "../tools/bash-tool";
import { EvalToolGate } from "../tools/eval-tool";
import { FileToolGate } from "../tools/file-tool";
import { ProtectedPathMatcher } from "../analysis/paths";
import { makeHarness, run } from "../tools/gate-harness";
import { testBranch } from "../testing/host";

const command = { command: "curl https://example.invalid/status" };
const cell = { language: "js", code: "Bun.spawn(['pwd'])" };

test("parallel requests wait for an explicit grant, even across host context objects", async () => {
  for (const choice of ["sessionAllow", "permanentAllow", "onceAllow", "deny"] as const) {
    const h = makeHarness();
    h.deps.lifetimes = new SessionLifetimes();
    const branch = testBranch();
    branch.append();
    h.ctx.sessionManager = { ...branch, getSessionId: () => "parallel", getBranch: () => [
      { role: "user", content: "Check the service status." },
    ] };
    h.ctx.hasPendingMessages = () => false;
    h.selectResult = h.deps.t[choice];
    const requests = Array.from({ length: 3 }, () =>
      run(BashToolGate, { ...h, ctx: { ...h.ctx } }, command));
    await Promise.all(requests);
    const reviews = choice === "onceAllow" || choice === "deny" ? 3 : 1;
    assert.equal(h.calls.analyze, reviews, choice);
    assert.equal(h.calls.selectBodies.length, reviews, choice);
    assert.equal(h.calls.delegate, choice === "deny" ? 0 : 3, choice);
    assert.equal(h.calls.session.length, choice === "sessionAllow" ? 1 : 0);
    assert.equal(h.calls.permanent.length, choice === "permanentAllow" ? 1 : 0);
  }
});

test("an aborted waiter returns promptly without releasing a later request", async () => {
  const h = makeHarness();
  const first = Promise.withResolvers<string>();
  const opened = Promise.withResolvers<void>();
  h.ctx.ui.select = async () => { opened.resolve(); return first.promise; };
  const active = run(BashToolGate, h, command);
  await opened.promise;
  const cancel = new AbortController();
  const middle = run(BashToolGate, h, command, cancel.signal);
  cancel.abort();
  assert.deepEqual((await middle).details, { aborted: true });
  const last = run(BashToolGate, h, command);
  await Promise.resolve();
  assert.equal(h.calls.analyze, 1);
  first.resolve(h.deps.t.sessionAllow);
  await Promise.all([active, last]);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 2);
});

test("different tools analyze concurrently but present one prompt at a time", async () => {
  const h = makeHarness();
  const answers = [h.deps.t.onceAllow, h.deps.t.deny];
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let prompts = 0;
  h.ctx.ui.select = async () => {
    const index = prompts++;
    opened.resolve();
    await release.promise;
    return answers[index];
  };
  const calls = [run(BashToolGate, h, command), run(EvalToolGate, h, cell)];
  await opened.promise;
  await Promise.resolve();
  assert.equal(h.calls.analyze, 2);
  assert.equal(prompts, 1);
  release.resolve();
  await Promise.all(calls);
  assert.equal(prompts, 2);
  assert.equal(h.calls.delegate, 1);
});

test("session shutdown cancels both active and queued requests without saving a grant", async () => {
  const h = makeHarness();
  h.deps.lifetimes = new SessionLifetimes();
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  h.ctx.ui.select = async () => { opened.resolve(); return release.promise; };
  const calls = [run(BashToolGate, h, command), run(BashToolGate, h, command), run(EvalToolGate, h, cell)];
  await opened.promise;
  h.deps.lifetimes.end(undefined);
  for (const result of await Promise.all(calls)) assert.deepEqual(result.details, { aborted: true });
  release.resolve(h.deps.t.permanentAllow);
  assert.equal(h.calls.delegate, 0);
  assert.equal(h.calls.permanent.length, 0);
});

test("file reviews require all requested targets to be covered by remembered grants", async () => {
  const h = makeHarness();
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher(["*.review"]));
  const submit = (...paths: string[]) => files.authorize({ toolName: "edit", input: { paths } }, h.ctx);
  h.selectResult = h.deps.t.sessionAllow;
  const paths = ["a.review", "b.review"];
  await Promise.all([submit(...paths), submit(...paths)]);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.session.length, 2);
  h.selectResult = h.deps.t.deny;
  assert.ok((await submit(...paths, "src/c.review"))?.block);
  assert.equal(h.calls.selectBodies.length, 2);
  assert.match(h.calls.selectBodies[1], /src\/c\.review/);
  assert.doesNotMatch(h.calls.selectBodies[1], /b\.review/);
});

test("a model approval and an unstable target cannot grant a second request", async () => {
  const auto = makeHarness({ mode: "auto" });
  await Promise.all([run(BashToolGate, auto, command), run(BashToolGate, auto, command)]);
  assert.equal(auto.calls.analyze, 2);
  assert.equal(auto.calls.delegate, 2);
  const dynamic = makeHarness();
  const params = { command: 'cd "$WORKING_DIR" && pwd' };
  await Promise.all([run(BashToolGate, dynamic, params), run(BashToolGate, dynamic, params)]);
  assert.equal(dynamic.calls.confirmBodies.length, 2);
  assert.equal(dynamic.calls.analyze, 2);
});

test("a queued high-risk edit cannot consume a grant saved by the previous dialog", async () => {
  const h = makeHarness({ mode: "auto", shareProtectedContent: true });
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher(["*.review"]));
  const submit = (content: string) => files.authorize({ toolName: "write", input: { path: "a.review", content } }, h.ctx);
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const classified = Promise.withResolvers<void>();
  h.ctx.ui.select = async () => { opened.resolve(); return release.promise; };
  h.confirmResult = false;
  h.deps.modelInvoker.analyze = async subject => {
    if (subject.includes("replace everything")) {
      classified.resolve();
      return { risk: "high", authorization: "in_scope" };
    }
    return { risk: "medium", authorization: "unclear" };
  };
  const first = submit("minor edit");
  await opened.promise;
  const second = submit("replace everything");
  await classified.promise;
  release.resolve(h.deps.t.sessionAllow);
  assert.equal(await first, undefined);
  assert.equal(h.calls.session.length, 1);
  assert.ok((await second)?.block);
  assert.equal(h.calls.confirmBodies.length, 1);
});

test("waiting in one session leaves another session free to decide", async () => {
  const h = makeHarness();
  h.deps.lifetimes = new SessionLifetimes();
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const other = { ...h, ctx: { ...h.ctx, sessionManager: { getSessionId: () => "other" },
    ui: { ...h.ctx.ui, select: async () => h.deps.t.onceAllow } } };
  h.ctx.ui.select = async () => { opened.resolve(); return release.promise; };
  const pending = run(BashToolGate, h, command);
  await opened.promise;
  await run(BashToolGate, other, command);
  assert.equal(h.calls.delegate, 1);
  release.resolve(h.deps.t.deny);
  assert.equal((await pending).isError, true);
});
