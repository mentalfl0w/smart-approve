import type { ReviewContext } from "../models/context";
import type { ExtensionCtx, RiskAnalysis, SemanticReview } from "../types";
import type { I18n } from "../i18n";
import type { LoggerLike } from "../runtime/logger";
import { currentModel } from "./current-model";
import { withDeadline } from "./deadline";
import { chatFitsFullContext, completeChat, resolveChat, type OmpChatLoader } from "./chat";
import { NativeDecisionProtocol, type NativeDecisionInput } from "./native-decision-protocol";
import { OmpNativeJudgeDecisionAdapter, type OmpNativeJudgmentSupportLoader } from "./omp-native-judge-adapter";
import { PiClassifierDecisionAdapter } from "./pi-classifier-adapter";

export type ChatReview = SemanticReview;

export interface ReviewEvidence {
  cwd: string;
  projectRoot?: string;
  behaviors: string[];
  targets: string[];
  contentTruncated?: boolean;
  contextStatus: string;
  modelCapacityContext?: boolean;
  onFailure?: (reason: "timeout" | "unavailable" | "invalid" | "error") => void;
}

export const CURRENT_MODEL_SELECTOR = "@current";

/** Check host capabilities without loading credentials or resolving a model. */
export function unsupportedRole(ctx: ExtensionCtx, selector: string): boolean {
  return selector.startsWith("@") && selector !== CURRENT_MODEL_SELECTOR &&
    !selector.includes("/") && !ctx.models?.resolve;
}

/** A single budget covers authentication, provider setup, inference and validation. */
export class ModelInvoker {
  private readonly pi: PiClassifierDecisionAdapter;
  private readonly omp: OmpNativeJudgeDecisionAdapter;

  constructor(
    private readonly logger: LoggerLike,
    private readonly timeoutMs: number,
    judgeLoader?: OmpNativeJudgmentSupportLoader,
    private readonly chatLoader?: OmpChatLoader,
    private readonly protocol = new NativeDecisionProtocol(),
  ) {
    this.pi = new PiClassifierDecisionAdapter(protocol, logger);
    this.omp = new OmpNativeJudgeDecisionAdapter(protocol, logger, judgeLoader);
  }

  canAnalyze(ctx: ExtensionCtx, selector: string): boolean {
    return !!ctx.modelRegistry && !unsupportedRole(ctx, selector);
  }

  async analyze(
    subject: string,
    tool: string,
    contextSection: ReviewContext,
    t: I18n,
    model: string,
    signal?: AbortSignal,
    ctx?: ExtensionCtx,
    review?: ChatReview,
    evidence?: ReviewEvidence,
  ): Promise<RiskAnalysis | null> {
    const registry = ctx?.modelRegistry;
    if (!registry || !ctx) {
      this.logger.log("review unavailable");
      evidence?.onFailure?.("unavailable");
      return null;
    }
    const input = { subject, tool, contextSection, evidence };
    if (evidence?.modelCapacityContext && contextSection.gaps?.includes("budget")) {
      evidence.onFailure?.("unavailable");
      return null;
    }
    try {
      let expired = false;
      let failure: "unavailable" | "invalid" | "error" = "unavailable";
      const deadline = this.timeoutMs > 0 ? performance.now() + this.timeoutMs : undefined;
      const result = await withDeadline(this.timeoutMs, signal, async (requestSignal) => {
        const pinned = model === CURRENT_MODEL_SELECTOR;
        const live = pinned ? (ctx.models?.current ? ctx.models.current() : ctx.model) : undefined;
        const identity = currentModel(live);
        if (pinned && (!identity || String(live?.api) === "pi-virtual")) return null;
        const spec = identity?.key ?? model;
        const pi = await this.pi.tryAnalyze(registry, spec, input, t, requestSignal, pinned, deadline);
        if (pi.matched) { failure = pi.failure ?? "unavailable"; return pi.analysis; }
        if (requestSignal.aborted) return null;
        const omp = await this.omp.tryAnalyze(registry, spec, input, t, requestSignal, live);
        if (omp.matched) { failure = omp.failure ?? "unavailable"; return omp.analysis; }
        if (requestSignal.aborted) return null;
        const prompt = chatPrompt(this.protocol, input, t, review);
        const chatModel = live ?? (evidence?.modelCapacityContext ? resolveChat(ctx, spec) : undefined);
        if (evidence?.modelCapacityContext && !chatFitsFullContext(chatModel, prompt)) {
          this.logger.log("Chat model capacity is unknown or insufficient for full history");
          return null;
        }
        const chatFailure: { reason: "unavailable" | "invalid" } = { reason: "unavailable" };
        const analysis = await completeChat(ctx, spec, chatModel, prompt, requestSignal, this.chatLoader, review, chatFailure, this.protocol);
        failure = chatFailure.reason;
        return analysis;
      }, () => { expired = true; });
      const status = signal?.aborted ? "cancelled" : expired ? "timeout" :
        result?.legacyVeto ? "legacy-veto" : !result ? "no-answer" :
        !result.risk || !result.authorization ? "partial" : result.authorization;
      this.logger.log("review " + status);
      if (!result && !signal?.aborted) evidence?.onFailure?.(expired ? "timeout" : failure);
      return result;
    } catch {
      this.logger.log("Model review failed. No provider fallback was attempted.");
      evidence?.onFailure?.("error");
      return null;
    }
  }
}

/** Keep all user-controlled evidence inside one JSON value, separate from the verdict format. */
export function chatPrompt(protocol: NativeDecisionProtocol, input: NativeDecisionInput, t: I18n, semantic?: SemanticReview): string {
  const state = protocol.state(input);
  const questions = protocol.questions(t);
  const lines = [JSON.stringify(questions)];
  if (semantic) lines[0] += " " + t.promptSemantic;
  lines.push(JSON.stringify(semantic ? { ...state, scope: semantic.scope, operations: semantic.operations } : state), protocol.outputInstruction(t),
    ...Object.entries(questions).map(([key,q]) => key + " = " + Object.keys(q.criteria).map(k => JSON.stringify(k)).join(" | ")));
  lines.push(`- summary: ${t.promptSummaryDesc}`, `- detail: ${t.promptDetailDesc}`);
  if (semantic) {
    if (semantic.suggestWords) lines.push(`- suggestedWords: ${t.promptWords}`);
    lines.push(`- proposedRule: ${t.promptProposedRuleDesc}`, `- activity: ${t.promptActivityDesc}`);
  }
  lines.push(t.promptOnlyJson);
  return lines.join("\n");
}
