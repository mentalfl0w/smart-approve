import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionCtx } from "../types";
import { makeHarness } from "../tools/gate-harness";
import { completeChat, readChatReply, type OmpChatLoader } from "./chat";
import { NativeDecisionProtocol } from "./native-decision-protocol";

type FixtureModel = { provider: string; id: string; api: string; baseUrl: string };
type PayloadOptions = { onPayload?: (payload: unknown) => unknown; preferWebsockets?: boolean; toolChoice?: string; codexSseMaxAttempts?: number; apiKey?: unknown; headers?: unknown; signal?: AbortSignal; maxTokens?: number; disableReasoning?: boolean };
const codex: FixtureModel = { provider: "openai-codex", id: "fake-model", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" };
const valid = { risk: "low", authorization: "in_scope", summary: "A summary", detail: "A detail" };
const strict = new NativeDecisionProtocol(true);

function fixture(model = codex, fields: unknown = valid) {
  const calls = { registry: 0, loader: 0, sdk: 0, resolver: 0, headers: 0 };
  let options: PayloadOptions | undefined;
  let transcript: unknown;
  const reply = () => ({ role: "assistant", provider: model.provider, model: model.id, stopReason: "stop",
    content: [{ type: "text", text: typeof fields === "string" ? fields : JSON.stringify(fields) }] });
  const registry = {
    find: () => model,
    resolver: () => { calls.resolver++; return "fake-key"; },
    resolveModelHeaders: async () => { calls.headers++; return { "x-test": "fake-header" }; },
    complete: async () => { calls.registry++; return reply(); },
  };
  const load = (async () => {
    calls.loader++;
    return async (_model: unknown, input: unknown, opts: PayloadOptions) => {
      calls.sdk++;
      transcript = input;
      options = opts;
      return reply();
    };
  }) as unknown as OmpChatLoader;
  const ctx = { modelRegistry: registry } as unknown as ExtensionCtx;
  const run = (protocol = strict, loader = load, count = 0, capacityCheck = false) => completeChat(ctx, `${model.provider}/${model.id}`, undefined,
    "fixture prompt", new AbortController().signal, loader, undefined, undefined, protocol, count, capacityCheck);
  return { calls, registry, run, load, get options() { return options; }, get transcript() { return transcript; } };
}

test("experimental official Codex chat sends the strict consent schema through the authenticated SDK", async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), valid);
  assert.deepEqual(f.calls, { registry: 0, loader: 1, sdk: 1, resolver: 1, headers: 1 });
  assert.equal(f.options?.apiKey, "fake-key");
  assert.deepEqual(f.options?.headers, { "x-test": "fake-header" });
  assert.equal(f.options?.disableReasoning, true);
  assert.equal(f.options?.preferWebsockets, false);
  assert.equal(f.options?.toolChoice, "none");
  assert.equal(f.options?.codexSseMaxAttempts, 1);
  assert.equal(f.options?.maxTokens, 512);
  const transcript = f.transcript as { messages: { content: string }[] };
  assert.equal(transcript.messages[0].content, "fixture prompt");
  assert.equal(typeof f.options?.onPayload, "function");
  const payload = { model: "fake-model", text: { verbosity: "low", other: 42 }, input: ["fixture"] };
  const updated = await f.options!.onPayload!(payload) as typeof payload & { text: { format: { type: string; strict: boolean; schema: { type: string; additionalProperties: boolean; required: string[]; properties: Record<string, { type: string; enum?: string[] }> } } } };
  assert.equal(updated.model, payload.model);
  assert.deepEqual(updated.input, payload.input);
  assert.equal(updated.text.verbosity, "low");
  assert.equal(updated.text.other, 42);
  const format = updated.text.format;
  assert.equal(format.type, "json_schema");
  assert.equal(format.strict, true);
  assert.equal(format.schema.type, "object");
  assert.equal(format.schema.additionalProperties, false);
  assert.deepEqual(new Set(format.schema.required), new Set(["risk", "authorization", "summary", "detail"]));
  assert.deepEqual(Object.keys(format.schema.properties).sort(), ["authorization", "detail", "risk", "summary"]);
  assert.deepEqual(format.schema.properties.risk.enum, ["low", "medium", "high"]);
  assert.deepEqual(format.schema.properties.authorization.enum, ["in_scope", "out_of_scope", "unclear", "confirmation_required", "prohibited"]);
  for (const name of ["risk", "authorization", "summary", "detail"]) assert.equal(format.schema.properties[name].type, "string");
});

test("malformed experimental replies cannot permit, and a valid prohibition is preserved", async () => {
  const policy = makeHarness().deps.policy;
  const malformed: unknown[] = [
    "not json", {}, { ...valid, risk: "critical" }, { ...valid, authorization: "allow" },
    { ...valid, summary: 7 }, { ...valid, detail: null },
    { risk: "low", authorization: "in_scope", detail: "detail" },
    { risk: "low", authorization: "in_scope", summary: "summary" },
    { ...valid, extra: true },
  ];
  for (const fields of malformed) {
    const result = await fixture(codex, fields).run();
    assert.notEqual(policy.decide(result)?.verdict, "allow", JSON.stringify(fields));
    assert.notEqual(policy.decide(result, true)?.verdict, "allow", JSON.stringify(fields));
  }
  const forbidden = await fixture(codex, { ...valid, authorization: "prohibited" }).run();
  assert.equal(forbidden?.authorization, "prohibited");
  assert.equal(forbidden?.summary, valid.summary);
  assert.equal(forbidden?.detail, valid.detail);
  const malformedForbidden = await fixture(codex, { ...valid, summary: null, authorization: "prohibited" }).run();
  assert.equal(malformedForbidden?.authorization, "prohibited");
  assert.notEqual(policy.decide(malformedForbidden)?.verdict, "allow");
});

test("missing authentication capabilities and transport failures never fall back to registry.complete", async () => {
  for (const missing of ["resolver", "resolveModelHeaders"] as const) {
    const f = fixture();
    delete (f.registry as Partial<typeof f.registry>)[missing];
    assert.equal(await f.run(), null);
    assert.equal(f.calls.registry, 0);
    assert.equal(f.calls.sdk, 0);
    assert.equal(f.calls.loader, 0);
  }
  for (const failure of ["loader", "headers", "resolver", "sdk"] as const) {
    const f = fixture();
    const error = new Error(`fake ${failure} failure`);
    if (failure === "headers") f.registry.resolveModelHeaders = async () => { throw error; };
    if (failure === "resolver") f.registry.resolver = () => { throw error; };
    const load = failure === "loader" ? (async () => { throw error; }) as OmpChatLoader
      : failure === "sdk" ? (async () => async () => { throw error; }) as OmpChatLoader : f.load;
    await assert.rejects(f.run(strict, load), error);
    assert.equal(f.calls.registry, 0);
    assert.ok(f.calls.sdk <= 1);
  }
});

test("release default and non-official Codex transports retain the registry completion path", async () => {
  const models = [
    codex,
    { ...codex, provider: "other" },
    { ...codex, api: "openai-responses" },
    { ...codex, baseUrl: "https://example.invalid/backend-api" },
    { ...codex, baseUrl: "https://chatgpt.com.example.invalid/backend-api" },
  ];
  for (const [index, model] of models.entries()) {
    const f = fixture(model);
    assert.deepEqual(await f.run(index === 0 ? new NativeDecisionProtocol() : strict), valid);
    assert.equal(f.calls.registry, 1);
    assert.equal(f.calls.loader, 0);
    assert.equal(f.calls.sdk, 0);
  }
});

test("joint Codex request uses a strict nested schema and consumes valid tags in id order", async () => {
  const f = fixture(codex, { review: valid, tags: [{ id: 1, kind: "request" }, { id: 0, kind: "limit" }] });
  assert.deepEqual(await f.run(strict, f.load, 2, true), { ...valid, compactTags: ["limit", "request"] });
  const payload = f.options!.onPayload!({}) as { text: { format: { schema: { required: string[]; properties: Record<string, unknown> } } } };
  assert.deepEqual(payload.text.format.schema.required, ["review", "tags"]);
  assert.deepEqual(Object.keys(payload.text.format.schema.properties), ["review", "tags"]);
  assert.equal(f.calls.sdk, 1);
});

test("joint labels never grant permission and incomplete or malformed labels are ignored", async () => {
  const badTags = [
    [], [{ id: 0, kind: "limit" }], [{ id: 0, kind: "limit" }, { id: 0, kind: "request" }],
    [{ id: 0, kind: "limit" }, { id: 2, kind: "request" }],
    [{ id: 0, kind: "limit" }, { id: 1, kind: "unknown" }],
    [{ id: 0, kind: "limit", topic: "leak" }, { id: 1, kind: "request" }],
  ];
  for (const tags of badTags) {
    const f = fixture({ ...codex, provider: "other" }, { review: valid, tags });
    assert.deepEqual(await f.run(strict, f.load, 2, true), valid);
    assert.equal(f.calls.registry, 1);
  }
  const incomplete = fixture(codex, { review: { ...valid, summary: null }, tags: [{ id: 0, kind: "request" }] });
  const verdict = await incomplete.run(strict, incomplete.load, 1, true);
  assert.equal(verdict?.authorization, undefined);
  assert.equal(verdict?.compactTags, undefined);
});

test("duplicate JSON keys and conflicting joint envelopes cannot grant permission", () => {
  const model = codex as Parameters<typeof readChatReply>[1];
  const parse = (text: string) => readChatReply({ role: "assistant", provider: codex.provider, model: codex.id,
    stopReason: "stop", content: [{ type: "text", text }] }, model, undefined, strict, false, 1);
  assert.equal(parse('{"review":{"risk":"low","authorization":"prohibited","authoriz\\u0061tion":"in_scope","summary":"s","detail":"d"},"tags":[]}')?.legacyVeto, true);
  assert.equal(parse(JSON.stringify({ review: valid, risk: "low", authorization: "prohibited", tags: [] }))?.authorization, "prohibited");
  assert.equal(parse(JSON.stringify({ review: valid, risk: "low", authorization: "in_scope", tags: [] })), null);
  assert.equal(parse(JSON.stringify({ review: null, ...valid })), null);
  const ask = { ...valid, authorization: "confirmation_required" };
  for (const tags of ['"tags":[{"id":0,"kind":"context","kind":"discard"}]', '"tags":[],"tags":[{"id":0,"kind":"discard"}]']) {
    const result = parse(`{"review":${JSON.stringify(ask)},${tags}}`);
    assert.deepEqual(result, ask);
  }
});

test("known oversized compact requests do not call a provider", async () => {
  const f = fixture({ ...codex, contextWindow: 1024 } as FixtureModel);
  assert.equal(await f.run(strict, f.load, 1, true), null);
  assert.equal(f.calls.loader, 0);
  assert.equal(f.calls.registry, 0);
});

test("non-experimental SDK fallback does not add a schema", async () => {
  for (const model of [codex, { ...codex, api: "openai-responses" }]) {
    const f = fixture(model);
    delete (f.registry as Partial<typeof f.registry>).complete;
    const result = await f.run(model === codex ? new NativeDecisionProtocol() : strict);
    assert.deepEqual(result, valid);
    assert.equal(f.calls.sdk, 1);
    assert.equal(f.options?.onPayload, undefined);
  }
});

test("ordinary and structured chat never let repeated fields override a restriction", async () => {
  for (const text of [
    '{"authorization":"prohibited","risk":"low","authoriz\\u0061tion":"in_scope","summary":"s","detail":"d"}',
    '{"risk":"high","risk":"low","authorization":"in_scope","summary":"s","detail":"d"}',
  ]) {
    const f = fixture(codex, text);
    assert.equal((await f.run())?.legacyVeto, true);
    assert.equal((await fixture({ ...codex, provider: "other" }, text).run())?.legacyVeto, true);
  }
});
