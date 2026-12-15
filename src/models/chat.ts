import type { Api, ApiKey, Model } from "@oh-my-pi/pi-ai";
import type { ExtensionCtx, RiskAnalysis } from "../types";
import { sessionIdOf } from "../runtime/session";

type ChatModel = Model<Api>;
type Transcript = { messages: { role: "user"; content: string; timestamp: number }[] };
type OmpComplete = (
  model: ChatModel, transcript: Transcript,
  options: {
    signal: AbortSignal; maxTokens: number; disableReasoning: boolean;
    apiKey: ApiKey; headers?: Record<string, string>;
  },
) => Promise<unknown>;

export type OmpChatLoader = () => Promise<OmpComplete>;
const loadOmp: OmpChatLoader = async () => (await import("@oh-my-pi/pi-ai")).completeSimple;

/** Only explicit OMP role names opt into host role resolution. Never fuzzy-match an ID. */
function resolveChat(ctx: ExtensionCtx, spec: string): ChatModel | undefined {
  if (spec.startsWith("@")) return ctx.models?.resolve?.(spec);
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return;
  const model = ctx.modelRegistry?.find?.(spec.slice(0, slash), spec.slice(slash + 1));
  if (model && `${model.provider}/${model.id}` === spec) return model;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Require a complete, attributable assistant turn and a single JSON object. */
export function readChatReply(reply: unknown, model: ChatModel): RiskAnalysis | null {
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
    const analysis: RiskAnalysis = {};
    for (const field of ["risk", "recommend", "summary", "detail"] as const) {
      if (typeof value[field] === "string") analysis[field] = value[field];
    }
    return analysis.risk || analysis.recommend ? analysis : null;
  } catch {
    return null;
  }
}

export async function completeChat(
  ctx: ExtensionCtx, spec: string, live: ChatModel | undefined, prompt: string,
  signal: AbortSignal, load: OmpChatLoader = loadOmp,
): Promise<RiskAnalysis | null> {
  const registry = ctx.modelRegistry;
  const model = live ?? resolveChat(ctx, spec);
  if (!registry || !model || signal.aborted || String(model.api) === "pi-virtual" ||
      ("kind" in model && model.kind !== undefined && model.kind !== "chat")) return null;
  const expected = { ...model };
  const transcript: Transcript = { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] };
  const options = { signal, maxTokens: 512 };
  let reply: unknown;
  if (registry.complete) {
    reply = await registry.complete(model, transcript, options);
  } else {
    if (!registry.resolver || !registry.resolveModelHeaders) return null;
    const complete = await load();
    if (signal.aborted) return null;
    const headers = await registry.resolveModelHeaders(model, signal);
    if (signal.aborted) return null;
    reply = await complete(model, transcript, {
      ...options, disableReasoning: true, headers,
      apiKey: registry.resolver(model, sessionIdOf(ctx)),
    });
  }
  return signal.aborted ? null : readChatReply(reply, expected);
}
