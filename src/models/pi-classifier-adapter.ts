import type { HostModelRegistry } from "../types";
import type { I18n } from "../i18n";
import { NativeDecisionAdapter, type NativeDecisionAttempt } from "./native-decision-adapter";
import type { NativeDecisionInput } from "./native-decision-protocol";
import { fitsChoiceContext } from "./capacity";

/** Uses Pi's authenticated classifier registry when the selector is a classifier model. */
export class PiClassifierDecisionAdapter extends NativeDecisionAdapter {
  async tryAnalyze(
    registry: HostModelRegistry | undefined,
    modelSpec: string,
    input: NativeDecisionInput,
    t: I18n,
    signal?: AbortSignal,
    requireExact = false,
    deadline?: number,
  ): Promise<NativeDecisionAttempt> {
    const selected = this.parseSelector(modelSpec);
    if (!registry?.getModelOfType || !selected) return { matched: false };

    let model: unknown;
    try {
      model = registry.getModelOfType("classifier", selected.provider, selected.modelId);
    } catch {
      this.logger.log(`Pi classifier model lookup failed`);
      return { matched: true, analysis: null, failure: "error" };
    }
    if (model === undefined || model === null) return { matched: false };
    if (requireExact && (typeof model !== "object" ||
      !("provider" in model) || model.provider !== selected.provider ||
      !("id" in model) || model.id !== selected.modelId)) {
      this.logger.log("Pi classifier does not match the current model");
      return { matched: true, analysis: null, failure: "unavailable" };
    }
    if (typeof registry.classify !== "function") {
      this.logger.log("Pi classifier model is registered but classify() is unavailable");
      return { matched: true, analysis: null, failure: "unavailable" };
    }

    try {
      const timeoutMs = deadline === undefined ? undefined : Math.ceil(deadline - performance.now());
      if (signal?.aborted || (timeoutMs !== undefined && timeoutMs <= 0)) return { matched: true, analysis: null };
      const request = { state: this.protocol.state(input), questions: this.protocol.questions(t) };
      if (input.evidence?.modelCapacityContext && !fitsChoiceContext(model, request)) {
        this.logger.log("Pi classifier capacity is unknown or insufficient for full history");
        return { matched: true, analysis: null, failure: "unavailable" };
      }
      const result = await registry.classify(model, request, { signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
      const analysis = this.protocol.parse(result);
      if (!analysis) this.logger.log("Pi classifier returned an invalid answer");
      return analysis ? { matched: true, analysis } : { matched: true, analysis: null, failure: "invalid" };
    } catch {
      this.logger.log(`Pi classifier failed`);
      return { matched: true, analysis: null, failure: "error" };
    }
  }
}
