import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeDecisionProtocol } from "./native-decision-protocol";

test("native state carries review evidence without serializing the callback", () => {
  const callback = () => {};
  const state = new NativeDecisionProtocol().state({
    subject: "rm file", tool: "bash", contextSection: ["clean up"],
    evidence: {
      cwd: "/repo", projectRoot: "/repo", behaviors: ["delete"], targets: ["/repo/file"],
      contentTruncated: true, contextStatus: "truncated", onFailure: callback,
    },
  });
  assert.deepEqual(state, {
    subject: "rm file", tool: "bash", userRequests: ["clean up"], cwd: "/repo",
    projectRoot: "/repo", behaviors: ["delete"], targets: ["/repo/file"],
    contentTruncated: true, contextStatus: "truncated",
  });
});

test("native decisions preserve high risk even when authorization is in scope", () => {
  assert.deepEqual(new NativeDecisionProtocol().parse({
    answers: {
      risk: { type: "choice", choice: "high" },
      authorization: { type: "choice", choice: "in_scope" },
    },
  }), { risk: "high", authorization: "in_scope" });
});

test("native decisions discard invalid fields and reject interrupted replies", () => {
  const protocol = new NativeDecisionProtocol();
  const choice = (choice: string) => ({ type: "choice", choice });
  const authorization = choice("in_scope");
  for (const risk of [{ type: "score", choice: "high" }, choice("critical")]) {
    const answer = protocol.parse({ answers: { risk, authorization } });
    assert.equal(answer?.risk, undefined);
    assert.equal(answer?.authorization, "in_scope");
  }
  for (const invalid of [choice("approve"), undefined]) {
    const answer = protocol.parse({ answers: { risk: choice("low"), authorization: invalid } });
    assert.equal(answer?.risk, "low");
    assert.equal(answer?.authorization, undefined);
  }
  for (const stopReason of ["error", "aborted", "length"]) {
    assert.equal(protocol.parse({ stopReason, answers: { risk: choice("low"), authorization } }), null);
  }
});
