import type { LoggerLike } from "../runtime/logger";
import type { RiskAnalysis } from "../types";
import type { NativeDecisionProtocol } from "./native-decision-protocol";

export interface QualifiedModelSelector {
  provider: string;
  modelId: string;
}

export type NativeDecisionAttempt =
  | { matched: false }
  | { matched: true; analysis: RiskAnalysis | null; failure?: "unavailable" | "invalid" | "error" };

/** Only a definite non-match allows the caller to probe another backend. */
export abstract class NativeDecisionAdapter {
  constructor(
    protected readonly protocol: NativeDecisionProtocol,
    protected readonly logger: LoggerLike,
  ) {}

  protected parseSelector(selector: string): QualifiedModelSelector | null {
    const separator = selector.indexOf("/");
    if (separator <= 0 || separator === selector.length - 1) return null;
    return {
      provider: selector.slice(0, separator),
      modelId: selector.slice(separator + 1),
    };
  }
}
