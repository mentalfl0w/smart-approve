import { ModelInvoker } from "./reviewer";
import type { ExtensionCtx } from "../types";
import { test } from "node:test";
import assert from "node:assert/strict";
import { getI18n } from "../i18n";
import { PiClassifierDecisionAdapter } from "./pi-classifier-adapter";
import { NativeDecisionProtocol } from "./native-decision-protocol";
import type { NativeDecisionInput } from "./native-decision-protocol";
import type { LoggerLike } from "../runtime/logger";

const input: NativeDecisionInput = {
  subject: "git push --force origin feature",
  tool: "bash",
  contextSection: ["The user asked to publish a feature branch."],
};
const translations = getI18n("en");
const silentLogger: LoggerLike = { log() {} };

test("Pi classifier adapter maps registered classifier answers", async () => {
  const classifierModel = { id: "jev-latest", provider: "typesafe", type: "classifier" };
  const registry = {
    getModelOfType(type: string, provider: string, modelId: string) {
      assert.equal(type, "classifier");
      assert.equal(provider, "typesafe");
      assert.equal(modelId, "jev-latest");
      return classifierModel;
    },
    async classify(model: unknown) {
      assert.equal(model, classifierModel);
      return {
        stopReason: "stop",
        answers: {
          risk: { type: "choice", choice: "medium", probabilities: {}, confidence: 1 },
          authorization: { type: "choice", choice: "in_scope", probabilities: {}, confidence: 1 },
        },
      };
    },
  };
  const adapter = new PiClassifierDecisionAdapter(new NativeDecisionProtocol(), silentLogger);

  assert.deepEqual(
    await adapter.tryAnalyze(registry, "typesafe/jev-latest", input, translations),
    { matched: true, analysis: { risk: "medium", authorization: "in_scope" } },
  );
});

test("Pi classifier errors do not produce an approval result", async () => {
  const registry = {
    getModelOfType: () => ({ id: "jev-latest", provider: "typesafe", type: "classifier" }),
    classify: async () => ({
      stopReason: "error",
      errorMessage: "account unavailable",
      answers: {},
    }),
  };
  const adapter = new PiClassifierDecisionAdapter(new NativeDecisionProtocol(), silentLogger);

  assert.deepEqual(
    await adapter.tryAnalyze(registry, "typesafe/jev-latest", input, translations),
    { matched: true, analysis: null, failure: "invalid" },
  );
});

test("Pi classifier lookup errors stop backend selection", async () => {
  const adapter = new PiClassifierDecisionAdapter(new NativeDecisionProtocol(), silentLogger);
  const registry = {
    getModelOfType() {
      throw new Error("registry unavailable");
    },
  };

  assert.deepEqual(
    await adapter.tryAnalyze(registry, "typesafe/jev-latest", input, translations),
    { matched: true, analysis: null, failure: "error" },
  );
});

test("Pi registered classifiers without classify() return no verdict", async () => {
  const adapter = new PiClassifierDecisionAdapter(new NativeDecisionProtocol(), silentLogger);
  const registry = { getModelOfType: () => ({ id: "jev-latest" }) };

  assert.deepEqual(
    await adapter.tryAnalyze(registry, "typesafe/jev-latest", input, translations),
    { matched: true, analysis: null, failure: "unavailable" },
  );
});

test("Pi classifier request rejection returns no verdict", async () => {
  const adapter = new PiClassifierDecisionAdapter(new NativeDecisionProtocol(), silentLogger);
  const registry = {
    getModelOfType: () => ({ id: "jev-latest" }),
    classify: async () => {
      throw new Error("provider request failed");
    },
  };

  assert.deepEqual(
    await adapter.tryAnalyze(registry, "typesafe/jev-latest", input, translations),
    { matched: true, analysis: null, failure: "error" },
  );
});

test("Pi classifier cancellation aborts the underlying request", async () => {
  const pendingClassification = Promise.withResolvers<unknown>();
  let requestSignal: AbortSignal | undefined;
  const registry = {
    getModelOfType: () => ({ id: "jev-latest" }),
    classify: async (_model: unknown, _context: unknown, options?: { signal?: AbortSignal }) => {
      requestSignal = options?.signal;
      return pendingClassification.promise;
    },
  };
  const invoker = new ModelInvoker(silentLogger, 0);
  const controller = new AbortController();
  const pending = invoker.analyze(input.subject, input.tool, input.contextSection, translations,
    "typesafe/jev-latest", controller.signal, { modelRegistry: registry } as unknown as ExtensionCtx);
  await Promise.resolve();
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(requestSignal?.aborted, true);
});
