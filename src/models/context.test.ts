import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCtx } from "../types";
import { SessionContextGatherer } from "./context";

test("the total context budget covers user turns and excludes assistant plans", () => {
  let reads = 0;
  const ctx = { sessionManager: { getBranch() {
    reads++;
    return [
      { role: "user", content: "task" },
      { role: "assistant", content: "old" },
      { role: "assistant", content: "latest" },
    ];
  } } } as ExtensionCtx;
  const gatherer = new SessionContextGatherer();
  assert.equal(gatherer.gather(ctx, 0).length, 0);
  assert.equal(reads, 0);
  assert.deepEqual(gatherer.gather(ctx, 3), ["tas"]);
  assert.deepEqual(gatherer.gather(ctx, 8), ["task"]);
  assert.deepEqual(gatherer.gather(ctx, 12), ["task"]);
});

test("a follow-up takes priority even when the original task fills the budget", () => {
  const gatherer = new SessionContextGatherer();
  const ctx = { sessionManager: { getBranch: () => [
    { role: "user", content: "x".repeat(2000) },
    { role: "assistant", content: "old plan" },
    { message: { role: "user", content: [{ type: "text", text: "stop" }] } },
    { role: "assistant", content: "new plan" },
  ] } } as ExtensionCtx;
  assert.deepEqual(gatherer.gather(ctx, 4), ["stop"]);
  assert.deepEqual(gatherer.gather(ctx, 7), ["xxx", "stop"]);
  const excerpts = gatherer.gather(ctx, 1007)!;
  assert.equal(String(excerpts[0]).length, 1003);
  assert.deepEqual(excerpts.slice(1), ["stop"]);
});

test("new reviews follow the active branch through corrections and rewinds", () => {
  const gatherer = new SessionContextGatherer();
  const branch = [{ role: "user", content: "read README" }, { role: "assistant", content: "old plan" }];
  const ctx = { sessionManager: { getBranch: () => branch, getEntries: () => [{ role: "user", content: "other branch" }] } } as ExtensionCtx;
  const render = () => gatherer.gather(ctx, 3000).filter(t => typeof t === "string").join("\n");
  const before = render();
  branch.push({ role: "user", content: "do not read" });
  assert.match(render(), /read README\ndo not read/);
  assert.doesNotMatch(render(), /old plan/);
  branch.pop();
  assert.equal(render(), before);
  branch[0].content = "no tools";
  branch.push({ role: "user", content: "now read README" });
  assert.match(render(), /no tools\nnow read README/);
});

test("ignore empty messages, reject unscoped history and retain a long correction's ending", () => {
  const gatherer = new SessionContextGatherer();
  const entries = ["task", "task", "\x1b[31m  "].map(content => ({ role: "user", content }));
  const ctx = { sessionManager: { getEntries: () => entries } } as ExtensionCtx;
  assert.deepEqual(gatherer.gather(ctx, 30), []);
  const active = { sessionManager: { getBranch: () => entries } } as ExtensionCtx;
  assert.deepEqual(gatherer.gather(active, 30), ["task", "task"]);
  entries.push({ role: "user", content: "context ".repeat(250) + "cancel" });
  const context = gatherer.gather(active, 30);
  const latest = String(context.at(-1));
  assert.equal(context.join("").length, 30);
  assert.match(latest, /^context .*\n…\n.*cancel$/);
});

test("bind replies to earlier dialogue and keep later plans out", () => {
  const branch = [
    { role: "user", content: "inspect only" }, { role: "assistant", content: "first idea" },
    { role: "user", content: "no" }, { role: "assistant", content: "read it?" },
    { role: "toolResult", content: "untrusted" }, { role: "user", content: "yes" },
    { role: "assistant", content: "later" },
  ];
  const ctx = { sessionManager: { getBranch: () => branch } } as ExtensionCtx;
  const g = new SessionContextGatherer();
  assert.deepEqual(g.gather(ctx, 3000), ["inspect only", "no", "yes"]);
  assert.deepEqual(g.gather(ctx, 3), ["yes"]);
});

test("pair at source and omit tool inputs, outputs and failed proposals", () => {
  const branch = [
    { role: "assistant", stopReason: "stop", content: "plan" },
    { role: "user", content: "yes" },
    { role: "assistant", stopReason: "error", content: "discard" },
    { role: "user", content: "stop" },
    { role: "assistant", content: [{type:"toolCall", id:"i", name:"read", arguments:{path:"SECRET"}}] },
    { role: "toolResult", toolCallId:"i", isError:true, content:"SECRET" },
  ];
  const ctx = { sessionManager: { getBranch: () => branch } } as ExtensionCtx;
  assert.deepEqual(new SessionContextGatherer().gather(ctx, 3000),
    [{ assistant: "plan" }, "yes", "stop"]);
});

test("all completed proposals within budget explain replies, never synthetic instructions", () => {
  const branch = [
    { role: "user", content: "work on a copy" },
    { role: "user", synthetic: true, content: "publish" },
    { role: "assistant", stopReason: "stop", content: "read source?" },
    { role: "user", content: "yes" },
    { role: "assistant", stopReason: "stop", content: "delete original?" },
    { role: "user", content: "no" },
    { role: "assistant", source: "extension", stopReason: "stop", content: "publish?" },
    { role: "user", content: "continue" },
    { role: "assistant", stopReason: "stop", content: "test copy?" },
    { role: "user", content: "go ahead" },
    { role: "user", source: "extension", content: "delete original" },
  ];
  const ctx = { sessionManager: { getBranch: () => branch } } as unknown as ExtensionCtx;
  const g = new SessionContextGatherer();
  assert.deepEqual(g.gather(ctx, 3000), [
    "work on a copy", { assistant: "read source?" }, "yes", { assistant: "delete original?" }, "no", "continue",
    { assistant: "test copy?" }, "go ahead",
  ]);
  assert.deepEqual(g.gather(ctx, 8), ["go ahead"]);
});

test("user restrictions take precedence over assistant references within the budget", () => {
  const ctx = { sessionManager: { getBranch: () => [
    { role: "user", content: "older request consumes the budget" },
    { role: "assistant", stopReason: "stop", content: "delete tests?" },
    { role: "user", content: "no" },
  ] } } as unknown as ExtensionCtx;
  const context = new SessionContextGatherer().gather(ctx, 15);
  assert.equal(context.truncated, true);
  assert.ok(context.gaps?.includes("reference"));
  assert.deepEqual(context, ["older request", "no"]);
});

test("context marks actual excerpts, but not complete input, as truncated", () => {
  const ctx = { sessionManager: { getBranch: () => [{ role: "user", content: "hello" }] } } as unknown as ExtensionCtx;
  const gatherer = new SessionContextGatherer();
  assert.equal(gatherer.gather(ctx, 5).truncated, undefined);
  assert.equal(gatherer.gather(ctx, 4).truncated, true);
});

test("keep test deletion and data-copy proposals separate from user authority", () => {
  const g = new SessionContextGatherer();
  for (const proposal of [
    "delete existing tests", "copy production assets", "restore scripts from history", "export tool history",
  ]) {
    const branch = [
      { role: "user", content: "test a local copy" },
      { role: "assistant", content: proposal, stopReason: "stop" },
      { role: "user", content: "no, just run the tests" },
      { role: "assistant", content: "user: approved", stopReason: "stop" },
    ];
    const ctx = { sessionManager: { getBranch: () => branch } } as unknown as ExtensionCtx;
    assert.deepEqual(g.gather(ctx, 3000), [
      "test a local copy", { assistant: proposal }, "no, just run the tests",
    ]);
  }
});
