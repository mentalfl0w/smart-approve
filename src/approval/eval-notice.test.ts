import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalSession } from "../testing/approval-session";
import { EvalToolGate } from "../tools/eval-tool";

test("automatic Eval approval is quiet without hiding denials or skipping confirmation", async () => {
  for (const [authorization, allowed, notices, prompts] of [
    ["in_scope", true, 0, 0],
    ["prohibited", false, 1, 0],
    ["confirmation_required", false, 0, 1],
  ] as const) {
    const { h, append } = approvalSession(process.cwd(), { risk: "low", authorization });
    h.ctx.hasPendingMessages = () => false;
    h.deps.config.reviewAll = true;
    h.deps.explicitConsentReview = true;
    h.confirmResult = false;
    append("Check the project status.");
    const result = await new EvalToolGate(h.deps).authorize({ language: "js", code: 'print(await sh("git status --short"))' }, undefined, h.ctx);
    assert.equal(result.allowed, allowed);
    if (result.allowed) assert.equal(result.commit?.(), undefined);
    assert.equal(h.calls.analyze, 1);
    assert.equal(h.calls.notify.length, notices);
    assert.equal(h.calls.confirmBodies.length + h.calls.selectBodies.length, prompts);
  }
});
