import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllowList } from "../approval/allowlist";
import { ProtectedPathMatcher } from "../analysis/paths";
import { FileToolGate } from "./file-tool";
import { BashToolGate } from "./bash-tool";
import { EvalToolGate } from "./eval-tool";
import { makeHarness, run } from "./gate-harness";

test("the model cannot authorize writes to its own persistent rules or recommendation history", async () => {
  const h = makeHarness({ mode: "auto", shareProtectedContent: true });
  h.selectResult = h.deps.t.deny;
  h.confirmResult = false;
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher([]));
  for (const name of ["smart-approve-rules.json", "smart-approve-history.json"]) {
    const target = `/work/project/${name}`;
    assert.equal((await files.authorize({ toolName: "write", input: { path: target, content: "{}" } }, h.ctx))?.block, true);
    assert.equal((await run(BashToolGate, h, { command: `echo '{}' > ${target}` })).isError, true);
    assert.equal((await run(EvalToolGate, h, { language: "js", code: `await write('${target}', '{}')` })).isError, true);
  }
  assert.equal(h.calls.delegate, 0);
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "sa-write-scope-"));
  const alias = join(cwd, "active");
  for (const name of ["first", "second"]) mkdirSync(join(cwd, name));
  symlinkSync("first", alias, "dir");
  const retarget = () => {
    unlinkSync(alias);
    symlinkSync("second", alias, "dir");
  };
  const h = makeHarness();
  h.ctx.cwd = cwd;
  const storage = join(cwd, "memory.json");
  h.deps.allowList = new AllowList(storage);
  const matcher = new ProtectedPathMatcher(["**/protected.txt"]);
  h.deps.protectedPathMatcher = matcher;
  const files = new FileToolGate(h.deps, matcher);
  const write = () => files.authorize({ toolName: "write", input: { path: "active/protected.txt" } }, h.ctx);
  const cell = () => run(EvalToolGate, h, { language: "js", code: "await write('active/protected.txt', 'sample')" });
  return { h, storage, matcher, write, cell, retarget, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

test("session and persisted grants for a protected alias follow the approved destination only", async t => {
  for (const persistent of [false, true]) {
    const { h, storage, write, retarget, cleanup } = fixture();
    t.after(cleanup);
    h.selectResult = persistent ? h.deps.t.permanentAllow : h.deps.t.sessionAllow;
    assert.equal(await write(), undefined);
    assert.match(h.selectTitle ?? "", /first\/protected\.txt/);
    if (persistent) h.deps.allowList = new AllowList(storage);
    h.selectResult = h.deps.t.deny;
    assert.equal(await write(), undefined);
    assert.equal(h.calls.selectBodies.length, 1);
    retarget();
    assert.ok((await write())?.block);
    assert.match(h.selectTitle ?? "", /second\/protected\.txt/);
    assert.equal(h.calls.selectBodies.length, 2);
  }
});

test("protected Eval writes require confirmation each time and show the current target", async t => {
  const { h, cell, retarget, cleanup } = fixture();
  t.after(cleanup);
  h.confirmResult = true;
  await cell();
  await cell();
  assert.equal(h.calls.delegate, 2);
  assert.equal(h.calls.confirmBodies.length, 2);
  retarget();
  h.confirmResult = false;
  assert.equal((await cell()).isError, true);
  assert.match(h.calls.confirmBodies[2], /second\/protected\.txt/);
  assert.equal(h.calls.delegate, 2);
});

test("a changed destination invalidates pending human approval and creates no permanent grant", async t => {
  const { h, storage, write, retarget, cleanup } = fixture();
  t.after(cleanup);
  h.ctx.ui.select = async () => { retarget(); return h.deps.t.permanentAllow; };
  const result = await write();
  assert.ok(result?.block);
  assert.equal(result.reason, h.deps.t.targetChanged);
  const saved = new AllowList(storage);
  assert.equal(saved.isAllowed("write", "active/protected.txt", h.ctx.cwd!), false);
  h.ctx.ui.select = async () => h.deps.t.deny;
  assert.ok((await write())?.block);
});

test("model approval cannot outlive a write target change", async t => {
  const { h, cell, retarget, cleanup } = fixture();
  t.after(cleanup);
  h.deps.config.mode = "auto";
  h.deps.modelInvoker.analyze = async () => { retarget(); return { risk: "low", authorization: "in_scope" }; };
  const result = await cell();
  assert.deepEqual(result.details, { blocked: true, reason: "target-changed" });
  assert.equal(h.calls.delegate, 0);
});

test("a queued request rechecks the destination before sending evidence or opening a dialog", async t => {
  const { h, write, retarget, cleanup } = fixture();
  t.after(cleanup);
  const opened = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string>();
  h.ctx.ui.select = async () => { opened.resolve(); return answer.promise; };
  const first = write();
  await opened.promise;
  const next = write();
  retarget();
  answer.resolve(h.deps.t.onceAllow);
  for (const result of await Promise.all([first, next])) {
    assert.equal(result?.reason, h.deps.t.targetChanged);
  }
  assert.equal(h.calls.analyze, 1);
});

test("an unsaved permanent decision allows only this call and warns the operator", async t => {
  const { h, storage, write, cleanup } = fixture();
  t.after(cleanup);
  mkdirSync(storage);
  h.selectResult = h.deps.t.permanentAllow;
  assert.equal(await write(), undefined);
  assert.deepEqual(h.calls.notify, [h.deps.t.grantSaveFailed]);
  h.selectResult = h.deps.t.deny;
  assert.ok((await write())?.block);
  assert.equal(h.calls.selectBodies.length, 2);
});

for (const mode of ["interactive", "auto"] as const) {
  test(`a revoked grant invalidates a partial ${mode} file review`, async t => {
    const { h, storage, matcher, cleanup } = fixture();
    t.after(cleanup);
    const dir = h.ctx.cwd!;
    const gate = new FileToolGate(h.deps, matcher);
    const memory = new AllowList(storage);
    assert.ok(memory.rememberPermanent("write", ["first/protected.txt"], dir));
    h.deps.config.mode = mode;
    h.deps.config.shareProtectedContent = true;
    let evidence = "";
    h.deps.modelInvoker.analyze = async subject => {
      evidence = subject;
      if (mode === "auto") unlinkSync(storage);
      return { risk: "low", authorization: "in_scope" };
    };
    h.ctx.ui.select = async () => {
      unlinkSync(storage);
      return h.deps.t.permanentAllow;
    };
    const result = await gate.authorize({
      toolName: "write", input: { paths: ["first/protected.txt", "second/protected.txt"], content: "sample" },
    }, h.ctx);
    assert.ok(result?.block);
    assert.equal(result.reason, h.deps.t.grantRevoked);
    assert.match(evidence, /second/);
    assert.doesNotMatch(evidence, /first/);
    assert.equal(memory.isAllowed("write", "second/protected.txt", dir), false);
  });
}
