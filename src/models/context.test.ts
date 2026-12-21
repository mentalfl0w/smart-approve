import assert from "node:assert/strict";
import { test } from "node:test";
import { getI18n } from "../i18n";
import type { ExtensionCtx } from "../types";
import { SessionContextGatherer } from "./context";

test("the total context budget covers the original task and newest plan excerpts", () => {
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
  assert.equal(gatherer.gather(ctx, 0), null);
  assert.equal(reads, 0);
  assert.deepEqual(gatherer.gather(ctx, 3), { firstUser: "tas", recentAssistant: [] });
  assert.deepEqual(gatherer.gather(ctx, 8), { firstUser: "task", recentAssistant: ["late"] });
  assert.deepEqual(gatherer.gather(ctx, 12), { firstUser: "task", recentAssistant: ["ol", "latest"] });
});

test("a follow-up takes priority even when the original task fills the budget", () => {
  const gatherer = new SessionContextGatherer();
  const ctx = { sessionManager: { getBranch: () => [
    { role: "user", content: "x".repeat(2000) },
    { role: "assistant", content: "old plan" },
    { message: { role: "user", content: [{ type: "text", text: "stop" }] } },
    { role: "assistant", content: "new plan" },
  ] } } as ExtensionCtx;
  assert.deepEqual(gatherer.gather(ctx, 4), { firstUser: null, latestUser: "stop", recentAssistant: [] });
  assert.deepEqual(gatherer.gather(ctx, 7), { firstUser: "xxx", latestUser: "stop", recentAssistant: [] });
  const excerpts = gatherer.gather(ctx, 1007)!;
  assert.equal(excerpts.firstUser?.length, 1000);
  assert.deepEqual(excerpts.recentAssistant, ["new"]);
});

test("new reviews follow the active branch through corrections and rewinds", () => {
  const gatherer = new SessionContextGatherer();
  const branch = [{ role: "user", content: "read README" }, { role: "assistant", content: "old plan" }];
  const ctx = { sessionManager: { getBranch: () => branch, getEntries: () => [{ role: "user", content: "other branch" }] } } as ExtensionCtx;
  const render = () => gatherer.format(gatherer.gather(ctx, 3000), getI18n("en"));
  const before = render();
  branch.push({ role: "user", content: "do not read" });
  assert.match(render(), /original user task\]\nread README\n\[latest user message\]\ndo not read/);
  assert.doesNotMatch(render(), /old plan/);
  branch.pop();
  assert.equal(render(), before);
  branch[0].content = "no tools";
  branch.push({ role: "user", content: "now read README" });
  assert.match(render(), /no tools\n\[latest user message\]\nnow read README/);
});

test("ignore empty messages, avoid duplicates and retain a long correction's ending", () => {
  const gatherer = new SessionContextGatherer();
  const entries = ["task", "task", "\x1b[31m  "].map(content => ({ role: "user", content }));
  const ctx = { sessionManager: { getEntries: () => entries } } as ExtensionCtx;
  assert.deepEqual(gatherer.gather(ctx, 30), { firstUser: "task", recentAssistant: [] });
  entries.push({ role: "user", content: "context ".repeat(250) + "cancel" });
  const latest = gatherer.gather(ctx, 30)!.latestUser!;
  assert.equal(latest.length, 30);
  assert.match(latest, /^context .*\n…\n.*cancel$/);
});
