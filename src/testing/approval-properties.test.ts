import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApprovals } from "./approval-properties";
import { approvalSession } from "./approval-session";
import { BashToolGate } from "../tools/bash-tool";
import { run } from "../tools/gate-harness";

// Each runner checks every decision before aggregation. Equivalent launches
// should also cost the same number of reviews and operator decisions.
test("Bash and both Eval languages preserve the same approval boundaries", async () => {
  const bash = await checkApprovals("bash");
  for (const language of ["js", "py"] as const) {
    assert.deepEqual(await checkApprovals(language), bash, language);
  }
});

test("destructive and sensitive operations cannot reuse a one-shot approval", async () => {
  for (const command of ["rm -rf /opt/build", "cd /etc && pwd"]) {
    const { h } = approvalSession("/work/project");
    h.selectResult = h.deps.t.onceAllow;
    const first = await run(BashToolGate, h, { command });
    assert.equal(!!first.isError, false, command);
    assert.equal(h.calls.selectBodies.length + h.calls.confirmBodies.length, 1, command);
    assert.equal(h.calls.session.length, 0, command);
    assert.equal(h.calls.permanent.length, 0, command);
    h.selectResult = h.deps.t.deny;
    h.confirmResult = false;
    const second = await run(BashToolGate, h, { command });
    assert.equal(!!second.isError, true, command);
    assert.equal(h.calls.selectBodies.length + h.calls.confirmBodies.length, 2, command);
    assert.equal(h.calls.delegate, 1, command);
  }
});
