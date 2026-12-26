import type {
  Api,
  ApiKey,
  JudgmentRequest,
  Model,
  NativeJudgeConnection,
  Questions,
} from "@oh-my-pi/pi-ai";
import type { HostModelRegistry } from "../types";
import type { I18n } from "../i18n";
import type { LoggerLike } from "../runtime/logger";
import { NativeDecisionAdapter, type NativeDecisionAttempt } from "./native-decision-adapter";
import { NativeDecisionProtocol, type NativeDecisionInput } from "./native-decision-protocol";
import { fitsChoiceContext } from "./capacity";

/** Judgment APIs supported by OMP's NativeJudge when the host lacks its predicate export. */
const KNOWN_JUDGMENT_APIS: Readonly<Record<string, true>> = Object.freeze({
  typesafe: true,
  "openrouter-decisions": true,
  "openai-decisions": true,
  "workers-ai-systemone": true,
});

export interface OmpNativeJudgmentSupport {
  isJudgmentApi?: (api: Api) => boolean;
  createNativeJudge?: (
    model: Model<Api>,
    connection: NativeJudgeConnection,
  ) => {
    judge: (
      request: JudgmentRequest<Questions>,
      options?: { signal?: AbortSignal },
    ) => Promise<{ answers: unknown }>;
  };
}

export type OmpNativeJudgmentSupportLoader = () => Promise<OmpNativeJudgmentSupport | null>;

/** Uses OMP's registry credentials and native judge without loading them in Pi. */
export class OmpNativeJudgeDecisionAdapter extends NativeDecisionAdapter {
  private supportPromise?: Promise<OmpNativeJudgmentSupport | null>;
  private readonly supportLoader: OmpNativeJudgmentSupportLoader;

  constructor(
    protocol: NativeDecisionProtocol,
    logger: LoggerLike,
    supportLoader?: OmpNativeJudgmentSupportLoader,
  ) {
    super(protocol, logger);
    this.supportLoader = supportLoader ?? (() => this.loadSupport());
  }

  async tryAnalyze(
    registry: HostModelRegistry | undefined,
    modelSpec: string,
    input: NativeDecisionInput,
    t: I18n,
    signal?: AbortSignal,
    live?: Model<Api>,
  ): Promise<NativeDecisionAttempt> {
    const selected = this.parseSelector(modelSpec);
    if (!registry?.find || !selected) return { matched: false };

    let model: Model<Api> | undefined;
    try {
      model = registry.find(selected.provider, selected.modelId);
    } catch {
      this.logger.log(`OMP model lookup failed`);
      return { matched: true, analysis: null, failure: "error" };
    }
    if (!model) return { matched: false };
    if (model.provider !== selected.provider || model.id !== selected.modelId) return { matched: true, analysis: null, failure: "unavailable" };

    // OMP marks judgment rows with `kind: "judge"`; other known kinds are not
    // decision models, so they keep the chat path without loading the host API.
    const modelHasKind = "kind" in model && typeof model.kind === "string";
    const isJudgeModel = "kind" in model && model.kind === "judge";
    if (modelHasKind && !isJudgeModel) return { matched: false };
    if (!registry.resolver || !registry.resolveModelHeaders) {
      return isJudgeModel ? { matched: true, analysis: null, failure: "unavailable" } : { matched: false };
    }

    let support: OmpNativeJudgmentSupport | null;
    try {
      support = await this.supportLoader();
    } catch {
      this.logger.log(`OMP native judgment API load failed`);
      support = null;
    }

    let nativeApi = isJudgeModel;
    try {
      if (!nativeApi && support?.isJudgmentApi) nativeApi = support.isJudgmentApi(model.api);
      else if (!nativeApi) nativeApi = Object.hasOwn(KNOWN_JUDGMENT_APIS, model.api);
    } catch {
      this.logger.log(`OMP native judgment API lookup failed`);
      return { matched: true, analysis: null, failure: "error" };
    }
    if (!nativeApi) return { matched: false };
    if (live) {
      if (live.provider !== model.provider || live.id !== model.id || live.api !== model.api) {
        return { matched: true, analysis: null, failure: "unavailable" };
      }
      // Use the live model's routing once the registry confirms its native API.
      model = live;
    }
    const request = { state: this.protocol.state(input), questions: this.protocol.questions(t) };
    // Native judges answer two typed choices, not a free-form completion.
    if (input.evidence?.modelCapacityContext && !fitsChoiceContext(model, { model: model.id, ...request })) {
      this.logger.log("OMP native judge capacity is unknown or insufficient for full history");
      return { matched: true, analysis: null, failure: "unavailable" };
    }
    if (!support?.createNativeJudge) {
      this.logger.log(`OMP judgment model ${selected.provider}/${selected.modelId} has no native factory`);
      return { matched: true, analysis: null, failure: "unavailable" };
    }

    try {
      if (signal?.aborted) return { matched: true, analysis: null };
      const apiKey: ApiKey = registry.resolver(model);
      const headers = await registry.resolveModelHeaders(model, signal);
      if (signal?.aborted) return { matched: true, analysis: null };
      const judge = support.createNativeJudge(model, { apiKey, headers });
      const result = await judge.judge(request, { signal });
      const analysis = this.protocol.parse(result);
      if (!analysis) this.logger.log("OMP native judge returned no valid analysis");
      return analysis ? { matched: true, analysis } : { matched: true, analysis: null, failure: "invalid" };
    } catch {
      this.logger.log(`OMP native judgment failed`);
      return { matched: true, analysis: null, failure: "error" };
    }
  }

  private loadSupport(): Promise<OmpNativeJudgmentSupport | null> {
    this.supportPromise ??= import("@oh-my-pi/pi-ai")
      .then((module) => ({
        isJudgmentApi: typeof module.isJudgmentApi === "function"
          ? module.isJudgmentApi
          : undefined,
        createNativeJudge: typeof module.createNativeJudge === "function"
          ? module.createNativeJudge
          : undefined,
      }))
      .catch(() => null);
    return this.supportPromise;
  }
}
