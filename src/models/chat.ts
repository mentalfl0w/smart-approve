import { consentAuthorizations, isChoice, isRecord, NativeDecisionProtocol, reviewRisks } from "./native-decision-protocol";
import { fitsModelContext } from "./capacity";
import type { Api, ApiKey, Model } from "@oh-my-pi/pi-ai";
import type { ExtensionCtx, RiskAnalysis, SemanticReview } from "../types";
import { cleanRule } from "../approval/rule-types";
import { validActivity } from "../approval/rule-history";
import { sessionIdOf } from "../runtime/session";

type ChatModel = Model<Api>;
type Transcript = { messages: { role: "user"; content: string; timestamp: number }[] };
type OmpComplete = (
  model: ChatModel, transcript: Transcript,
  options: {
    signal: AbortSignal; maxTokens: number; disableReasoning: boolean;
    apiKey: ApiKey; headers?: Record<string, string>;
    onPayload?: (payload: unknown) => unknown;
    preferWebsockets?: boolean;
    toolChoice?: "none";
    codexSseMaxAttempts?: number;
  },
) => Promise<unknown>;

export type OmpChatLoader = () => Promise<OmpComplete>;
// Pi can supply completion without installing the optional OMP SDK.
const loadOmp: OmpChatLoader = async () => (await import("@oh-my-pi/pi-ai")).completeSimple;

export const codexConsentFormat = {
  type: "json_schema", name: "smart_approve_consent", strict: true,
  schema: {
    type: "object", additionalProperties: false,
    required: ["risk", "authorization", "summary", "detail"],
    properties: {
      risk: { type: "string", enum: reviewRisks },
      authorization: { type: "string", enum: consentAuthorizations },
      summary: { type: "string" },
      detail: { type: "string" },
    },
  },
} as const;

export function withCodexConsentFormat(payload: unknown): unknown {
  if (!isRecord(payload)) throw new Error("Invalid Codex review payload");
  return { ...payload, text: { ...(isRecord(payload.text) ? payload.text : {}), format: codexConsentFormat } };
}

function hasConsentShape(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === codexConsentFormat.schema.required.length &&
    isChoice(value.risk, reviewRisks) && isChoice(value.authorization, consentAuthorizations) &&
    typeof value.summary === "string" && typeof value.detail === "string";
}

/** Only explicit OMP role names opt into host role resolution. Never fuzzy-match an ID. */
export function resolveChat(ctx: ExtensionCtx, spec: string): ChatModel | undefined {
  if (spec.startsWith("@")) return ctx.models?.resolve?.(spec);
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return;
  const model = ctx.modelRegistry?.find?.(spec.slice(0, slash), spec.slice(slash + 1));
  if (model && `${model.provider}/${model.id}` === spec) return model;
}

/** Conservative allowance; provider framing and tokenization are not exposed by the host. */
export function chatFitsFullContext(model: ChatModel | undefined, prompt: string): boolean {
  return fitsModelContext(model, prompt, 512);
}

/** Require a complete, attributable assistant turn and a single JSON object. */
export function readChatReply(
  reply: unknown, model: ChatModel, semantic?: SemanticReview, protocol = new NativeDecisionProtocol(), requireConsentShape = false,
): RiskAnalysis | null {
  if (!isRecord(reply) || reply.role !== "assistant" || reply.stopReason !== "stop" ||
      reply.provider !== model.provider || reply.model !== model.id || !Array.isArray(reply.content)) return null;
  let text = "";
  for (const part of reply.content) {
    if (!isRecord(part) || part.type === "toolCall") return null;
    if (part.type === "text" && typeof part.text === "string") text += part.text;
  }
  const json = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  try {
    const value: unknown = JSON.parse(json);
    if (!isRecord(value)) return null;
    const analysis = protocol.parseVerdict(value.risk, value.authorization, value.recommend);
    if (!analysis) return null;
    if (requireConsentShape && !hasConsentShape(value)) {
      // An invalid reply may restrict, but cannot grant automatic approval.
      if (analysis.authorization === "in_scope" || analysis.authorization === "unclear") delete analysis.authorization;
      if (!analysis.risk && !analysis.authorization && !analysis.legacyVeto) return null;
    }
    for (const field of ["summary", "detail"] as const) {
      if (typeof value[field] === "string") analysis[field] = value[field];
    }
    if (semantic) {
      const words = value.suggestedWords;
      if (semantic.suggestWords && Array.isArray(words) && words.length > 0 && words.length <= 6 &&
          words.every(w => typeof w === "string" && /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(w))) {
        analysis.suggestedWords = [...new Set<string>(words)];
      }
      if (validActivity(value.activity)) analysis.activity = value.activity;
      const proposal = cleanRule(value.proposedRule);
      if (proposal) analysis.proposedRule = proposal;
    }
    return analysis;
  } catch {
    return null;
  }
}

export async function completeChat(
  ctx: ExtensionCtx, spec: string, live: ChatModel | undefined, prompt: string,
  signal: AbortSignal, load: OmpChatLoader = loadOmp, semantic?: SemanticReview,
  failure?: { reason: "unavailable" | "invalid" },
  protocol = new NativeDecisionProtocol(),
): Promise<RiskAnalysis | null> {
  const registry = ctx.modelRegistry;
  const model = live ?? resolveChat(ctx, spec);
  if (!registry || !model || signal.aborted || String(model.api) === "pi-virtual" ||
      ("kind" in model && model.kind !== undefined && model.kind !== "chat")) return null;
  // The host completion surface does not expose provider payload control.
  // Use the authenticated SDK path only for the proven official Codex API.
  const structured = protocol.explicitConstraints && model.provider === "openai-codex" &&
    model.api === "openai-codex-responses" && URL.canParse(model.baseUrl) &&
    new URL(model.baseUrl).origin === "https://chatgpt.com";
  const expected = { ...model };
  const transcript: Transcript = { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] };
  const options = { signal, maxTokens: 512 };
  let pending: Promise<unknown>;
  if (registry.complete && !structured) {
    pending = registry.complete(model, transcript, options);
  } else {
    if (!registry.resolver || !registry.resolveModelHeaders) return null;
    const complete = await load();
    if (signal.aborted) return null;
    if (signal.aborted) return null;
    const headers = await registry.resolveModelHeaders(model, signal);
    if (signal.aborted) return null;
    pending = complete(model, transcript, {
      ...options, disableReasoning: true, headers,
      apiKey: registry.resolver(model, sessionIdOf(ctx)),
      ...(structured ? { onPayload: withCodexConsentFormat, preferWebsockets: false, toolChoice: "none", codexSseMaxAttempts: 1 } : {}),
    });
  }
  const reply = await pending;
  const analysis = signal.aborted ? null : readChatReply(reply, expected, semantic, protocol, structured);
  if (!analysis && !signal.aborted && failure) failure.reason = "invalid";
  return analysis;
}
