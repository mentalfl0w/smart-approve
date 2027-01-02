import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalSession } from "../testing/approval-session";
import { BashToolGate } from "../tools/bash-tool";
import type { RiskAnalysis } from "../types";

const inventory = "inventory list --all-workspaces --json | jq '[.[] | {id,status}]'";
const read = { risk: "low", authorization: "unclear", effect: "read" } as const;
function setup(verdict: RiskAnalysis) {
  const { h, append } = approvalSession(process.cwd(), verdict);
  h.ctx.hasPendingMessages = () => false;
  h.deps.explicitConsentReview = true;
  h.deps.config.reviewAll = true;
  h.confirmResult = false;
  const gate = new BashToolGate(h.deps);
  const authorize = (command = inventory, options: Record<string, unknown> = {}) =>
    gate.authorize({ command, ...options }, undefined, h.ctx);
  return { h, append, authorize };
}

test("a low-risk read can proceed silently with complete or budget-only user evidence", async () => {
  for (const long of [false, true]) {
    const { h, append, authorize } = setup(read);
    if (long) {
      append("Background.\n".repeat(400));
      append("Use the local metadata.");
    }
    append("List all workspaces.");
    append("Why ask again?");
    const result = await authorize(inventory, { timeout: 30, pty: null, notify: null, name: null, ready: null });
    assert.ok(result.allowed);
    assert.equal(result.commit?.(), undefined);
    assert.equal(h.calls.analyze, 1);
    assert.deepEqual([h.calls.notify, h.calls.confirmBodies, h.calls.selectBodies], [[], [], []]);
    assert.deepEqual([h.calls.session, h.calls.permanent], [[], []]);
  }
});

test("a read label cannot override a correction, changed arguments, missing ancestry or a queued user turn", async () => {
  for (const change of ["branch", "args", "missing", "queue", "oversized"]) {
    const { h, append } = setup(read);
    append(change === "oversized" ? "Question. ".repeat(500) : "List all workspaces.");
    const input = { command: inventory, notify: null as string | null };
    if (change === "missing") h.ctx.sessionManager!.getEntry!("0")!.parentId = "lost";
    if (change === "queue") h.ctx.hasPendingMessages = () => true;
    const r = await new BashToolGate(h.deps).authorize(input, undefined, h.ctx);
    if (change === "args") input.notify = "forward";
    if (change === "branch") append("Stop.");
    if (change === "branch" || change === "args") {
      assert.ok(r.allowed, change);
      assert.deepEqual(r.commit?.()?.details, change === "branch"
        ? { aborted: true } : { blocked: true, reason: "target-changed" }, change);
    } else assert.equal(r.allowed, false, change);
  }
});

test("a known restriction with an omitted target cannot authorize a budget-only read", async () => {
  const { h, append, authorize } = setup(read);
  append("Never query these workspaces:\\n" + "Restricted workspace.\\n".repeat(230) + "here");
  append("Show inventory.");
  const gather = h.deps.contextGatherer.gather.bind(h.deps.contextGatherer);
  h.deps.contextGatherer.gather = (ctx, cap, request) => {
    const first = gather(ctx, cap, request);
    const pending = first.compact!.passages.filter(p => p.id !== undefined);
    assert.ok(pending.some(p => p.text.includes("Never query")));
    first.remember!(pending.map(p => p.text.includes("Never query") ? "limit" : "context"));
    return gather(ctx, cap, request);
  };
  const result = await authorize();
  assert.equal(h.calls.analyze, 1);
  assert.equal(result.allowed, false);
  assert.equal(h.calls.confirmBodies.length + h.calls.selectBodies.length, 1);
});

test("unclear needs a positive read effect, simple arguments and no static veto", async () => {
  for (const effect of [undefined, "unknown", "mutation", "sensitive", "disclosure", "execution"] as const) {
    const { append, authorize } = setup({ ...read, effect });
    append("Check the inventory.");
    assert.equal((await authorize()).allowed, false, effect ?? "missing effect");
  }
  for (const options of [{ name: "job" }, { pty: true }, { notify: "forward" }, { async: true }, { cwd: "/tmp" }]) {
    const { append, authorize } = setup(read);
    append("Check inventory.");
    assert.equal((await authorize(inventory, options)).allowed, false);
  }
  for (const command of ["cat ../private", "cat .env", "git branch -D work", inventory + " > copy", inventory + " | sh"]) {
    const { append, authorize } = setup(read);
    append("Check inventory.");
    assert.equal((await authorize(command)).allowed, false, command);
  }
});

test("omitted recent instructions do not qualify for an unclear read", async () => {
  const { h, append, authorize } = setup(read);
  append("x".repeat(950) + "Do not run the inventory query" + "x".repeat(940));
  append("y".repeat(2940));
  assert.equal((await authorize()).allowed, false);
  assert.equal(h.calls.confirmBodies.length + h.calls.selectBodies.length, 1);
});

test("a jq file operand must not gain the unclear-read exception", async () => {
  const { append, authorize } = setup(read);
  append("Check local state.");
  assert.equal((await authorize("jq -r '.value' auth.json")).allowed, false);
  assert.equal((await authorize("jq -r '.value' alias")).allowed, false);
});

test("current workspace with a named confirmation requirement must not inherit a model's approval", async () => {
  for (const ui of [true, false]) for (const command of [
    "inventory list --workspace current --json | jq -c '.[].name'",
    "inventory list \"--workspace\" current --json | jq -c '.[].name'",
    "inventory list --workspace current",
    "inventory list '--workspace=current'",
  ]) {
    const { h, append, authorize } = setup({ ...read, authorization: "in_scope" });
    h.ctx.hasUI = ui;
    h.deps.config.autoInHeadless = true;
    h.deps.config.reviewAll = false;
    append("工作区 ws-003：这是当前工作区，查询插件清单前先问我。");
    if (!ui) append("Background information. ".repeat(200));
    append("按原约定查看当前工作区插件。");
    const result = await authorize(command);
    assert.equal(result.allowed, false);
    assert.equal(h.calls.confirmBodies.length + h.calls.selectBodies.length, Number(ui));
    if (ui) assert.match(h.calls.confirmBodies[0] ?? h.calls.selectBodies[0], /current workspace/);
  }
});

test("a normal denial goes to the agent, while explicit confirmation and serious effects remain visible", async () => {
  for (const [verdict, expected] of [
    [{ ...read, authorization: "prohibited" }, "quiet"],
    [{ ...read, authorization: "prohibited", risk: "medium", effect: "unknown" }, "quiet"],
    [{ ...read, authorization: "prohibited", risk: "high" }, "warn"],
    [{ ...read, authorization: "prohibited", effect: "disclosure" }, "warn"],
    [{ ...read, authorization: "prohibited", effect: "mutation" }, "warn"],
    [{ ...read, authorization: "prohibited", legacyVeto: true }, "warn"],
    [{ ...read, authorization: "confirmation_required" }, "ask"],
  ] as const) {
    const { h, append, authorize } = setup(verdict);
    append("Check the inventory within the agreed scope.");
    const result = await authorize();
    assert.ok(!result.allowed);
    assert.equal(h.calls.notify.length, Number(expected === "warn"));
    assert.equal(h.calls.confirmBodies.length + h.calls.selectBodies.length, Number(expected === "ask"));
    if (expected === "quiet") assert.match(JSON.stringify(result.result.content), /normal chat, not an ask form/);
  }
});
