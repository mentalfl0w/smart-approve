import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getI18n } from "./i18n.ts";
import { HostResolver, ModelInvoker } from "./host.ts";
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

for (const [interruption, timeoutMs] of [["cancelling", 0], ["timing out", 50]] as const) {
  test(`${interruption} an RPC prompt retires an unresponsive worker before the next verdict`, { timeout: 2_000 }, async () => {
    const { dir, logger, fakeHost, holdingPrompt } = queuedRpcFixture();
    const rpc = new RpcModelInvoker(fakeHost, logger, 0);
    const controller = timeoutMs === 0 ? new AbortController() : undefined;

    try {
      const active = rpc.prompt("@tiny", "hold", { timeoutMs, signal: controller?.signal });
      const queued = rpc.prompt("@tiny", "second", { timeoutMs: 0 });
      if (controller) {
        await holdingPrompt;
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
