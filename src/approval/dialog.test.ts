import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, run } from "../tools/gate-harness";
import { ModelInvoker } from "../models/reviewer";
import { getI18n } from "../i18n";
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

test("a manual review explains the grant once and separates the decision from model advice", async () => {
  for (const lang of ["en", "zh"] as const) {
    const h = makeHarness();
    const t = getI18n(lang);
    h.deps.t = t;
    h.deps.lang = lang;
    await run(BashToolGate, h, command);
    const prompt = h.calls.selectBodies[0];
    assert.ok(prompt.includes(t.grantScope("bash", h.ctx.cwd!, false)));
    assert.ok(prompt.indexOf(command.command) < prompt.indexOf(t.modelAdvice));
    assert.equal(prompt.split(t.risk + ": low").length, 2);
    assert.doesNotMatch(prompt, /risk=low/);
  }
});

test("a confirm-only host offers no memory scope and a disabled review explains itself once", async () => {
  const h = makeHarness({ llmAnalysis: false });
  h.ctx.ui.select = undefined;
  await run(BashToolGate, h, command);
  const body = h.calls.confirmBodies[0];
  assert.doesNotMatch(body, /Remembering/);
  assert.equal(body.split("analysis is disabled").length, 2);
  assert.equal(h.calls.analyze, 0);
});

test("a missing registry or unsupported role reads no history and shows no analysis spinner", async () => {
  for (const hasUI of [true, false]) {
    for (const registry of [undefined, {}]) {
      const h = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI });
      h.ctx.modelRegistry = registry;
      const invoker = new ModelInvoker(h.deps.logger, 100);
      h.deps.modelInvoker = invoker;
      let work = 0;
      h.ctx.ui.setStatus = () => { work++; };
      h.deps.contextGatherer.gather = () => work++;
      invoker.analyze = async () => { work++; return null; };
      await run(BashToolGate, h, command);
      assert.equal(work, 0);
      assert.equal(h.calls.delegate, 0);
      assert.equal(h.calls.selectBodies.length, hasUI ? 1 : 0);
    }
  }
});
