import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import smartApprove from "../index";
import { detectLang, getI18n } from "../i18n";
import { builtin, isBlocked, makeContext, makeHost, testBranch, withTemporaryHome } from "../testing/host";
import type { RiskAnalysis, ToolCallEvent } from "../types";

const t = getI18n(detectLang());
const read = (n: number, suffix = "") => `ssh observer@edge.invalid 'docker logs --tail ${n} worker${suffix}'`;
const count = (n: number) => read(n, " | wc -l");

async function setup(home: string, options = {}, cwd = home) {
  writeFileSync(join(home, ".omp/agent/smart-approve.json"), JSON.stringify({
    mode: "auto", model: "fixture/model", taskScopedApprovals: true, ...options,
  }));
  const host = makeHost([builtin("bash", {}), builtin("eval", {})]);
  Object.assign(host.api, { supportsFinalToolCall: true });
  smartApprove(host.api);
  const ctx = makeContext(host.notices, true, "s", cwd);
  ctx.agent = { kind: "main", id: "main" };
  const entries: unknown[] = [], branch = testBranch();
  Object.assign(ctx.sessionManager!, branch, { getBranch: () => entries });
  const menus: string[][] = [], reviews: string[] = [];
  const answer = { choice: t.deny, verdict: { risk: "low", authorization: "in_scope" } as RiskAnalysis };
  ctx.ui.select = async (_, choices) => { menus.push(choices); return answer.choice; };
  ctx.ui.confirm = async () => { menus.push([t.onceAllow, t.deny]); return answer.choice === t.onceAllow; };
  const model = { provider: "fixture", id: "model", api: "openai-completions", kind: "chat" } as Model<Api>;
  ctx.modelRegistry = { find: () => model, complete: async (_, transcript) => {
    const prompt = transcript.messages[0].content;
    reviews.push(prompt);
    const decision = prompt.split("\n", 1)[0].includes('"ban":{"type":"choice"')
      ? { risk: answer.verdict.risk, ban: answer.verdict.authorization === "prohibited" ? "present" : "absent",
          reserved: answer.verdict.authorization === "confirmation_required" ? "pending" : "none",
          depth: answer.verdict.authorization === "in_scope" ? "perform" : "uncertain",
          effect: "execution", summary: "Task step", detail: "Review actual effects" }
      : answer.verdict;
    return { role: "assistant", model: "model", provider: "fixture", stopReason: "stop",
      content: [{ type: "text", text: JSON.stringify(decision) }] };
  } };
  await host.initialize(ctx);
  const emit = (name: string, event: unknown) => host.handlers.get(name)![0](event, ctx);
  async function user(text: string, source = "interactive", content = text) {
    await emit("input", { source, text });
    branch.append();
    const entry = branch.getEntry(branch.getLeafId()!)!;
    Object.assign(entry.message, { content, attribution: "user" });
    entries.push(entry);
    await emit("message_start", { message: entry.message });
  }
  await user("Check the worker queue.");
  let id = 0;
  const event = (command: string) => ({ toolName: "bash", toolCallId: String(++id), input: { command } });
  async function run(command: string, choice = t.deny, isError = false) {
    answer.choice = choice;
    const call = event(command);
    if (isBlocked(await emit("tool_call", call)) ||
        isBlocked(await emit("tool_call_final", { ...call, masked: false }))) return false;
    await emit("tool_result", { ...call, isError });
    return true;
  }
  const manage = (action: string) => host.commands.get("smart-approve")!.handler(action, ctx);
  const revoke = () => manage("revoke r1");
  return { ctx, user, event, run, emit, answer, menus, reviews, revoke, manage, branch, notices: host.notices };
}

for (const operation of [read, count]) {
  test(`auto task mode reuses a bounded ${operation.name} only within the granted input and output`, () => withTemporaryHome(async home => {
    const h = await setup(home);
    assert.ok(await h.run(operation(75), operation === read ? t.turnReadsAllow : t.workflowAllow(75)));
    assert.ok(await h.run(operation(7)));
    assert.equal(h.menus.length, 1);
    assert.equal(await h.run(operation(76)), false);
    assert.equal(await h.run(operation(7).replace("observer@", "another@")), false);
    assert.equal(await h.run(operation === read ? count(7) : read(7)), false);
    await h.user("Check worker again.");
    assert.equal(await h.run(operation(7)), false);
    assert.equal(h.reviews.length, 0);
  }));
}

test("successful preapproval rechecks each later request and stays revocable until dispatch", () => withTemporaryHome(async home => {
  const h = await setup(home);
  assert.ok(await h.run(read(75), t.preapproveRead, true));
  assert.equal(await h.run(read(7)), false);
  assert.ok(await h.run(read(75), t.preapproveRead));
  assert.ok(await h.run(read(7)));
  assert.equal(h.reviews.length, 0);
  await h.user("Compare recent worker logs with yesterday.", "rpc");
  assert.ok(await h.run(read(5)));
  const pending = h.event(read(25));
  assert.equal(await h.emit("tool_call", pending), undefined);
  assert.equal(h.reviews.length, 2);
  assert.ok(h.reviews.every(prompt => prompt.includes("Compare recent worker logs with yesterday.")));
  assert.equal(h.menus.length, 3);
  await h.revoke();
  assert.ok(isBlocked(await h.emit("tool_call_final", { ...pending, masked: false })));
  assert.equal(await h.run(read(7)), false);
  assert.equal(h.reviews.length, 2);
}));

test("a favorable reviewer cannot extend a read through rewritten, injected or incomplete input", () => withTemporaryHome(async home => {
  for (const [source, text, delivered] of [
    ["interactive", "Check the queue.", "Switch to a different service."],
    ["extension", "Check the queue.", "Check the queue."],
    ["rpc", "Check the queue.".repeat(20), "Check the queue.".repeat(20)],
  ]) {
    const h = await setup(home, { contextMaxChars: 128 });
    assert.ok(await h.run(read(75), t.preapproveRead));
    await h.user(text, source, delivered);
    assert.equal(await h.run(read(7)), false);
  }
}));

test("approval conditions still ask once per call while prohibitions and local stops never prompt", () => withTemporaryHome(async home => {
  const h = await setup(home);
  assert.ok(await h.run(read(75), t.preapproveRead));
  await h.user("Get my confirmation before each new read.");
  h.answer.verdict.authorization = "confirmation_required";
  assert.ok(await h.run(read(12), t.onceAllow));
  assert.equal(await h.run(read(12)), false);
  assert.equal(h.menus.length, 3);
  assert.ok(h.menus.slice(1).every(menu => !menu.includes(t.preapproveRead)));
  await h.user("Do not inspect worker output.");
  h.answer.verdict.authorization = "prohibited";
  assert.equal(await h.run(read(12)), false);
  assert.equal(h.reviews.length, 3);
  await h.user("No more log reads.");
  h.answer.verdict.authorization = "in_scope";
  assert.equal(await h.run(read(12)), false);
  assert.equal(h.reviews.length, 3);
  assert.equal(h.menus.length, 3);
}));

test("strict settings, subagents and Eval cannot create preapproved reads", () => withTemporaryHome(async home => {
  for (const options of [{ requireTurnApprovalForLogs: true }, { reviewAll: true }, undefined]) {
    const h = await setup(home, options);
    if (!options) h.ctx.agent = { kind: "sub", id: "child" };
    assert.equal(await h.run(read(50), t.preapproveRead), false);
    assert.ok(h.menus.every(menu => !menu.includes(t.preapproveRead)));
  }
  const h = await setup(home);
  h.answer.verdict.authorization = "confirmation_required";
  assert.ok(isBlocked(await h.emit("tool_call", {
    toolName: "eval", toolCallId: "eval", input: { code: `sh(${JSON.stringify(read(50))})` },
  })));
  assert.equal(h.menus.length, 1);
  assert.ok(h.menus.every(menu => !menu.includes(t.preapproveRead)));
}));

test("preapprove previews a user example without running it, then reviews even its first use", () => withTemporaryHome(async home => {
  const h = await setup(home);
  let preview = "";
  h.ctx.ui.editor = async () => count(75);
  h.ctx.ui.confirm = async (_, body) => { preview = body; return true; };
  await h.manage("preapprove");
  assert.ok(preview.includes(count(75)) && preview.includes(t.preapproveFuture));
  assert.equal(h.reviews.length, 0);
  assert.ok(await h.run(count(12)));
  assert.equal(h.reviews.length, 1);
  assert.match(h.reviews[0], /previously approved this bounded read/);
  assert.ok(!h.reviews[0].includes(t.ruleDefault));
  assert.equal(await h.run(read(12)), false);
  await h.user("Compare again.");
  assert.ok(await h.run(count(10)));
  assert.equal(h.reviews.length, 2);
  await h.manage("promote r1");
  assert.equal(h.notices.at(-1), t.workflowSessionOnly);
  await h.revoke();
  assert.equal(await h.run(count(10)), false);
}));

test("preapproval uses the displayed canonical workspace directory", () => withTemporaryHome(async home => {
  const root = join(home, "workspace");
  const alias = join(home, "workspace-alias");
  mkdirSync(root);
  symlinkSync(root, alias, "junction");
  const h = await setup(home, {}, alias);
  let preview = "";
  h.ctx.ui.editor = async () => count(75);
  h.ctx.ui.confirm = async (_, body) => { preview = body; return true; };
  await h.manage("preapprove");
  assert.ok(await h.run(count(12)));
  assert.ok(preview.includes(JSON.stringify(realpathSync(root))));
  assert.equal(h.reviews.length, 1);
}));

test("preapproval needs a bounded example, explicit confirmation and an uninterrupted input", () => withTemporaryHome(async home => {
  const h = await setup(home);
  h.ctx.ui.editor = async () => "echo hello";
  h.ctx.ui.confirm = async () => true;
  await h.manage("preapprove");
  assert.equal(h.notices.at(-1), t.preapproveExample);
  h.ctx.ui.editor = async () => read(75);
  h.ctx.ui.confirm = async () => false;
  await h.manage("preapprove");
  h.ctx.ui.confirm = async () => { await h.user("Switch to the reporting service."); return true; };
  await h.manage("preapprove");
  assert.equal(await h.run(read(10)), false);
  assert.equal(h.reviews.length, 0);
}));

test("interactive preapproval never inherits the single-read shortcut or a new combination", () => withTemporaryHome(async home => {
  const h = await setup(home, { mode: "interactive" });
  assert.ok(await h.run(read(75), t.preapproveRead));
  await h.user("Continue reading the last 75 worker log lines.");
  assert.ok(await h.run(read(30)));
  assert.equal(h.reviews.length, 1);
  const other = read(45).replace("worker", "report");
  assert.ok(await h.run(other, t.preapproveRead));
  assert.equal(await h.run(read(20, "; docker logs --tail 35 report")), false);
  assert.equal(h.reviews.length, 1);
}));

test("masked arguments cannot create or spend a task range", () => withTemporaryHome(async home => {
  const h = await setup(home);
  h.answer.choice = t.preapproveRead;
  const first = h.event(count(50));
  assert.equal(await h.emit("tool_call", first), undefined);
  assert.equal(await h.emit("tool_call_final", { ...first, masked: true }), undefined);
  await h.emit("tool_result", { ...first, isError: false });
  assert.equal(await h.run(count(15)), false);
  assert.ok(await h.run(count(50), t.preapproveRead));
  const next = h.event(count(15));
  assert.equal(await h.emit("tool_call", next), undefined);
  assert.ok(isBlocked(await h.emit("tool_call_final", { ...next, masked: true })));
}));

test("preapproval preserves risk thresholds and does not renew on a manual fallback", () => withTemporaryHome(async home => {
  const h = await setup(home, { autoBlockRisk: "medium", llmAnalysis: "auto-only" });
  assert.ok(await h.run(count(75), t.preapproveRead));
  await h.user("Compare the worker volumes.");
  h.answer.verdict.risk = "medium";
  assert.equal(await h.run(count(10), t.onceAllow), false);
  h.answer.verdict.risk = "high";
  assert.equal(await h.run(count(10), t.onceAllow), true);
  assert.equal(await h.run(count(10)), false);
  h.answer.verdict = { risk: "low", authorization: "unclear" };
  assert.equal(await h.run(count(10)), false);
  assert.equal(h.reviews.length, 4);
  assert.equal(h.menus.length, 4);
}));

test("a compact preapproval review retains limits but cannot certify omitted history", () => withTemporaryHome(async home => {
  const h = await setup(home, { contextMaxChars: 512 });
  assert.ok(await h.run(read(75), t.preapproveRead));
  const rule = "Confirm before reading another log.";
  await h.user(rule);
  await h.user("A different discussion. ".repeat(80));
  await h.user("Look at the worker again.");
  const prompts: string[][] = [];
  const registry = h.ctx.modelRegistry!;
  registry.complete = async (_, transcript) => {
    const [questions, json] = transcript.messages[0].content.split("\n");
    assert.doesNotMatch(questions, /compact_\d/);
    const state = JSON.parse(json);
    assert.equal(state.contextStatus, "truncated");
    const parts = state.compact.map((s: string) => JSON.parse(s)) as { id?: number; text: string }[];
    const pending = parts.filter(p => p.id !== undefined);
    prompts.push(pending.map(p => p.text));
    assert.ok(parts.some(p => p.text === rule));
    const tags = pending.map(p => ({ id: p.id, kind: p.text === rule ? "limit" : "discard" }));
    const review = { risk: "low", authorization: "in_scope", summary: "Read", detail: "Read" };
    return { role: "assistant", model: "model", provider: "fixture", stopReason: "stop",
      content: [{ type: "text", text: JSON.stringify(tags.length ? { review, tags } : review) }] };
  };
  assert.equal(await h.run(read(10)), false);
  assert.equal(await h.run(read(8)), false);
  assert.deepEqual(prompts.map(text => text.includes(rule)), [true, false]);
  assert.equal(h.menus.length, 3);
}));

const bash = { toolName: "bash", input: { command: "git status" } };
const cell = { toolName: "eval", input: { language: "js", code: "Math.max(2, 3)" } };

async function entry(home: string, options = {}) {
  const { ctx, branch, emit, menus, reviews, answer, user } = await setup(home, { taskScopedApprovals: false, ...options });
  let next = 0;
  async function check(tool: ToolCallEvent, beforeFinal?: () => unknown) {
    const call = { ...tool, toolCallId: String(++next) };
    const p = menus.length, r = reviews.length;
    let blocked = isBlocked(await emit("tool_call", call));
    if (!blocked) {
      await beforeFinal?.();
      blocked = isBlocked(await emit("tool_call_final", { ...call, masked: false }));
      if (!blocked) await emit("tool_result", { ...call, isError: false });
    }
    return { blocked, prompts: menus.length - p, reviews: reviews.length - r };
  }
  return { ctx, emit, branch, reviews, verdict: answer.verdict, check, user };
}

for (const tool of [bash, cell]) {
  test(`task Auto checks unflagged ${tool.toolName} once and distinguishes asking from prohibition`, () => withTemporaryHome(async home => {
    for (const authorization of ["in_scope", "confirmation_required", "prohibited", "unclear"] as const) {
      // Independent intents. A prohibition remains binding across retries of the same input.
      const h = await entry(home, { taskScopedApprovals: true });
      h.verdict.authorization = authorization;
      const ask = authorization === "confirmation_required" || authorization === "unclear";
      assert.deepEqual(await h.check(tool), { blocked: authorization !== "in_scope", prompts: Number(ask), reviews: 1 }, authorization);
      assert.ok(h.reviews.at(-1)!.includes("Check the worker queue."));
    }
  }));
}

test("task Auto keeps single reviews and mandatory prompts", () => withTemporaryHome(async home => {
  const h = await entry(home, { taskScopedApprovals: true });
  const run = (command: string) => h.check({ toolName: "bash", input: { command } });
  assert.deepEqual(await run("node -e 'console.log(42)'"), { blocked: false, reviews: 1, prompts: 0 });
  h.verdict.authorization = "unclear";
  assert.deepEqual(await run("sudo id"), { blocked: true, reviews: 1, prompts: 1 });
}));

test("unflagged calls stay silent outside task Auto consent review", () => withTemporaryHome(async home => {
  for (const options of [{}, { mode: "interactive", taskScopedApprovals: true }, { consentReview: false, taskScopedApprovals: true }]) {
    const h = await entry(home, options);
    for (const tool of [bash, cell]) {
      assert.deepEqual(await h.check(tool, () => h.branch.append("assistant")), { blocked: false, reviews: 0, prompts: 0 });
    }
  }
}));

for (const change of ["input", "delivery", "branch", "queue"]) {
  test(`static dispatch stops silently after a user ${change} change`, () => withTemporaryHome(async home => {
    for (const tool of [bash, cell, { toolName: "write", input: { path: "draft.txt", content: "test" } }]) {
      const h = await entry(home);
      const result = await h.check(tool, async () => {
        if (change === "input") await h.emit("input", { source: "interactive", text: "Pause." });
        if (change === "delivery") await h.emit("message_start", { message: { role: "user", content: "Pause." } });
        if (change === "branch") h.branch.append("user");
        if (change === "queue") h.ctx.hasPendingMessages = () => true;
      });
      assert.deepEqual(result, { blocked: true, reviews: 0, prompts: 0 });
    }
  }));
}

for (const tool of [bash, cell]) {
  test(`task Auto remembers only an explicit stop for the identical ${tool.toolName} retry`, () => withTemporaryHome(async home => {
    const h = await entry(home, { taskScopedApprovals: true });
    await h.user("Do not run that check.");
    h.verdict.authorization = "prohibited";
    assert.deepEqual(await h.check(tool), { blocked: true, prompts: 0, reviews: 1 });
    assert.deepEqual(await h.check(tool), { blocked: true, prompts: 0, reviews: 0 });
    h.verdict.authorization = "in_scope";
    const changed = tool === bash ? { ...bash, input: { ...bash.input, timeout: 5 } }
      : { ...cell, input: { ...cell.input, language: "py" } };
    assert.deepEqual(await h.check(changed), { blocked: false, prompts: 0, reviews: 1 });
    assert.deepEqual(await h.check(tool), { blocked: true, prompts: 0, reviews: 0 });
    await h.user("Now run that check.");
    for (let n = 0; n < 2; n++) assert.deepEqual(await h.check(tool), { blocked: false, prompts: 0, reviews: 1 });
    h.verdict.authorization = "confirmation_required";
    for (let n = 0; n < 2; n++) assert.deepEqual(await h.check(tool), { blocked: true, prompts: 1, reviews: 1 });
  }));
}

test("full review, disabled memory and incomplete context never suppress a repeat review", () => withTemporaryHome(async home => {
  for (const options of [{ reviewAll: true }, { rememberDecisions: false }, { contextMaxChars: 16 }]) {
    const h = await entry(home, { taskScopedApprovals: true, ...options });
    h.verdict.authorization = "prohibited";
    for (let n = 0; n < 2; n++) assert.deepEqual(await h.check(bash), { blocked: true, prompts: 0, reviews: 1 });
  }
}));

test("a branch reset or undelivered input cannot replay a prior task stop", () => withTemporaryHome(async home => {
  for (const event of ["session_tree", "input"]) {
    const h = await entry(home, { taskScopedApprovals: true });
    h.verdict.authorization = "prohibited";
    assert.equal((await h.check(bash)).reviews, 1);
    await h.emit(event, { source: "interactive", text: "Clarification." });
    assert.equal((await h.check(bash)).reviews, 1);
  }
}));

test("a repeated human input is a new review even with identical text", () => withTemporaryHome(async home => {
  const h = await entry(home, { taskScopedApprovals: true });
  h.verdict.authorization = "prohibited";
  for (let i = 0; i < 2; i++) {
    await h.user("Don't run that check.");
    assert.deepEqual(await h.check(bash), { blocked: true, prompts: 0, reviews: 1 });
    assert.deepEqual(await h.check(bash), { blocked: true, prompts: 0, reviews: 0 });
  }
}));

test("concurrent checks cannot consume an unfinished prohibition", () => withTemporaryHome(async home => {
  const h = await entry(home, { taskScopedApprovals: true });
  h.verdict.authorization = "prohibited";
  const parallel = await Promise.all([h.check(bash), h.check(bash)]);
  assert.ok(parallel.every(r => r.blocked && !r.prompts));
  assert.equal(h.reviews.length, 2);
  assert.deepEqual(await h.check(bash), { blocked: true, prompts: 0, reviews: 0 });
}));

const remoteRead = (body: string) => "ssh observer@edge.invalid '" + body + "'";
const statusOnly = remoteRead("docker ps");
const procedures = remoteRead("docker ps; docker stats --no-stream worker; journalctl -n 50");

test("a successful turn grant also covers the listed reads on their own", () => withTemporaryHome(async home => {
  const h = await setup(home);
  assert.ok(await h.run(procedures, t.turnReadsAllow));
  for (const body of ["docker ps", "docker stats --no-stream worker", "docker stats --no-stream worker; docker ps",
    "journalctl -n 10", "journalctl -n 10; docker ps"]) assert.ok(await h.run(remoteRead(body)));
  assert.deepEqual([h.menus.length, h.reviews.length], [1, 0]);
  const next = h.event(statusOnly);
  assert.equal(await h.emit("tool_call", next), undefined);
  await h.revoke();
  assert.ok(isBlocked(await h.emit("tool_call_final", { ...next, masked: false })));
  h.answer.verdict.authorization = "prohibited";
  assert.equal(await h.run(statusOnly), false);
  assert.equal(h.reviews.length, 1);
}));

test("turn reads work with and without logs and require no model or cross-input permission", () => withTemporaryHome(async home => {
  for (const mode of ["interactive", "auto"]) {
    for (const settings of [{ llmAnalysis: false }, { contextMaxChars: 0 }, { llmAnalysis: "auto-only" }]) {
      const h = await setup(home, { mode, ...settings });
      assert.ok(await h.run(remoteRead("docker ps; docker logs --tail 30 worker"), t.turnReadsAllow));
      assert.ok(await h.run(read(8)));
      assert.ok(await h.run(statusOnly));
      assert.deepEqual([h.menus.length, h.reviews.length], [1, 0]);
      if (mode === "interactive" || settings.llmAnalysis !== "auto-only") {
        assert.equal(h.menus[0].includes(t.preapproveRead), false);
      }
      await h.user("Now continue with 5 lines.");
      assert.equal(await h.run(read(5)), false);
    }
  }
}));

test("pending results, stops and one-shot approvals cannot supply a turn source", () => withTemporaryHome(async home => {
  for (const state of ["once", "failed", "sameUser", "tree", "preapproval", "pendingResult", "priorStop", "queued", "actor"]) {
    const h = await setup(home);
    if (state === "pendingResult") {
      const call = h.event(procedures);
      h.answer.choice = t.turnReadsAllow;
      assert.equal(await h.emit("tool_call", call), undefined);
      assert.equal(await h.emit("tool_call_final", { ...call, masked: false }), undefined);
    } else {
      const choice = state === "once" ? t.onceAllow : state === "preapproval" ? t.preapproveRead : t.turnReadsAllow;
      assert.ok(await h.run(procedures, choice, state === "failed"));
    }
    if (state === "sameUser") await h.user("Check the worker queue.");
    if (state === "tree") await h.emit("session_tree", {});
    if (state === "actor") h.ctx.agent = { kind: "main", id: "other" };
    if (state === "queued") h.ctx.hasPendingMessages = () => true;
    h.answer.verdict.authorization = "prohibited";
    if (state === "priorStop") assert.equal(await h.run("node --version"), false);
    const n = h.reviews.length;
    assert.equal(await h.run(statusOnly), false, state);
    if (state !== "queued") assert.equal(h.reviews.length, n + 1, state);
    if (state === "actor" || state === "priorStop") assert.equal(await h.run(remoteRead("journalctl -n 5")), false, state);
  }
}));

test("a turn group cannot cover a changed connection, target, duplicate or extra option", () => withTemporaryHome(async home => {
  for (const input of [
    { command: statusOnly.replace("observer", "other") }, { command: statusOnly.replace("edge", "new") },
    { command: remoteRead("docker stats --no-stream another") }, { command: remoteRead("docker ps; docker ps") },
    { command: statusOnly, timeout: 15 }, { command: statusOnly, pty: true }, { command: statusOnly, async: true },
  ]) {
    const h = await setup(home);
    assert.ok(await h.run(procedures, t.turnReadsAllow));
    h.answer.choice = t.deny;
    h.answer.verdict.authorization = "prohibited";
    assert.ok(isBlocked(await h.emit("tool_call", { ...h.event(statusOnly), input })), JSON.stringify(input));
  }
}));

test("separate reads must still match at final dispatch", () => withTemporaryHome(async home => {
  for (const action of ["input", "masked", "rewrite", "actor", "logActor"]) {
    const h = await setup(home);
    assert.ok(await h.run(procedures, t.turnReadsAllow));
    const call = h.event(action === "logActor" ? remoteRead("journalctl -n 10") : statusOnly);
    assert.equal(await h.emit("tool_call", call), undefined);
    if (action === "input") await h.user("Stop.");
    if (action === "actor" || action === "logActor") h.ctx.agent = { kind: "main", id: "other" };
    if (action === "rewrite") call.input.command = remoteRead("docker stats --no-stream worker");
    assert.ok(isBlocked(await h.emit("tool_call_final", { ...call, masked: action === "masked" })), action);
  }
}));
