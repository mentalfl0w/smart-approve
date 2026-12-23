/**
 * Smart Approve — runtime mode manager.
 *
 * Approval mode persists across sessions. A pause is session-local unless
 * the operator explicitly requests a new default.
 */

import type { ConfigStore } from "./config";
import type { ApprovalMode } from "./config";
import type { LoggerLike } from "./logger";

export type ProcInputCoverage = "false" | "shell-only" | "tracked";

/** Protection surfaces currently enabled for this host. */
export interface CoverageSummary {
  bash: boolean;
  bashConsentTrial?: boolean;
  eval: boolean;
  procInput: ProcInputCoverage;
  protectedPaths: boolean;
}

export class ModeManager {
  // Hosts without public IDs use the current extension lifecycle as their scope.
  private readonly sessions = new Map<string | undefined, boolean>();

  constructor(
    private readonly configStore: ConfigStore,
    private readonly logger: LoggerLike,
    private readonly coverage: CoverageSummary,
  ) {}

  /** Take a snapshot so a persisted change does not alter other running sessions. */
  start(sessionId: string | undefined): void {
    this.sessions.set(sessionId, this.configStore.config.enabled);
  }

  end(sessionId: string | undefined): void {
    this.sessions.delete(sessionId);
  }

  enabled(sessionId?: string): boolean {
    return this.sessions.get(sessionId) ?? this.configStore.config.enabled;
  }

  /** Update this session even if saving the new default fails. */
  setEnabled(sessionId: string | undefined, enabled: boolean, persist: boolean): boolean {
    this.sessions.set(sessionId, enabled);
    this.logger.log(`mode-manager: ${enabled ? "enabled" : "disabled"} for session`);
    if (!persist) return true;
    if (!this.configStore.persist({ enabled })) return false;
    this.configStore.config.enabled = enabled;
    return true;
  }

  /** An omitted mode toggles the existing preference. */
  setMode(mode?: ApprovalMode): { mode: ApprovalMode; saved: boolean } {
    const next = mode ?? (this.configStore.config.mode === "auto" ? "interactive" : "auto");
    if (this.configStore.config.mode !== next) {
      this.configStore.config.mode = next;
      this.configStore.invalidateReviews();
    }
    this.logger.log(`mode-manager: switched to ${next}`);
    return { mode: next, saved: this.configStore.persist({ mode: next }) };
  }

  /** Human-readable status block for `/smart-approve status`. */
  status(sessionId?: string): string {
    const c = this.configStore.config;
    return [
      `enabled: ${this.enabled(sessionId)}`,
      `enabled at startup: ${c.enabled}`,
      `mode: ${c.mode}`,
      `reviewAll: ${c.reviewAll} (review every covered call even when static analysis flags nothing)`,
      `experimentalBashConsent: ${!c.experimentalBashConsent ? "off"
        : !this.coverage.bashConsentTrial ? "unsupported (requires OMP)"
        : !this.coverage.bash || !this.enabled(sessionId) ? "inactive"
        : "on (direct Bash calls that reach approval only)"}`,
      `autoBlockRisk: ${c.autoBlockRisk}`,
      `autoAskOnDeny: ${c.autoAskOnDeny} (ask when auto mode would block and a UI is available)`,
      ...(this.configStore.wasConfigured("autoFallback") ? [`autoFallback: ${c.autoFallback} (legacy key, ignored)`] : []),
      `autoInHeadless: ${c.autoInHeadless} (valid model verdicts only for ordinary operations; no verdict or a critical operation blocks without UI)`,
      `llmAnalysis: ${c.llmAnalysis}`,
      `model: ${c.model}`,
      `contextMaxChars: ${c.contextMaxChars}`,
      `shareProtectedContent: ${c.shareProtectedContent}`,
      `config: ${this.configStore.configPath}`,
      `coverage: bash=${this.coverage.bash} eval=${this.coverage.eval} proc-input=${this.coverage.procInput} protected-paths=${this.coverage.protectedPaths ? "direct-tools" : "false"}`,
      "eval-scope: current cell only; helpers or MCP calls created in earlier cells are not visible to static review",
    ].join("\n");
  }
}
