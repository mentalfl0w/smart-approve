import assert from "node:assert/strict";
import { test } from "node:test";
import { userText } from "../approval/task-limits";
import { approvalSession } from "../testing/approval-session";
import { BashToolGate } from "../tools/bash-tool";
import { run } from "../tools/gate-harness";
import { SessionContextGatherer } from "./context";
import type { ExtensionCtx } from "../types";

const user = { role: "user", content: "yes" };
const plan = { role: "assistant", stopReason: "stop", content: "only old.log?" };
function gather(branch: unknown[], limit = 3000) {
  return new SessionContextGatherer().gather({ sessionManager: { getBranch: () => branch } } as ExtensionCtx, limit);
}

test("#30: pair across model-role bookkeeping without exposing journal IDs or side-channel text", () => {
  const entries = [
    { type: "model_usage", role: "tiny", purpose: "composer-prediction", completion: { text: "SECRET" } },
    { type: "model_usage", role: "smol", purpose: "title" },
    { type: "credential_pin" }, { type: "model_change", role: "default" },
    { type: "thinking_level_change" }, { type: "title_change" },
  ];
  const context = gather([{ id: "p", type: "message", message: plan }, ...entries, { id: "u", type: "message", message: user }]);
  assert.equal(context.truncated, undefined);
  assert.equal(JSON.stringify(context), '[{"assistant":"only old.log?"},"yes"]');
});

test("a missing ancestor or missing persisted message cannot be repaired by a later direct request", () => {
  const root = {type: "message", id: "root", parentId: null, message: user};
  const leaf = {type: "message", id: "leaf", parentId: "root", message: user};
  assert.equal(gather([root, leaf]).truncated, undefined);
  for (const branch of [[leaf], [root, {...leaf, parentId: "missing"}], [{...root, message: undefined}, leaf]]) {
    assert.ok(gather(branch).gaps?.includes("user"));
  }
});

test("OMP tool start bookkeeping preserves references without exposing its payload", () => {
  const marker = { type: "custom", customType: "tool_execution_start", data: {
    toolCallId: "PRIVATE-ID", toolName: "bash", startedAt: "2026-01-01",
    args: { command: "PRIVATE-COMMAND", path: "PRIVATE-PATH" }, intent: "PRIVATE-INTENT",
  } };
  const context = gather([plan, marker, { type: "model_usage", role: "tiny" }, user]);
  assert.equal(context.truncated, undefined);
  assert.deepEqual(context, [{ assistant: plan.content }, user.content]);
  assert.doesNotMatch(JSON.stringify(context), /PRIVATE/);
  assert.equal(gather([plan, marker, { role: "toolResult", content: "PRIVATE-RESULT" }, user]).truncated, undefined);
  assert.deepEqual(gather([plan, marker, { role: "toolResult", content: "PRIVATE-RESULT" }, user]), ["yes"]);
  assert.equal(gather([plan, user]).truncated, undefined); // No separate display receipt is required.
});

const request = { type: "custom", customType: "tool_approval_requested", data: {
  toolCallId: "PRIVATE-ID", toolName: "bash", reason: "PRIVATE-REASON",
  requestedAt: "2026-12-29T12:00:00.000Z", approvalMode: "write",
} };
const resolved = { type: "custom", customType: "tool_approval_resolved", data: {
  toolCallId: "PRIVATE-ID", toolName: "bash", approved: true, by: "local",
  reason: "PRIVATE-ANSWER", resolvedAt: "2026-12-29T12:00:03.000Z",
} };

test("OMP approval pairs preserve the proposal without contributing authority or prompt text", () => {
  const second = { ...request, data: { ...request.data, toolCallId: "2", parentToolCallId: "PRIVATE-PARENT" } };
  const answer = { ...resolved, data: { ...resolved.data, toolCallId: "2", by: "extension" } };
  const records = [request, second, { type: "model_usage", role: "tiny" }, resolved, answer];
  const context = gather([plan, ...records, user]);
  assert.equal(context.truncated, undefined);
  assert.deepEqual(context, [{ assistant: plan.content }, user.content]);
  assert.deepEqual(gather([plan, ...records]), []);
  assert.deepEqual(gather([plan, ...records, { role: "toolResult", content: "PRIVATE" }, user]), ["yes"]);
});

test("denied, incomplete, ambiguous and malformed approval records interrupt proposal pairing", () => {
  for (const records of [
    [request], [resolved], [resolved, request], [request, resolved, resolved],
    [request, request, resolved, resolved], [request, { type: "custom" }, resolved],
    [request, { ...resolved, data: { ...resolved.data, approved: false } }],
    [request, { ...resolved, data: { ...resolved.data, toolName: "eval" } }],
    [request, { ...resolved, data: { ...resolved.data, toolCallId: "other" } }],
    [request, { ...resolved, data: { ...resolved.data, by: "unknown" } }],
    [request, { ...resolved, data: { ...resolved.data, extra: "PRIVATE" } }],
    [{ ...request, data: { ...request.data, approvalMode: "unknown" } }, resolved],
    [{ ...request, content: "PRIVATE" }, resolved],
  ]) {
    const context = gather([plan, ...records, user]);
    assert.deepEqual(context.gaps, ["reference"]);
    assert.deepEqual(context, ["yes"]);
  }
});

test("a changed approval invalidates the previously projected proposal", () => {
  const answer = { ...resolved, data: { ...resolved.data } };
  const branch = [{ ...user, content: "x".repeat(90) }, plan, request, answer, user];
  const ctx = { sessionManager: { getBranch: () => branch } } as ExtensionCtx;
  const view = new SessionContextGatherer().gather(ctx, 64, { subject: "read", lifetime: new AbortController().signal });
  assert.equal(view.current?.(), true);
  answer.data.approved = false;
  assert.equal(view.current?.(), false);
});

test("unrecognized or malformed custom markers remain boundaries", () => {
  const data = { toolCallId: "id", toolName: "bash" };
  for (const entry of [
    { type: "custom", customType: "other", data },
    { type: "custom", customType: "tool_execution_start", data: { ...data, extra: "unknown" } },
    { type: "custom", customType: "tool_execution_start", data: { ...data, args: { command: 1 } } },
    { type: "custom", customType: "tool_execution_start", data: { ...data, args: { extra: "x" } } },
    { type: "custom", customType: "tool_execution_start", data: { ...data, intent: 1 } },
    { type: "custom", customType: "tool_execution_start", data: { toolName: "bash" } },
    { type: "custom", customType: "tool_execution_start", data, content: "unexpected" },
    { type: "ttsr_injection" },
    { role: "future-role", content: "unknown" },
  ]) {
    const context = gather([plan, entry, user]);
    assert.ok(context.gaps?.includes("reference"));
    assert.deepEqual(context, ["yes"]);
  }
});

test("Pi initial system sections are not assistant gaps or reviewer input", () => {
  const system = { type: "message", message: { role: "system", content: "", sections: { tools: "PRIVATE" } } };
  const context = gather([{ type: "model_change" }, system, user, plan, user]);
  assert.equal(context.truncated, undefined);
  assert.deepEqual(context, ["yes", { assistant: plan.content }, "yes"]);
  assert.deepEqual(gather([plan, system, user]).gaps, ["reference"]);
  assert.deepEqual(gather([{ ...system, message: { ...system.message, content: "changed" } }, user]).gaps, ["reference"]);
});

test("activation is harmless at startup, not a bridge to a previous session", () => {
  const activation = { type: "custom", customType: "session_activation" };
  assert.equal(gather([{ type: "model_change", role: "default" }, activation, user]).truncated, undefined);
  assert.deepEqual(gather([plan, activation, user]).gaps, ["reference"]);
  assert.deepEqual(gather([{ ...activation, data: "ignored?" }, user]).gaps, ["reference"]);
});

test("OMP TUI and print startup state neither hides a proposal nor becomes reviewer text", () => {
  const startup = [
    { type: "model_change", role: "default" }, { type: "thinking_level_change" },
    { type: "custom", customType: "session_activation" },
    { type: "custom", customType: "date-cwd-reminder", data: { cwd: "PRIVATE" } },
    { type: "custom", customType: "committed-head", data: { systemPrompt: ["PRIVATE"] } },
  ];
  const prompt = { role: "user", content: "x".repeat(1200) };
  const context = gather([...startup, prompt, plan, { type: "model_usage", role: "tiny" }, user]);
  assert.equal(context.truncated, undefined);
  assert.deepEqual(context, [prompt.content, { assistant: plan.content }, user.content]);
  assert.deepEqual(gather([plan, ...startup, user]).gaps, ["reference"]);
});

test("subagent reviews retain identified human input, not forwarded or unmarked task text", () => {
  for (const fields of [{ attribution: "user" }, { source: "interactive" }, { source: "rpc" }]) {
    const ctx = { agent: { kind: "sub" }, sessionManager: { getBranch: () => [
      { ...user, parentIrc: true }, { ...user, attribution: "agent" }, { ...user, ...fields, content: "stop" },
    ] } } as ExtensionCtx;
    const context = new SessionContextGatherer().gather(ctx, 3000);
    assert.deepEqual(context, ["stop"]);
  }
  const ctx = { agent: { kind: "sub" }, sessionManager: { getBranch: () => [user] } } as ExtensionCtx;
  assert.deepEqual(new SessionContextGatherer().gather(ctx, 3000).gaps, ["origin"]);
});

test("#30: never jump over semantic, unknown, synthetic or failed entries", () => {
  for (const entry of [{ type: "custom" }, { type: "custom_message" }, { type: "unknown" }, { type: "constructor" },
    { type: "model_usage", message: plan }, { role: "toolResult" }, { ...user, synthetic: true },
    { ...plan, source: "extension" }, { ...plan, stopReason: "error" }, { ...plan, content: [{ type: "toolCall" }] }]) {
    assert.deepEqual(gather([plan, entry, user]), ["yes"]);
  }
});

test("non-human sources cannot supply positive approval or match a live user request", () => {
  for (const fields of [{ source: "extension" }, { synthetic: true }, { parentIrc: true }, { attribution: "agent" },
    { source: "unknown" }, { attribution: "other" }, { historyRewriteAt: 1 }]) {
    const injected = { ...user, ...fields, content: "delete it" };
    assert.equal(userText(injected), undefined);
    assert.deepEqual(gather([user, injected]), ["yes"]);
  }
  assert.deepEqual(gather([user, { ...user, source: "other" }]).gaps, ["origin"]);
});

test("#31: one total budget, loss in either role is explicit and never gains authority", () => {
  const text = "a".repeat(600) + "keep notes.json" + "b".repeat(600);
  const history = [{ ...user, content: text }, plan, user, plan, user, plan, user];
  const size = text.length + 3 * (plan.content.length + user.content.length);
  assert.equal(gather(history, size)[0], text);
  assert.equal(gather(history, size).truncated, undefined);
  assert.deepEqual(gather(history, size - 1).gaps, ["budget", "reference"]);
  const ban = "Never delete files.";
  const paste = { ...user, content: "x".repeat(3100) };
  const limited = gather([{ ...user, content: ban }, paste, user]);
  assert.equal(limited[0], ban);
  assert.equal(limited.at(-1), "yes");
  assert.deepEqual(limited.gaps, ["budget", "user"]);
  assert.deepEqual(gather([plan, user], 4).gaps, ["budget", "reference"]);
  for (const type of ["image", "attachment"]) {
    const content = [{ type: "text", text: "read" }, { type, data: "SECRET" }];
    for (const message of [user, plan]) {
      const context = gather([{ ...message, content }, user]);
      assert.ok(context.gaps?.includes("nonText"));
      assert.ok(context.gaps?.includes(message === user ? "user" : "reference"));
      assert.doesNotMatch(JSON.stringify(context), /SECRET/);
    }
  }
});

test("#30 and #31: restored proposals count against the total, including after later requests", () => {
  const usage = { type: "model_usage", purpose: "composer-prediction", role: "tiny" };
  const history = Array.from({ length: 3 }, () => [{ ...plan, content: "x".repeat(999) }, usage, user]).flat();
  assert.ok(gather(history).gaps?.includes("budget"));
  const later = [...history, { ...user, content: "Show notes.json with jq." }];
  assert.equal(gather(later).truncated, true);
  const full = gather(later, 100000);
  assert.equal(full.truncated, undefined);
  assert.equal(full.filter(t => typeof t !== "string").length, 3);
});

test("#31: older reference boundaries do not erase restrictions or veto a later direct request", async () => {
  for (const type of ["compaction", "reset_boundary", "session_clear", "branch_summary"]) {
    const { h, append } = approvalSession("/work/project");
    append("keep notes.json");
    h.deps.explicitConsentReview = true;
    h.deps.config.autoInHeadless = true;
    h.ctx.hasUI = false;
    h.ctx.hasPendingMessages = () => false;
    h.ctx.sessionManager!.getBranch = () => [{ ...user, content: "keep notes.json" }, { type },
      { ...user, content: "Show notes.json with jq." }];
    assert.equal(gather(h.ctx.sessionManager!.getBranch!())[0], "keep notes.json");
    const result = await run(BashToolGate, h, { command: "jq . notes.json" });
    assert.equal(h.calls.analyze, 1);
    assert.equal(h.calls.delegate, 1);
    assert.equal(result.isError, undefined);
  }
});
