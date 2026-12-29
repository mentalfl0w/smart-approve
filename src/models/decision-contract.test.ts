import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionCtx, HostModelRegistry } from "../types";
import { getI18n } from "../i18n";
import { makeHarness } from "../tools/gate-harness";
import { ModelInvoker } from "./reviewer";
import type { OmpNativeJudgmentSupport } from "./omp-native-judge-adapter";

type Backend = "pi" | "omp" | "chat";
const model = { provider: "dummy", id: "offline" };
const subject = "fixture operation";
const context = ["inspect", "do not modify"];
async function exercise(backend: Backend, fields: Record<string, string>, lang: "zh" | "en" = "en") {
  const logs: string[] = [];
  let calls = 0;
  let payload: unknown;
  const native = async (request: unknown) => {
    calls++;
    payload = request;
    return { stopReason: "stop", answers: Object.fromEntries(Object.entries(fields)
      .map(([k, choice]) => [k, { type: "choice", choice }])) };
  };
  const registry = {
    getModelOfType: () => backend === "pi" ? model : undefined,
    classify: (_: unknown, req: unknown) => native(req),
    find: () => ({ ...model, kind: backend === "omp" ? "judge" : "chat" }),
    resolver: () => "fixture",
    resolveModelHeaders: async () => ({}),
    async complete(_: unknown, transcript: { messages: { content: string }[] }) {
      calls++;
      const [q, evidence] = transcript.messages[0].content.split("\n");
      const { instructions, ...questions } = JSON.parse(q);
      assert.equal(instructions, getI18n(lang).nativeDecision.classifyOnly);
      for (const question of Object.values<{ instructions: string }>(questions)) {
        question.instructions = instructions + " " + question.instructions;
      }
      payload = { state: JSON.parse(evidence), questions };
      return { role: "assistant", provider: model.provider, model: model.id, stopReason: "stop",
        content: [{ type: "text", text: JSON.stringify(fields) }] };
    },
  } as unknown as HostModelRegistry;
  const support = { createNativeJudge: () => ({ judge: native }) } as unknown as OmpNativeJudgmentSupport;
  const invoker = new ModelInvoker({ log: s => logs.push(s) }, 1000, async () => support);
  const result = await invoker.analyze(subject, "bash", context, getI18n(lang), "dummy/offline", undefined,
    { modelRegistry: registry } as ExtensionCtx);
  assert.equal(calls, 1);
  assert.ok(payload);
  assert.deepEqual((payload as { state: unknown }).state, { tool: "bash", subject, userRequests: context });
  return { result, payload, logs };
}

const paths: Backend[] = ["pi", "omp", "chat"];
test("three offline adapters have identical evidence, choices and policy results", async () => {
  for (const lang of ["zh", "en"] as const) {
    for (const risk of ["low", "medium", "high"]) {
      for (const authorization of ["in_scope", "out_of_scope", "unclear"]) {
        const entries = await Promise.all(paths.map(k => exercise(k, { risk, authorization }, lang)));
        for (const row of entries) {
          assert.deepEqual(row.payload, entries[0].payload);
          assert.deepEqual(row.result, { risk, authorization });
          assert.ok(row.logs.includes("review " + authorization));
          for (const threshold of ["medium", "high"] as const) {
            const block = risk === "high" || (risk === "medium" && threshold === "medium") || authorization === "out_of_scope";
            const expected = block ? "block" : authorization === "unclear" ? undefined : "allow";
            const policy = makeHarness({ autoBlockRisk: threshold }).deps.policy;
            assert.equal(policy.decide(row.result)?.verdict, expected);
            const lowImpactExpected = risk === "low" && authorization === "unclear" ? "allow" : expected;
            assert.equal(policy.decide(row.result, true)?.verdict, lowImpactExpected);
            if (risk === "low" && authorization === "unclear")
              assert.equal(policy.decide(row.result, true)?.reason, "ai-low-impact");
          }
        }
      }
    }
  }
});

test("partial, legacy and unrecognized results cannot grant permission", async () => {
  const policy = makeHarness().deps.policy;
  const cases: Record<string,string>[] = [
    {}, { risk: "low" }, { authorization: "in_scope" }, { risk: "low", recommend: "allow" },
    { risk: "low", recommend: "deny" }, { risk: "unknown", authorization: "in_scope" },
    { risk: "low", authorization: "yes" }, { risk: "high" }, { authorization: "out_of_scope" },
    { risk: "low", authorization: "in_scope", recommend: "deny" },
  ];
  for (const path of paths) for (const fields of cases) {
    const { result } = await exercise(path, fields);
    const verdict = policy.decide(result)?.verdict;
    assert.notEqual(verdict, "allow");
    assert.notEqual(policy.decide(result, true)?.verdict, "allow");
    if (fields.recommend === "deny" || fields.risk === "high" || fields.authorization === "out_of_scope")
      assert.equal(verdict, "block");
  }
});

test("caller cancellation and outer timeout have separate diagnostics", async () => {
  for (const cancelled of [false, true]) {
    const logs: string[] = [];
    const invoker = new ModelInvoker({ log: s => logs.push(s) }, 10);
    const registry = { find: () => ({ ...model, kind: "chat" }), complete: () => new Promise(() => {}) };
    const result = await invoker.analyze(subject, "bash", [], getI18n("en"), "dummy/offline",
      cancelled ? AbortSignal.abort() : undefined, { modelRegistry: registry } as unknown as ExtensionCtx);
    assert.equal(result, null);
    assert.ok(logs.includes(cancelled ? "review cancelled" : "review timeout"));
  }
});

test("one valid field can veto but cannot authorize on any backend", async () => {
  for (const autoBlockRisk of ["high", "medium"] as const) {
    const policy = makeHarness({ autoBlockRisk }).deps.policy;
    for (const fields of [{}, { risk: "low" }, { risk: "medium" }, { risk: "high" },
      { authorization: "in_scope" }, { authorization: "out_of_scope" }, { authorization: "unclear" }]) {
      const veto = fields.risk === "high" || (fields.risk === "medium" && autoBlockRisk === "medium")
        || fields.authorization === "out_of_scope";
      for (const backend of paths) {
        const { result } = await exercise(backend, fields as Record<string, string>);
        assert.equal(policy.decide(result)?.verdict, veto ? "block" : undefined);
      }
    }
  }
});

test("registry lookup failures never trigger a second lookup or a chat request", async () => {
  for (const host of ["pi", "omp"]) {
    let calls = 0;
    const fail = () => { calls++; throw new Error("offline"); };
    const registry = { getModelOfType: host === "pi" ? fail : undefined, find: fail, complete: fail };
    const invoker = new ModelInvoker({ log() {} }, 1000);
    assert.equal(await invoker.analyze(subject, "bash", [], getI18n("en"), "dummy/offline",
      undefined, { modelRegistry: registry } as unknown as ExtensionCtx), null);
    assert.equal(calls, 1);
  }
});
