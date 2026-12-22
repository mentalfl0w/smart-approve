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
  assert.deepEqual(gatherer.gather(ctx, 7), ["xxx","stop"]);
  const excerpts = gatherer.gather(ctx, 1007)!;
  assert.equal(excerpts[0].length, 1000);
  assert.deepEqual(excerpts.slice(1), ["stop"]);
});

test("new reviews follow the active branch through corrections and rewinds", () => {
  const gatherer = new SessionContextGatherer();
  const branch = [{ role: "user", content: "read README" }, { role: "assistant", content: "old plan" }];
  const ctx = { sessionManager: { getBranch: () => branch, getEntries: () => [{ role: "user", content: "other branch" }] } } as ExtensionCtx;
  const render = () => gatherer.gather(ctx, 3000).join("\n");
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
  const latest = gatherer.gather(active, 30)[0];
  assert.equal(latest.length, 30);
  assert.match(latest, /^context .*\n…\n.*cancel$/);
});
