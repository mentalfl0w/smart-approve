import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllowList } from "../approval/allowlist";
import { ProtectedPathMatcher } from "../analysis/paths";
import { FileToolGate } from "./file-tool";
import { EvalToolGate } from "./eval-tool";
import { makeHarness, run } from "./gate-harness";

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
  const files = new FileToolGate(h.deps, new ProtectedPathMatcher());
  const write = () => files.authorize({ toolName: "write", input: { path: "active/.env" } }, h.ctx);
  const cell = () => run(EvalToolGate, h, { language: "js", code: "await write('active/.env', 'sample')" });
  return { h, storage, write, cell, retarget, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

test("session and persisted grants for a protected alias follow the approved destination only", async t => {
  for (const persistent of [false, true]) {
    const { h, storage, write, retarget, cleanup } = fixture();
    t.after(cleanup);
    h.selectResult = persistent ? h.deps.t.permanentAllow : h.deps.t.sessionAllow;
    assert.equal(await write(), undefined);
    assert.match(h.selectTitle ?? "", /first\/\.env/);
    if (persistent) h.deps.allowList = new AllowList(storage);
    h.selectResult = h.deps.t.deny;
    assert.equal(await write(), undefined);
    assert.equal(h.calls.selectBodies.length, 1);
    retarget();
    assert.ok((await write())?.block);
    assert.match(h.selectTitle ?? "", /second\/\.env/);
    assert.equal(h.calls.selectBodies.length, 2);
  }
});

test("identical Eval source requires review again after a literal write target changes", async t => {
  const { h, cell, retarget, cleanup } = fixture();
  t.after(cleanup);
  h.selectResult = h.deps.t.sessionAllow;
  await cell();
  h.selectResult = h.deps.t.deny;
  await cell();
  assert.equal(h.calls.delegate, 2);
  assert.equal(h.calls.selectBodies.length, 1);
  retarget();
  assert.equal((await cell()).isError, true);
  assert.match(h.selectTitle ?? "", /second\/\.env/);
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
  assert.equal(saved.isAllowed("write", "active/.env", h.ctx.cwd!), false);
  h.ctx.ui.select = async () => h.deps.t.deny;
  assert.ok((await write())?.block);
});

test("model approval cannot outlive a write target change", async t => {
  const { h, cell, retarget, cleanup } = fixture();
  t.after(cleanup);
  h.deps.config.mode = "auto";
  h.deps.modelInvoker.analyze = async () => { retarget(); return { risk: "low", recommend: "allow" }; };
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
