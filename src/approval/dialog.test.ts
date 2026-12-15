import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, run } from "../tools/gate-harness";
import { EvalToolGate } from "../tools/eval-tool";
import { BashToolGate } from "../tools/bash-tool";

const cell = { language: "js", code: "Bun.spawn(['pwd'])" };
const command = { command: "git push -f origin main" };

test("OMP native approvals accept only offered scopes and reuse an explicit session grant", async () => {
  for (const answer of ["once", "session", "deny", { grant: "target", always: true }, undefined]) {
    const h = makeHarness();
    const prompts: Array<{ full: string; session?: string }> = [];
    h.ctx.ui.approve = async prompt => { prompts.push(prompt); return answer; };
    await run(EvalToolGate, h, cell);
    await run(EvalToolGate, h, cell);
    assert.equal(prompts.length, answer === "session" ? 1 : 2);
    assert.ok(prompts[0].full.includes(cell.code));
    assert.equal(prompts[0].session, h.deps.t.sessionAllow);
    assert.equal(h.calls.delegate, answer === "session" || answer === "once" ? 2 : 0);
    assert.equal(h.calls.permanent.length, 0);
    assert.equal(h.calls.selectBodies.length, 0);
  }
});

test("unresolved targets never offer or accept a session grant", async () => {
  const h = makeHarness();
  let offered = true;
  h.ctx.ui.approve = async prompt => { offered = "session" in prompt; return "session"; };
  await run(EvalToolGate, h, { language: "js", code: "await write(target, 'data')" });
  assert.equal(offered, false);
  assert.equal(h.calls.delegate, 0);
  assert.deepEqual(h.calls.session, []);
});

test("permanent approvals keep the selector with OMP and Pi permission hints", async () => {
  const h = makeHarness();
  h.ctx.ui.approve = async () => "deny";
  let options;
  h.ctx.ui.select = async (_, choices, opts) => {
    options = opts;
    return choices.indexOf(h.deps.t.permanentAllow);
  };
  await run(BashToolGate, h, command);
  assert.deepEqual(options, { approval: true, blockedKind: "permission", signal: undefined });
  assert.equal(h.calls.permanent.length, 1);
  assert.equal(h.calls.delegate, 1);
});

test("tool and host cancellation dismiss pending native prompts and discard late grants", async () => {
  for (const source of ["host", "tool"]) {
    const h = makeHarness();
    const host = new AbortController();
    const tool = new AbortController();
    h.ctx.signal = host.signal;
    const opened = Promise.withResolvers<AbortSignal | undefined>();
    const pending = Promise.withResolvers<string>();
    h.ctx.ui.approve = async (_, options) => {
      opened.resolve(options?.signal);
      return pending.promise;
    };
    const result = run(EvalToolGate, h, cell, tool.signal);
    const signal = await opened.promise;
    (source === "host" ? host : tool).abort();
    assert.equal(signal?.aborted, true);
    assert.deepEqual((await result).details, { aborted: true });
    pending.resolve("session");
    assert.equal(h.calls.delegate, 0);
    assert.deepEqual(h.calls.session, []);
  }
});

test("a rejected dialog never delegates or issues a second prompt", async () => {
  const h = makeHarness();
  h.ctx.ui.approve = async () => { throw Error("UI closed"); };
  const result = await run(EvalToolGate, h, cell);
  assert.equal(result.isError, true);
  assert.equal(h.calls.delegate, 0);
  assert.deepEqual(h.calls.selectBodies, []);
});

test("cancellation between the fast path and native delegation still stops the call", async () => {
  const h = makeHarness();
  const controller = new AbortController();
  const result = run(BashToolGate, h, { command: "pwd" }, controller.signal);
  controller.abort();
  assert.deepEqual((await result).details, { aborted: true });
  assert.equal(h.calls.delegate, 0);
});
