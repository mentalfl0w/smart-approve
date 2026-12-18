import type { ExtensionCtx, RiskAnalysis, SemanticReview } from "../types";
import type { I18n } from "../i18n";
import type { LoggerLike } from "../runtime/logger";
import { currentModel } from "./current-model";
import { withDeadline } from "./deadline";
import { completeChat, type OmpChatLoader } from "./chat";
import { NativeDecisionProtocol, type NativeDecisionInput } from "./native-decision-protocol";
import { OmpNativeJudgeDecisionAdapter, type OmpNativeJudgmentSupportLoader } from "./omp-native-judge-adapter";
import { PiClassifierDecisionAdapter } from "./pi-classifier-adapter";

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
  ) {
    const protocol = new NativeDecisionProtocol();
    this.pi = new PiClassifierDecisionAdapter(protocol, timeoutMs, logger);
    this.omp = new OmpNativeJudgeDecisionAdapter(protocol, timeoutMs, logger, judgeLoader);
  }

  canAnalyze(ctx: ExtensionCtx, selector: string): boolean {
    return !!ctx.modelRegistry && !unsupportedRole(ctx, selector);
  }

  async analyze(
    subject: string,
    subjectLabel: string,
    behaviorLabels: string[],
    contextSection: string,
    t: I18n,
    model: string,
    signal?: AbortSignal,
    ctx?: ExtensionCtx,
    semantic?: SemanticReview,
  ): Promise<RiskAnalysis | null> {
    const registry = ctx?.modelRegistry;
    if (!registry || !ctx) return null;
    const input = { subject, subjectLabel, behaviorLabels, contextSection };
    try {
      return await withDeadline(this.timeoutMs, signal, async (requestSignal) => {
        const pinned = model === CURRENT_MODEL_SELECTOR;
        const live = pinned ? (ctx.models?.current ? ctx.models.current() : ctx.model) : undefined;
        const identity = currentModel(live);
        if (pinned && (!identity || String(live?.api) === "pi-virtual")) return null;
        const spec = identity?.key ?? model;
        const pi = await this.pi.tryAnalyze(registry, spec, input, t, requestSignal, pinned);
        if (pi.matched) return pi.analysis;
        if (requestSignal.aborted) return null;
        const omp = await this.omp.tryAnalyze(registry, spec, input, t, requestSignal, live);
        if (omp.matched) return omp.analysis;
        if (requestSignal.aborted) return null;
        const prompt = chatPrompt(input, t, semantic);
        return completeChat(ctx, spec, live, prompt, requestSignal, this.chatLoader, semantic);
      });
    } catch {
      this.logger.log("Model review failed. No provider fallback was attempted.");
      return null;
    }
  }
}

/** Keep all user-controlled evidence inside one JSON value, separate from the verdict format. */
function chatPrompt(input: NativeDecisionInput, t: I18n, semantic?: SemanticReview): string {
  const lines = [
    semantic ? `${t.promptIntro} ${t.promptSemantic}` : t.promptIntro,
    JSON.stringify(semantic
      ? { ...input, scope: semantic.scope, rules: semantic.rules, operations: semantic.operations,
          operationScopes: semantic.operationScopes, operationRuleCandidates: semantic.operationRuleCandidates,
          knownActivities: semantic.knownActivities,
          workingDirectory: semantic.workingDirectory, prefixSteps: semantic.prefixSteps }
      : input),
    t.promptOutput,
    '- risk: "low" | "medium" | "high"',
    `- recommend: ${t.promptRecommendDesc}`,
    `- summary: ${t.promptSummaryDesc}`,
    `- detail: ${t.promptDetailDesc}`,
  ];
  if (semantic) {
    lines.push(`- proposedRule: ${t.promptProposedRuleDesc}`, `- activity: ${t.promptActivityDesc}`);
    if (semantic.knownActivities?.length) lines.push(`- equivalentActivities: ${t.promptEquivalentActivities}`);
    if (semantic.rules.length) {
      if (semantic.rules.some(rule => "anyOf" in rule)) lines.push(t.promptRuleFamilies);
      if (semantic.prefixSteps) lines.push(t.promptPrefixSteps);
      lines.push(`- matchedRuleId: ${t.promptMatchedRuleIdDesc}`);
      if (semantic.operations) {
        lines.push(`- operationRuleIds: ${t.promptOperationRuleIdsDesc}`,
          `- combinedEffectsCovered: ${t.promptCombinedEffectsDesc}`);
      }
    }
  }
  lines.push(t.promptOnlyJson);
  return lines.join("\n");
}
