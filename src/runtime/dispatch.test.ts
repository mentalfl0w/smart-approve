import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import smartApprove from "../index";
import { builtin, isBlocked, makeContext, makeHost, testBranch, withTemporaryHome } from "../testing/host";
import type { HostRequest, ToolCallEvent } from "../types";

async function fixture(home: string, options = {}) {
  writeFileSync(join(home, ".omp/agent/smart-approve.json"), JSON.stringify({
    llmAnalysis: false, reviewAll: true, relayManualApproval: true, protectedPaths: ["*.review"], ...options,
  }));
  const host = makeHost(["bash", "eval", "write", "edit"].map(name => builtin(name, {})));
  Object.assign(host.api, { supportsFinalToolCall: true });
  smartApprove(host.api);
  const ctx = makeContext(host.notices, true, "s", home);
  const branch = testBranch();
  branch.append();
  Object.assign(ctx.sessionManager!, branch, { getBranch: () => [{ role: "user", content: "Run git status." }] });
  let prompts = 0;
  ctx.ui.approve = async () => { prompts++; return "once"; };
  const select = ctx.ui.select!;
  ctx.ui.select = async (...args) => { prompts++; return select(...args); };
  const answers: string[] = [];
  ctx.resolveToolApproval = (id, choice) => { answers.push(id + "/" + choice); return true; };
  await host.initialize(ctx);
  const emit = (name: string, event: unknown) => host.handlers.get(name)![0](event, ctx);
  const start = (event: ToolCallEvent) => emit("tool_call", event);
  const final = (event: ToolCallEvent, masked = false) => emit("tool_call_final", { ...event, masked });
  const result = (event: ToolCallEvent, isError = false) => emit("tool_result", { ...event, isError });
  const ask = async (event: ToolCallEvent, changes: Partial<HostRequest> = {}, broker?: Partial<HostRequest>[]) => {
    const request: HostRequest = { ...event, toolCallId: event.toolCallId!, sessionId: "s",
      approvalId: "omp-" + event.toolCallId, source: "mode", masked: false, safetyChecks: false,
      answerable: true, ...changes };
    ctx.getPendingToolApprovals = () => (broker ?? [{}]).map(fields => ({ ...request, ...fields }));
    await emit("tool_approval_requested", request);
  };
  return { ctx, branch, emit, start, ask, final, result, answers, prompts: () => prompts };
}

const bash = (toolCallId: string) => ({ toolName: "bash", toolCallId, input: { command: "git status" } });

test("the final hook vetoes rewritten inputs even on unflagged tools and never prompts", () => withTemporaryHome(async home => {
  const h = await fixture(home, { reviewAll: false });
  for (const event of [bash("b"), { toolName: "eval", toolCallId: "e", input: { code: "1+1" } },
    ...["write", "edit", "ast_edit", "apply_patch"].map(toolName =>
      ({ toolName, toolCallId: toolName, input: { path: "normal.txt", content: "text" } }))]) {
    assert.equal(await h.start(event), undefined);
    assert.ok(isBlocked(await h.final({ ...event, input: { ...event.input, extra: true } })));
    assert.ok(isBlocked(await h.final(event)));
  }
  assert.equal(h.prompts(), 0);
}));

test("only an exact, live, direct human decision can satisfy one broker request", () => withTemporaryHome(async home => {
  const h = await fixture(home);
  for (const event of [bash("one"), { toolName: "eval", toolCallId: "two", input: { code: "1+1" } }]) {
    assert.equal(await h.start(event), undefined);
    await h.ask(event);
    await h.ask(event);
    assert.equal(await h.final(event), undefined);
    assert.ok(isBlocked(await h.final(event)));
    await h.result(event);
  }
  assert.equal(h.prompts(), 2);
  assert.deepEqual(h.answers, ["omp-one/once", "omp-two/once"]);
}));

test("host policy, ambiguous broker entries, masking and aborts stay with OMP", () => withTemporaryHome(async home => {
  const h = await fixture(home);
  const cases: Partial<HostRequest>[] = [
    { source: "tool" }, { source: "user" }, { source: "restriction" }, { source: undefined },
    { masked: true }, { masked: undefined }, { safetyChecks: true }, { answerable: false },
    { signal: AbortSignal.abort() }, { sessionId: "other" }, { input: undefined }, { input: { command: "pwd" } },
  ];
  let id = 0;
  for (const fields of cases) {
    const event = bash(String(++id));
    await h.start(event);
    await h.ask(event, fields);
  }
  for (const broker of [[], [{ source: "user" as const }], [{ approvalId: "other" }], [{}, { approvalId: "other" }]]) {
    const event = bash(String(++id));
    await h.start(event);
    await h.ask(event, {}, broker);
  }
  const background = { ...bash("service"), input: { command: "echo text", name: "service" } };
  await h.start(background);
  await h.ask(background);
  const nested = { ...bash("nested"), parentToolCallId: "parent" };
  await h.start(nested);
  await h.ask(nested);
  assert.deepEqual(h.answers, []);
}));

test("parallel calls release the dialog before final dispatch and isolate host denials by approval ID", () => withTemporaryHome(async home => {
  const h = await fixture(home, { relayManualApproval: false });
  const a = bash("a"), b = bash("b");
  await Promise.all([h.start(a), h.start(b)]);
  await h.ask(a);
  await h.ask(b);
  assert.deepEqual(h.answers, []);
  const deny = { sessionId: "s", approvalId: "omp-a", by: "local", approved: false };
  await h.emit("tool_approval_resolved", { ...b, ...deny });
  await h.emit("tool_approval_resolved", { ...a, ...deny });
  assert.ok(isBlocked(await h.final(a)));
  assert.equal(await h.final(b), undefined);
}));

test("reused provider IDs across agents never transfer a manual decision", () => withTemporaryHome(async home => {
  const h = await fixture(home);
  const event = bash("repeat");
  h.ctx.agent = { kind: "main", id: "main" };
  await h.start(event);
  assert.ok(isBlocked(await h.start(event)));
  h.ctx.agent = { kind: "sub", id: "child" };
  assert.equal(await h.start(event), undefined);
  h.ctx.agent = { kind: "main", id: "main" };
  await h.ask(event);
  assert.deepEqual(h.answers, []);
  await h.emit("turn_end", {});
  assert.ok(isBlocked(await h.final(event)));
  h.ctx.agent = { kind: "sub", id: "child" };
  assert.equal(await h.final(event), undefined);
}));

test("a changed branch stops relay and final dispatch without a second review", () => withTemporaryHome(async home => {
  const h = await fixture(home);
  const event = bash("stale");
  await h.start(event);
  h.branch.append();
  await h.ask(event);
  assert.deepEqual(h.answers, []);
  assert.ok(isBlocked(await h.final(event)));
  assert.equal(h.prompts(), 1);
}));

test("an automatic verdict never answers OMP and runs the reviewer only once", () => withTemporaryHome(async home => {
  const h = await fixture(home, { mode: "auto", model: "fixture/model", llmAnalysis: true });
  const model = { provider: "fixture", id: "model", api: "openai-completions", kind: "chat" } as Model<Api>;
  let reviews = 0;
  h.ctx.modelRegistry = { find: () => model, complete: async () => {
    reviews++;
    return { role: "assistant", model: model.id, provider: model.provider, stopReason: "stop",
      content: [{ type: "text", text: JSON.stringify({ risk: "low", effect: "read", ban: "absent",
        reserved: "none", depth: "inspect", summary: "Status", detail: "Requested" }) }] };
  } };
  const event = bash("auto");
  assert.equal(await h.start(event), undefined);
  await h.ask(event);
  assert.equal(await h.final(event), undefined);
  await h.result(event);
  assert.equal(reviews, 1);
  assert.equal(h.prompts(), 0);
  assert.deepEqual(h.answers, []);
}));

test("file grants require a matching, unmasked, successful execution after final approval", () => withTemporaryHome(async home => {
  const h = await fixture(home);
  for (const id of ["early", "failed", "masked", "changed", "ok", "reuse"]) {
    const event = { toolName: "write", toolCallId: id, input: { path: "a.review", content: "sample" } };
    assert.equal(await h.start(event), undefined);
    await h.ask(event);
    if (id !== "early") assert.equal(await h.final(event, id === "masked"), undefined);
    await h.result(id === "changed" ? { ...event, input: { ...event.input, content: "changed" } } : event, id === "failed");
  }
  assert.equal(h.prompts(), 5);
  assert.deepEqual(h.answers, []);
}));
