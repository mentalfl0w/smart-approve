import { test } from "node:test";
import { replayWorkflows } from "../testing/workflow-replay";

test("issue 21 replays fixed pipelines, independent reads, mixed writes and unresolved SSH targets", async () => {
  await replayWorkflows();
});
