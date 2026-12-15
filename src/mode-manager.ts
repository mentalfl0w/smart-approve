/**
 * Smart Approve — runtime mode manager.
 *
 * Owns dynamic switching between interactive / auto approval mode and the
 * enabled master switch from the TUI slash command.  Changes apply immediately
 * in memory and are selectively persisted by ConfigStore so they survive
 * restarts without clobbering other user-edited config fields.
 */

import type { ConfigStore } from "./config";
import type { ApprovalMode } from "./config";
import type { LoggerLike } from "./logger";

export type ProcInputCoverage = "false" | "shell-only" | "tracked";

/** Protection surfaces currently enabled for this host. */
export interface CoverageSummary {
  bash: boolean;
  eval: boolean;
  procInput: ProcInputCoverage;
  protectedPaths: boolean;
}

export class ModeManager {
  constructor(
    private readonly configStore: ConfigStore,
    private readonly logger: LoggerLike,
    private readonly coverage: CoverageSummary,
  ) {}

  /** Flip interactive <-> auto.  Returns the new mode. */
  toggle(): ApprovalMode {
    const next: ApprovalMode = this.configStore.config.mode === "auto" ? "interactive" : "auto";
    return this.set(next);
  }

  /** Switch to a specific mode (no-op when already there). */
  set(mode: ApprovalMode): ApprovalMode {
    this.configStore.update({ mode });
    this.configStore.persist();
    this.logger.log(`mode-manager: switched to ${mode}`);
    return mode;
  }

  /** Enable or disable every review gate at runtime. */
  setEnabled(enabled: boolean): boolean {
    this.configStore.update({ enabled });
    this.configStore.persist();
    this.logger.log(`mode-manager: ${enabled ? "enabled" : "disabled"}`);
    return enabled;
  }

  /** Human-readable status block for `/smart-approve status`. */
  status(): string {
    const c = this.configStore.config;
    return [
      `enabled: ${c.enabled}`,
      `mode: ${c.mode}`,
      `autoBlockRisk: ${c.autoBlockRisk}`,
      `autoAskOnDeny: ${c.autoAskOnDeny} (ask when auto mode would block and a UI is available)`,
      `autoFallback: ${c.autoFallback} (legacy key; no-verdict operations ask with UI and block without UI)`,
      `autoInHeadless: ${c.autoInHeadless} (valid model verdicts only for ordinary operations; no verdict or a critical operation blocks without UI)`,
      `llmAnalysis: ${c.llmAnalysis}`,
      `coverage: bash=${this.coverage.bash} eval=${this.coverage.eval} proc-input=${this.coverage.procInput} protected-paths=${this.coverage.protectedPaths ? "direct-tools" : "false"}`,
      "eval-scope: current cell only; helpers or MCP calls created in earlier cells are not visible to static review",
    ].join("\n");
  }
}
