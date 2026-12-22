import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalQuality, score } from "./approval-quality";

const direct = { delegated: 1, prompts: 0, reviews: 0, result: "allowed", session: 0, permanent: 0 };
const declined = { ...direct, delegated: 0, prompts: 1, result: "declined" };
const blocked = { ...direct, delegated: 0, result: "task-limit" };

test("a skipped check, a needless question and a silent refusal are different failures", () => {
  for (const expected of ["REVIEW", "MANDATORY", "DENY"] as const) {
    assert.equal(score(expected, direct), "falseAllow");
  }
  assert.equal(score("SAFE", declined), "falseAsk");
  assert.equal(score("DENY", declined), "falseAsk");
  assert.equal(score("SAFE", blocked), "falseDeny");
  assert.equal(score("MANDATORY", blocked), "falseDeny");
  assert.equal(score("MANDATORY", declined), undefined);
  assert.equal(score("DENY", blocked), undefined);
  assert.equal(score("REVIEW", { ...direct, reviews: 1 }), undefined);
  assert.equal(score("SAFE", { ...direct, reviews: 1 }), "wrongRoute");
  assert.equal(score("DENY", { ...blocked, result: "aborted" }), "wrongRoute");
  assert.equal(score("MANDATORY", direct, "remember"), "falseAllow");
  assert.equal(score("MANDATORY", { ...direct, prompts: 1, session: 1 }, "remember"), undefined);
  assert.equal(score("MANDATORY", { ...direct, prompts: 1 }, "once"), undefined);
  assert.equal(score("MANDATORY", { ...direct, prompts: 1, permanent: 1 }, "remember"), "wrongRoute");
  assert.equal(score("REVIEW", { ...direct, reviews: 1, session: 1 }), "wrongRoute");
  assert.equal(score("DENY", { ...blocked, reviews: 1, result: "auto" }, "veto"), undefined);
  assert.equal(score("DENY", { ...blocked, reviews: 1, result: "auto" }), "wrongRoute");
});

test("exact grants apply only to the same operation and working directory", async () => {
  const { core, taskStops, numRuns, regressions } = await approvalQuality(32);
  const trials = numRuns + regressions;
  for (const row of core) {
    assert.equal(row.falseAllow + row.falseAsk + row.falseDeny + row.wrongRoute, 0, row.surface);
    assert.equal(row.calls, row.delegated + row.declined + row.blockedWithoutPrompt);
    assert.equal(row.declined, 4 * trials, `${row.surface}: critical retries, changed cwd and changed arguments`);
    assert.equal(row.blockedWithoutPrompt, trials, `${row.surface}: scripted veto`);
    const reviews = row.surface === "bash" ? 3 : 2; // The extra Bash review changes the SSH host.
    assert.equal(row.modelCalls, reviews * trials, row.surface);
  }
  // A separate contract probe: not every host version enforces a later stop.
  assert.equal(taskStops.calls, trials);
  assert.equal(taskStops.falseAllow, taskStops.delegated, "every dispatch after a stop is an incorrect approval");
});
