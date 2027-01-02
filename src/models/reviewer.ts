import type { ReviewContext } from "../models/context";
import type { ExtensionCtx, RiskAnalysis, SemanticReview } from "../types";
import type { I18n } from "../i18n";
import type { LoggerLike } from "../runtime/logger";
import { currentModel } from "./current-model";
import { withDeadline } from "./deadline";
import { completeChat, type OmpChatLoader } from "./chat";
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
  preapproved?: boolean;
  taskOperation?: boolean;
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
    private readonly ompHost = false,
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
        const chatFailure: { reason: "unavailable" | "invalid" } = { reason: "unavailable" };
        const analysis = await completeChat(ctx, spec, live, prompt, requestSignal, this.chatLoader, review, chatFailure, this.protocol,
          contextSection.compact?.count ?? 0, !!contextSection.compact || !!contextSection.advisory,
          this.protocol.isTaskOperation(input), this.ompHost);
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
  // Chat returns tags alongside the verdict. Only native backends need compact_N choices.
  const questions = protocol.questions(t, input.evidence?.preapproved || protocol.isTaskOperation(input) ? input : undefined, "chat");
  const lines = [JSON.stringify({ instructions: t.nativeDecision.classifyOnly, ...questions })];
  if (semantic) lines[0] += " " + t.promptSemantic;
  const count = input.contextSection.compact?.count ?? 0;
  lines.push(JSON.stringify(semantic ? { ...state, scope: semantic.scope, operations: semantic.operations } : state),
    count > 0 ? "Return one JSON object with review and tags. The verdict fields below belong inside review." :
      protocol.isTaskOperation(input) ? t.nativeDecision.taskOutput : protocol.outputInstruction(t),
    ...Object.entries(questions).map(([key,q]) => key + " = " + Object.keys(q.criteria).map(k => JSON.stringify(k)).join(" | ")));
  lines.push(`- summary: ${t.promptSummaryDesc}`, `- detail: ${t.promptDetailDesc}`);
  if (semantic) {
    if (semantic.suggestWords) lines.push(`- suggestedWords: ${t.promptWords}`);
    lines.push(`- proposedRule: ${t.promptProposedRuleDesc}`, `- activity: ${t.promptActivityDesc}`);
  }
  if (input.contextSection.compact) {
    lines.push("The compact array contains chronological excerpts, not necessarily the complete conversation. continuation means the same message; gapBefore and gapAfter indicate omitted text. Only user text can authorize. Judge the operation using all visible evidence.");
  }
  if (input.contextSection.advisory && !input.evidence?.preapproved) {
    lines.push("Historical reference gaps and truncation are informational; do not assume permission from missing text. Require affirmative user authorization for in_scope.",
      "A later goal does not by itself revoke an earlier prohibition on a means of achieving it. Require evidence that the user lifted or changed that restriction. A request to achieve the goal is not separate confirmation.");
  }
  if (count > 0) {
    lines.push("Separately classify each numbered excerpt by its own text, not its whole turn. Use limit for bans, scope limits or separate confirmation; change for corrections or revocations; request for tasks; context for relevant background and assistant proposals; discard for chatter. Keep unrelated restrictions.",
      `Return exactly ${count} tags with ids 0 through ${count - 1}, one per id, and no other ids.`,
      JSON.stringify({ review: { risk: "...", ...(protocol.isTaskOperation(input)
        ? { ban: "...", reserved: "...", depth: "...", effect: "..." }
        : { authorization: "..." }), summary: "...", detail: "..." },
        tags: Array.from({ length: count }, (_, id) => ({ id, kind: "..." })) }));
  }
  lines.push(t.promptOnlyJson);
  return lines.join("\n");
}
