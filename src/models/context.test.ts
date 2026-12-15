import assert from "node:assert/strict";
import { test } from "node:test";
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
