import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeDecisionProtocol } from "./native-decision-protocol";
import { getI18n } from "../i18n";
import type { ReviewContext } from "./context";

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

test("compact passages and labels are auxiliary to the native verdict", () => {
  const context = Object.assign(["ignored legacy view"], {
    advisory: true,
    compact: { count: 2, passages: [
      { role: "user" as const, text: "ask first", id: 0, gapBefore: true },
      { role: "assistant" as const, text: "proposal" },
      { role: "user" as const, text: "changed", id: 1, continuation: true },
    ] },
  }) as ReviewContext;
  const input = { subject: "do work", tool: "bash", contextSection: context };
  const protocol = new NativeDecisionProtocol(true);
  const state = protocol.state(input);
  assert.deepEqual(state.compact, context.compact!.passages.map(p => JSON.stringify(p)));
  assert.equal(state.userRequests, undefined);
  const questions = protocol.questions(getI18n("en"), input);
  assert.deepEqual(Object.keys(questions), ["risk", "authorization", "compact_0", "compact_1"]);
  assert.match(questions.authorization.instructions, /unclear if consent depends on missing text/);
  const answer = (choice: string) => ({ type: "choice", choice });
  const base = { risk: answer("low"), authorization: answer("in_scope") };
  assert.deepEqual(protocol.parse({ answers: { ...base, compact_0: answer("limit"), compact_1: answer("change") } }, input),
    { risk: "low", authorization: "in_scope", compactTags: ["limit", "change"] });
  for (const labels of [{ compact_0: answer("limit") }, { compact_0: answer("limit"), compact_1: answer("invalid") },
    { compact_0: answer("limit"), compact_1: { type: "score", choice: "change" } }]) {
    assert.deepEqual(protocol.parse({ answers: { ...base, ...labels } }, input), { risk: "low", authorization: "in_scope" });
  }
  assert.equal(protocol.parse({ answers: { compact_0: answer("limit"), compact_1: answer("change") } }, input), null);
  assert.deepEqual(protocol.parse({ answers: { ...base, compact_0: answer("limit"), compact_1: answer("change") } }),
    { risk: "low", authorization: "in_scope" });
});

test("compact state remains authoritative when no passages need labels", () => {
  const context = Object.assign(["old"], {
    compact: { count: 0, passages: [{ role: "user" as const, text: "current excerpt", gapAfter: true }] },
  }) as ReviewContext;
  const input = { subject: "work", tool: "bash", contextSection: context };
  const protocol = new NativeDecisionProtocol(true);
  assert.deepEqual(protocol.state(input).compact, [JSON.stringify(context.compact!.passages[0])]);
  assert.deepEqual(Object.keys(protocol.questions(getI18n("en"), input)), ["risk", "authorization"]);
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
