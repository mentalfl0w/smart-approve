import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getI18n } from "./i18n.ts";
import { CURRENT_MODEL_SELECTOR, HostResolver, ModelInvoker } from "./host.ts";
import { Logger } from "./logger.ts";
import { RpcModelInvoker } from "./rpc-invoker.ts";
import type { ExtensionCtx, HostModelRegistry } from "./types.ts";
import type { OmpNativeJudgmentSupport } from "./omp-native-judge-adapter.ts";

const translations = getI18n("en");
const subject = "git push --force origin feature";
const behaviorLabels = ["Force-push to a remote branch"];
const contextSection = "The user asked to publish the feature branch.";

function contextWithRegistry(modelRegistry: HostModelRegistry): ExtensionCtx {
  return {
    hasUI: true,
    modelRegistry,
    ui: {
      confirm: async () => true,
      setStatus: () => undefined,
    },
  };
}

function makeForbiddenRpcHost(logger: Logger): HostResolver {
  const host = new HostResolver(logger);
  host.resolve = () => {
    throw new Error("A registered native decision model must not use chat RPC");
  };
  return host;
}

function currentChatModel() {
  return {
    ...getBundledModel("openrouter", "~typesafe/jev-latest"),
    id: "gpt-5.5",
    provider: "openai-codex",
    api: "openai-codex-responses",
    kind: "chat" as const,
  };
}

function contextWithModel(model: ExtensionCtx["model"]): ExtensionCtx {
  return {
    hasUI: true,
    model,
    ui: {
      confirm: async () => true,
      setStatus: () => undefined,
    },
  };
}

function readSpawnedModels(dir: string): string[] {
  return fs.readFileSync(path.join(dir, "models"), "utf8").trim().split("\n");
}

type CurrentScenario = "normal" | "reject" | "empty-first" | "wrong-state" | "wrong-route" |
  "wrong-reply" | "anonymous" | "stream" | "switch" | "wrong-stream";

/** A real JSONL child. Record every prompt separately from worker startup so
 * tests can prove a mismatched worker never receives the review evidence. */
function currentHost(dir: string, scenario: CurrentScenario = "normal", text = '{"risk":"low","recommend":"allow"}'): string {
  const fakeHost = path.join(dir, "fake-omp");
  fs.writeFileSync(fakeHost, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const scenario = ${JSON.stringify(scenario)};
const text = ${JSON.stringify(text)};
const file = name => path.join(__dirname, name);
const model = process.argv[process.argv.indexOf("--model") + 1];
const config = process.argv.indexOf("--config");
if (config >= 0) fs.copyFileSync(process.argv[config + 1], file("overlay"));
const first = !fs.existsSync(file("model"));
fs.writeFileSync(file("model"), model);
fs.appendFileSync(file("models"), model + "\\n");
const [base, upstream] = model.split("@");
const [provider, ...parts] = base.split("/");
const id = parts.join("/");
const route = provider === "vercel-ai-gateway" ? "vercelGatewayRouting" : "openRouterRouting";
const compat = upstream ? { [route]: { only: [scenario === "wrong-route" ? "elsewhere" : upstream] } } : {};
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const frame = JSON.parse(line);
  if (frame.type === "get_state") {
    const model = { provider, id: scenario === "wrong-state" ? "unexpected" : id, compat };
    send({ id: frame.id, type: "response", command: "get_state", success: true, data: { model } });
    return;
  }
  if (frame.type !== "prompt") return;
  fs.appendFileSync(file("prompts"), model + "\\n");
  if (scenario === "reject") {
    send({ type: "response", command: "prompt", success: false, error: "usage limit exhausted" });
    return;
  }
  const identity = scenario === "anonymous" ? {} : { provider, model: scenario === "wrong-reply" ? "other" : id };
  const message = { role: "assistant", ...identity, content: [{ type: "text", text }] };
  if (scenario === "switch") send({ type: "config_update", model: { provider, id: "other" } });
  if (scenario === "stream" || scenario === "wrong-stream") {
    if (scenario === "wrong-stream") message.provider = "other";
    send({ type: "message_update", message, assistantMessageEvent: { type: "text_delta", delta: text } });
    send({ type: "message_end", message });
    send({ type: "agent_end", isTerminal: true, messages: [] });
    return;
  }
  const messages = first && scenario === "empty-first" ? [] : [message];
  send({ type: "agent_end", isTerminal: true, messages });
});
send({ type: "ready", protocolVersion: 1 });
`, { mode: 0o700 });
  return fakeHost;
}

test("CURRENT_MODEL_SELECTOR pins the plugin-local @current literal", () => {
  assert.equal(CURRENT_MODEL_SELECTOR, "@current");
});

test("ModelInvoker routes Pi classifier models through ctx.modelRegistry.classify", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-pi-classifier-"));
  const logger = new Logger(dir);
  const classifierModel = { id: "jev-latest", provider: "typesafe", type: "classifier" };
  const registry: HostModelRegistry = {
    getModelOfType: () => classifierModel,
    classify: async () => ({
      stopReason: "stop",
      answers: {
        risk: { type: "choice", choice: "low", probabilities: {}, confidence: 1 },
        recommend: { type: "choice", choice: "allow", probabilities: {}, confidence: 1 },
      },
    }),
  };
  const invoker = new ModelInvoker(makeForbiddenRpcHost(logger), logger, 1_000, 0);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      "typesafe/jev-latest",
      undefined,
      contextWithRegistry(registry),
    );
    assert.deepEqual(result, { risk: "low", recommend: "allow" });
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ModelInvoker routes OMP judgment models through the OMP native factory", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-omp-judge-"));
  const logger = new Logger(dir);
  const model = getBundledModel("openrouter", "~typesafe/jev-latest");
  const registry: HostModelRegistry = {
    find: () => model,
    resolver: () => "registry-token",
    resolveModelHeaders: async () => ({ "x-model-route": "catalog" }),
  };
  const support: OmpNativeJudgmentSupport = {
    isJudgmentApi: (api) => api === model.api,
    createNativeJudge: () => ({
      judge: async () => ({
        answers: {
          risk: { type: "choice", choice: "high" },
          recommend: { type: "choice", choice: "allow" },
        },
      }),
    }),
  };
  const invoker = new ModelInvoker(makeForbiddenRpcHost(logger), logger, 1_000, 0, async () => support);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      `${model.provider}/${model.id}`,
      undefined,
      contextWithRegistry(registry),
    );
    assert.deepEqual(result, { risk: "high", recommend: "allow" });
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recognized native OMP failures return no verdict instead of falling back to chat", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-omp-auth-failure-"));
  const logger = new Logger(dir);
  const model = getBundledModel("openrouter", "~typesafe/jev-latest");
  const registry: HostModelRegistry = {
    find: () => model,
    resolver: () => {
      throw new Error("credential unavailable");
    },
    resolveModelHeaders: async () => undefined,
  };
  const support: OmpNativeJudgmentSupport = {
    isJudgmentApi: () => true,
  };
  const invoker = new ModelInvoker(makeForbiddenRpcHost(logger), logger, 1_000, 0, async () => support);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      `${model.provider}/${model.id}`,
      undefined,
      contextWithRegistry(registry),
    );
    assert.equal(result, null);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("registered OMP chat models keep the chat RPC path", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-omp-chat-"));
  const logger = new Logger(dir);
  let rpcResolved = false;
  const host = new HostResolver(logger);
  host.resolve = () => {
    rpcResolved = true;
    return null;
  };
  const chatModel = {
    ...getBundledModel("openrouter", "~typesafe/jev-latest"),
    id: "gpt-5.5",
    provider: "openai-codex",
    api: "openai-codex-responses",
    kind: "chat" as const,
  };
  const registry: HostModelRegistry = {
    find: () => chatModel,
    resolver: () => "registry-token",
    resolveModelHeaders: async () => undefined,
  };
  const invoker = new ModelInvoker(host, logger, 1_000, 0, async () => ({
    isJudgmentApi: () => false,
    createNativeJudge: () => {
      throw new Error("chat models must not use the native judge factory");
    },
  }));

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      "openai-codex/gpt-5.5",
      undefined,
      contextWithRegistry(registry),
    );
    assert.equal(result, null);
    assert.equal(rpcResolved, true);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current resolves the live OMP chat model to an exact chat RPC selector", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-chat-"));
  const logger = new Logger(dir);
  const fakeHost = currentHost(dir);
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const chatModel = {
    ...getBundledModel("openrouter", "~typesafe/jev-latest"),
    id: "gpt-5.5",
    provider: "openai-codex",
    api: "openai-codex-responses",
    kind: "chat" as const,
  };
  const registry: HostModelRegistry = {
    find: () => chatModel,
    resolver: () => "registry-token",
    resolveModelHeaders: async () => undefined,
  };
  const invoker = new ModelInvoker(host, logger, 1_000, 0, async () => ({
    isJudgmentApi: () => false,
  }));
  const ctx = contextWithRegistry(registry);
  ctx.model = chatModel;

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      ctx,
    );
    assert.deepEqual(result, { risk: "low", recommend: "allow" });
    assert.equal(fs.readFileSync(path.join(dir, "model"), "utf8"), "openai-codex/gpt-5.5");
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current routes a live judge model through native judgment without chat RPC", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-judge-"));
  const logger = new Logger(dir);
  const model = {
    ...getBundledModel("openrouter", "~typesafe/jev-latest"),
    kind: "judge" as const,
  };
  let findArgs: { provider: string; modelId: string } | undefined;
  const resolverModels: unknown[] = [];
  const headerModels: unknown[] = [];
  let factoryModel: unknown;
  let factoryApiKey: unknown;
  let factoryHeaders: unknown;
  const registry: HostModelRegistry = {
    find: (provider, modelId) => {
      findArgs = { provider, modelId };
      return model;
    },
    resolver: (candidate) => {
      resolverModels.push(candidate);
      return "registry-token";
    },
    resolveModelHeaders: async (candidate) => {
      headerModels.push(candidate);
      return { "x-model-route": "catalog" };
    },
  };
  const support: OmpNativeJudgmentSupport = {
    isJudgmentApi: (api) => api === model.api,
    createNativeJudge: (factoryModelArg, connection) => {
      factoryModel = factoryModelArg;
      factoryApiKey = connection.apiKey;
      factoryHeaders = connection.headers;
      return {
        judge: async () => ({
          answers: {
            risk: { type: "choice", choice: "high" },
            recommend: { type: "choice", choice: "deny" },
          },
        }),
      };
    },
  };
  const invoker = new ModelInvoker(makeForbiddenRpcHost(logger), logger, 1_000, 0, async () => support);
  const ctx = contextWithRegistry(registry);
  ctx.model = model;

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      ctx,
    );
    assert.deepEqual(result, { risk: "high", recommend: "deny" });
    assert.deepEqual(findArgs, { provider: model.provider, modelId: model.id });
    assert.deepEqual(resolverModels, [model]);
    assert.deepEqual(headerModels, [model]);
    assert.equal(factoryModel, model);
    assert.equal(factoryApiKey, "registry-token");
    assert.deepEqual(factoryHeaders, { "x-model-route": "catalog" });
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current fails closed when the host exposes no session model", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-missing-"));
  const logger = new Logger(dir);
  let rpcResolved = false;
  const host = new HostResolver(logger);
  host.resolve = () => {
    rpcResolved = true;
    return null;
  };
  let nativeAttempts = 0;
  const registry: HostModelRegistry = {
    getModelOfType: () => {
      nativeAttempts += 1;
      return undefined;
    },
    find: () => {
      nativeAttempts += 1;
      return undefined;
    },
  };
  const invoker = new ModelInvoker(host, logger, 1_000, 0);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      contextWithRegistry(registry),
    );
    assert.equal(result, null);
    assert.equal(nativeAttempts, 0);
    assert.equal(rpcResolved, false);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current chat model reaches chat RPC without a model registry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-no-registry-"));
  const logger = new Logger(dir);
  const chatModel = currentChatModel();
  const fakeHost = currentHost(dir);
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const invoker = new ModelInvoker(host, logger, 1_000, 0);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      contextWithModel(chatModel),
    );
    assert.deepEqual(result, { risk: "low", recommend: "allow" });
    assert.equal(
      fs.readFileSync(path.join(dir, "model"), "utf8"),
      `${chatModel.provider}/${chatModel.id}`,
    );
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current chat model keeps the exact selector when registry.find misses", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-find-miss-"));
  const logger = new Logger(dir);
  const chatModel = currentChatModel();
  const fakeHost = currentHost(dir);
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const registry: HostModelRegistry = { find: () => undefined };
  const invoker = new ModelInvoker(host, logger, 1_000, 0);
  const ctx = contextWithRegistry(registry);
  ctx.model = chatModel;

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      ctx,
    );
    assert.deepEqual(result, { risk: "low", recommend: "allow" });
    assert.equal(
      fs.readFileSync(path.join(dir, "model"), "utf8"),
      `${chatModel.provider}/${chatModel.id}`,
    );
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current classifier model receives exact classifier lookup arguments", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-classifier-"));
  const logger = new Logger(dir);
  const classifierModel = { id: "jev-latest", provider: "typesafe", type: "classifier" };
  let lookupArgs: { type: string; provider: string; modelId: string } | undefined;
  let classifiedModel: unknown;
  const registry: HostModelRegistry = {
    getModelOfType: (type, provider, modelId) => {
      lookupArgs = { type, provider, modelId };
      return classifierModel;
    },
    classify: async (model) => {
      classifiedModel = model;
      return {
        stopReason: "stop",
        answers: {
          risk: { type: "choice", choice: "low", probabilities: {}, confidence: 1 },
          recommend: { type: "choice", choice: "allow", probabilities: {}, confidence: 1 },
        },
      };
    },
  };
  const currentModel = getBundledModel("typesafe", "jev-latest");
  const invoker = new ModelInvoker(makeForbiddenRpcHost(logger), logger, 1_000, 0);
  const ctx = contextWithRegistry(registry);
  ctx.model = currentModel;

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      ctx,
    );
    assert.deepEqual(result, { risk: "low", recommend: "allow" });
    assert.deepEqual(lookupArgs, { type: "classifier", provider: "typesafe", modelId: "jev-latest" });
    assert.equal(classifiedModel, classifierModel);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current resolved spec failure does not fall back to aliases", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-strict-"));
  const logger = new Logger(dir);
  const chatModel = currentChatModel();
  const currentSpec = `${chatModel.provider}/${chatModel.id}`;
  const fakeHost = currentHost(dir, "reject");
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const invoker = new ModelInvoker(host, logger, 1_000, 0);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      contextWithModel(chatModel),
    );
    assert.equal(result, null);
    assert.deepEqual(readSpawnedModels(dir), [currentSpec, currentSpec]);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current empty text retries the same current spec on a fresh child", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-retry-"));
  const logger = new Logger(dir);
  const chatModel = currentChatModel();
  const currentSpec = `${chatModel.provider}/${chatModel.id}`;
  const fakeHost = currentHost(dir, "empty-first");
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const invoker = new ModelInvoker(host, logger, 1_000, 0);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      contextWithModel(chatModel),
    );
    assert.deepEqual(result, { risk: "low", recommend: "allow" });
    assert.deepEqual(readSpawnedModels(dir), [currentSpec, currentSpec]);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current non-JSON text returns no verdict without alias fallback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-non-json-"));
  const logger = new Logger(dir);
  const chatModel = currentChatModel();
  const currentSpec = `${chatModel.provider}/${chatModel.id}`;
  const fakeHost = currentHost(dir, "normal", "not json");
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const invoker = new ModelInvoker(host, logger, 1_000, 0);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      contextWithModel(chatModel),
    );
    assert.equal(result, null);
    assert.deepEqual(readSpawnedModels(dir), [currentSpec]);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current whitespace-only text returns no verdict without alias fallback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-current-whitespace-"));
  const logger = new Logger(dir);
  const chatModel = currentChatModel();
  const currentSpec = `${chatModel.provider}/${chatModel.id}`;
  const fakeHost = currentHost(dir, "normal", "   ");
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const invoker = new ModelInvoker(host, logger, 1_000, 0);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      CURRENT_MODEL_SELECTOR,
      undefined,
      contextWithModel(chatModel),
    );
    assert.equal(result, null);
    assert.deepEqual(readSpawnedModels(dir), [currentSpec, currentSpec]);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unregistered model specs retain the existing chat RPC fallback path", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-rpc-fallback-"));
  const logger = new Logger(dir);
  let rpcResolved = false;
  const host = new HostResolver(logger);
  host.resolve = () => {
    rpcResolved = true;
    return null;
  };
  const registry: HostModelRegistry = {
    getModelOfType: () => undefined,
    find: () => undefined,
  };
  const invoker = new ModelInvoker(host, logger, 1_000, 0);

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      "openrouter/regular-chat-model",
      undefined,
      contextWithRegistry(registry),
    );
    assert.equal(result, null);
    assert.equal(rpcResolved, true);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OMP RPC falls back instead of waiting for an exhausted default model's quota reset", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-quota-wait-"));
  const logger = new Logger(dir);
  const fakeHost = path.join(dir, "fake-omp");
  fs.writeFileSync(
    fakeHost,
    `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const args = process.argv.slice(2);
const configIndex = args.indexOf("--config");
const overlay = configIndex < 0 ? "" : fs.readFileSync(args[configIndex + 1], "utf8");
const waitForUsageReset = !/waitForUsageReset:\\s*false/.test(overlay);
const modelIndex = args.indexOf("--model");
const model = modelIndex < 0 ? "" : args[modelIndex + 1];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
rl.on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "prompt") {
    if (waitForUsageReset) {
      send({ type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    } else if (model === "@default") {
      send({ type: "response", command: "prompt", success: false, error: "usage limit exhausted" });
    } else {
      send({ type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
      send({
        type: "agent_end",
        isTerminal: true,
        messages: [{ role: "assistant", content: [{ type: "text", text: "{\\"risk\\":\\"low\\",\\"recommend\\":\\"allow\\"}" }] }],
      });
    }
  } else if (frame.type === "abort") {
    send({ type: "agent_end", isTerminal: true, messages: [] });
  }
});
send({ type: "ready", protocolVersion: 1 });
`,
    { mode: 0o700 },
  );
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const invoker = new ModelInvoker(host, logger, 150, 0);
  const registry: HostModelRegistry = { find: () => undefined };

  try {
    const result = await invoker.analyze(
      subject,
      "Shell command",
      behaviorLabels,
      contextSection,
      translations,
      "@default",
      undefined,
      contextWithRegistry(registry),
    );
    assert.deepEqual(result, { risk: "low", recommend: "allow" });
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function queuedRpcFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-queued-rpc-"));
  const logger = new Logger(dir);
  const held = Promise.withResolvers<void>();
  logger.log = (message) => {
    if (message === "rpc: extension_error: fixture is holding the prompt") held.resolve();
  };
  const fakeHost = path.join(dir, "fake-omp");
  fs.writeFileSync(
    fakeHost,
    `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const model = process.argv[process.argv.indexOf("--model") + 1];
const marker = require("node:path").join(__dirname, "worker-started");
const firstWorker = !fs.existsSync(marker);
if (firstWorker) fs.writeFileSync(marker, "");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type !== "prompt") return;
  if (frame.message === "hold") {
    send({ type: "extension_error", error: "fixture is holding the prompt" });
    return;
  }
  const lowRisk = frame.message === "first" ? model === "@tiny" : !firstWorker;
  const verdict = lowRisk
    ? { risk: "low", recommend: "allow" }
    : { risk: "high", recommend: "deny" };
  const messages = frame.message === "first" && firstWorker
    ? []
    : [{ role: "assistant", content: [{ type: "text", text: JSON.stringify(verdict) }] }];
  send({ type: "agent_end", isTerminal: true, messages });
});
send({ type: "ready", protocolVersion: 1 });
`,
    { mode: 0o700 },
  );
  return { dir, logger, fakeHost, holdingPrompt: held.promise };
}

test("retrying an empty RPC verdict does not interrupt a queued analysis", { timeout: 2_000 }, async () => {
  const { dir, logger, fakeHost } = queuedRpcFixture();
  const host = new HostResolver(logger);
  host.resolve = () => fakeHost;
  const invoker = new ModelInvoker(host, logger, 0, 0);

  try {
    const results = await Promise.all([
      invoker.invoke("first", "@tiny"),
      invoker.invoke("second", "@tiny"),
    ]);
    assert.deepEqual(results, [
      { risk: "low", recommend: "allow" },
      { risk: "high", recommend: "deny" },
    ]);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const [interruption, timeoutMs] of [["cancelling", 0], ["timing out", 350]] as const) {
  test(`${interruption} an RPC prompt retires an unresponsive worker before the next verdict`, { timeout: 2_000 }, async () => {
    const { dir, logger, fakeHost, holdingPrompt } = queuedRpcFixture();
    const rpc = new RpcModelInvoker(fakeHost, logger, 0);
    const controller = timeoutMs === 0 ? new AbortController() : undefined;

    try {
      const active = rpc.prompt("@tiny", "hold", { timeoutMs, signal: controller?.signal });
      const queued = rpc.prompt("@tiny", "second", { timeoutMs: 0 });
      await holdingPrompt;
      if (controller) {
        controller.abort();
      }
      assert.deepEqual(await Promise.all([active, queued]), [
        null,
        '{"risk":"low","recommend":"allow"}',
      ]);
    } finally {
      rpc.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("disposing the RPC invoker settles active and queued prompts without a verdict", { timeout: 2_000 }, async () => {
  const { dir, logger, fakeHost, holdingPrompt } = queuedRpcFixture();
  const rpc = new RpcModelInvoker(fakeHost, logger, 0);

  try {
    const active = rpc.prompt("@tiny", "hold", { timeoutMs: 0 });
    await holdingPrompt;
    const queued = rpc.prompt("@tiny", "second", { timeoutMs: 0 });
    rpc.dispose();
    assert.deepEqual(await Promise.all([active, queued]), [null, null]);
  } finally {
    rpc.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const scenario of ["wrong-state", "wrong-route", "wrong-reply", "anonymous", "switch", "stream", "wrong-stream"] as const) {
  test(`@current checks RPC model identity: ${scenario}`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-identity-"));
    const logger = new Logger(dir);
    const host = new HostResolver(logger);
    const bin = currentHost(dir, scenario);
    host.resolve = () => bin;
    const invoker = new ModelInvoker(host, logger, 1_000, 0);
    const ctx = contextWithRegistry({ find: () => undefined });
    ctx.model = Object.assign(currentChatModel(), {
      provider: "openrouter", id: "org/chat",
      compat: { openRouterRouting: { only: ["vendor"] } },
    });
    try {
      const result = await invoker.analyze(subject, "Shell", behaviorLabels, contextSection,
        translations, CURRENT_MODEL_SELECTOR, undefined, ctx);
      assert.deepEqual(result, scenario === "stream" ? { risk: "low", recommend: "allow" } : null);
      assert.equal(readSpawnedModels(dir).length, 1);
      assert.equal(fs.existsSync(path.join(dir, "prompts")), !["wrong-state", "wrong-route"].includes(scenario));
      const overlay = fs.readFileSync(path.join(dir, "overlay"), "utf8");
      for (const option of ["enabled", "modelFallback", "usageAwareFallback", "waitForUsageReset"]) {
        assert.ok(overlay.includes(`  ${option}: false`));
      }
    } finally {
      invoker.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("@current reuses only the same model and upstream, keeping ordinary selectors independent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-route-"));
  const logger = new Logger(dir);
  const host = new HostResolver(logger);
  const bin = currentHost(dir);
  host.resolve = () => bin;
  const invoker = new ModelInvoker(host, logger, 1_000, 0);
  const ctx = contextWithRegistry({ find: () => undefined });
  const analyze = (model: string) =>
    invoker.analyze(subject, "Shell", behaviorLabels, contextSection, translations, model, undefined, ctx);
  try {
    for (const [provider, route, upstream] of [
      ["openrouter", "openRouterRouting", "A"],
      ["openrouter", "openRouterRouting", "A"],
      ["openrouter", "openRouterRouting", "B"],
      ["vercel-ai-gateway", "vercelGatewayRouting", "C"],
    ]) {
      ctx.model = Object.assign(currentChatModel(), {
        provider, id: "org/chat", compat: { [route]: { only: [upstream] } },
      });
      assert.equal((await analyze("@current"))?.recommend, "allow");
    }
    assert.equal((await analyze("vercel-ai-gateway/org/chat@C"))?.recommend, "allow");
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "overlay"), "utf8"), /modelFallback/);
    assert.deepEqual(readSpawnedModels(dir), [
      "openrouter/org/chat@A", "openrouter/org/chat@B",
      "vercel-ai-gateway/org/chat@C", "vercel-ai-gateway/org/chat@C",
    ]);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("@current declines ambiguous upstream lists and mismatched native classifiers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-live-"));
  const logger = new Logger(dir);
  let calls = 0;
  const invoker = new ModelInvoker(makeForbiddenRpcHost(logger), logger, 1_000, 0);
  const ctx = contextWithRegistry({
    getModelOfType: () => ({ provider: "another-provider", id: "jev-latest" }),
    classify: async () => { calls++; return {}; },
  });
  const analyze = () => invoker.analyze(subject, "Shell", behaviorLabels, contextSection,
    translations, CURRENT_MODEL_SELECTOR, undefined, ctx);
  try {
    ctx.model = getBundledModel("typesafe", "jev-latest");
    assert.equal(await analyze(), null);
    assert.equal(calls, 0);
    ctx.modelRegistry = undefined;
    ctx.model = Object.assign(currentChatModel(), {
      provider: "openrouter", compatConfig: { openRouterRouting: { only: ["A", "B"] } },
    });
    assert.equal(await analyze(), null);
  } finally {
    invoker.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startup, disposal and queue waits respect cancellation before ready", { timeout: 4000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-no-ready-"));
  const fake = path.join(dir, "silent");
  fs.writeFileSync(fake, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
  const rpc = new RpcModelInvoker(fake, new Logger(dir), 0);
  try {
    const abort = new AbortController();
    const hold = rpc.prompt("fixture", "first", { timeoutMs: 0, signal: abort.signal });
    assert.equal(await rpc.prompt("fixture", "queued", { timeoutMs: 100 }), null);
    assert.equal(rpc.isAlive, true);
    abort.abort();
    assert.equal(await hold, null);
    assert.equal(rpc.isAlive, false);
    assert.equal(await rpc.prompt("fixture", "timeout", { timeoutMs: 100 }), null);
    assert.equal(rpc.isAlive, false);
    const active = rpc.prompt("fixture", "dispose", { timeoutMs: 0 });
    await new Promise(resolve => setTimeout(resolve, 25));
    rpc.dispose();
    assert.equal(await active, null);
  } finally {
    rpc.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
