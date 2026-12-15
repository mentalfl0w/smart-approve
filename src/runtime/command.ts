import { reviewPlan, usesModel } from "../approval/policy";
import { DIALOG, inReviewTurn } from "../approval/queue";
import { waitForDialog } from "../approval/dialog";
import type { I18n } from "../i18n";
import { unsupportedRole } from "../models/reviewer";
import type { ExtensionCtx } from "../types";
import type { ConfigStore } from "./config";
import type { ModeManager } from "./mode-manager";
import { reviewSignal, sessionIdOf, type SessionLifetimes } from "./session";

/** The slash command and status bar share the same session-local state. */
export class ApprovalCommand {
  constructor(
    private readonly modeManager: ModeManager,
    private readonly configStore: ConfigStore,
    private readonly lifetimes: SessionLifetimes,
    private readonly t: I18n,
  ) {}

  private configWarning(): string | undefined {
    const { issues, configPath } = this.configStore;
    if (issues.length) return this.t.invalidConfig(issues.join(", "), configPath);
  }

  // Inspect capabilities only. Checking status must not call a provider or resolve a model.
  private modelHint(ctx: ExtensionCtx): string | undefined {
    const config = this.configStore.config;
    const { llmAnalysis, model } = config;
    if (usesModel(llmAnalysis, reviewPlan(config, true, false)) && ctx.modelRegistry && unsupportedRole(ctx, model)) {
      return this.t.unsupportedRole(model);
    }
  }

  start(ctx: ExtensionCtx): void {
    this.updateStatus(ctx);
    const warning = this.configWarning();
    if (warning) ctx.ui.notify?.(warning, "warning");
    if (this.configStore.wasConfigured("autoFallback")) {
      ctx.ui.notify?.(this.t.autoFallbackDeprecated, "warning");
    }
    if (ctx.hasUI && this.modeManager.enabled(sessionIdOf(ctx))) {
      const hint = this.modelHint(ctx);
      if (hint) ctx.ui.notify?.(`${hint}\n${this.configStore.configPath}`, "warning");
    }
  }

  updateStatus(ctx: ExtensionCtx): void {
    const enabled = this.modeManager.enabled(sessionIdOf(ctx));
    ctx.ui.setStatus("smart-approve-mode", enabled ? this.configStore.config.mode : "off");
  }

  async handle(args: unknown, ctx: ExtensionCtx): Promise<void> {
    const arg = String(args ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    const sessionId = sessionIdOf(ctx);
    const toggle = /^(on|off)( --persist)?$/.exec(arg);
    if (arg === "" || arg === "auto" || arg === "interactive") {
      const { mode, saved } = this.modeManager.setMode(arg || undefined);
      const active = this.modeManager.enabled(sessionId);
      ctx.ui.notify?.(active ? this.t.modeSwitched(mode) : this.t.modeWhileOff(mode), active ? "info" : "warning");
      if (!saved) ctx.ui.notify?.(this.t.saveFailed, "warning");
    } else if (toggle) {
      const enabled = toggle[1] === "on";
      const persist = !!toggle[2];
      if (persist && !enabled) {
        const lifetime = this.lifetimes.signal(sessionId);
        const signal = reviewSignal(lifetime, ctx.signal);
        const approved = ctx.hasUI && await inReviewTurn(lifetime, DIALOG, signal, async () => {
          if (!ctx.hasUI || sessionIdOf(ctx) !== sessionId) return false;
          return waitForDialog(signal, () => ctx.ui.confirm(this.t.disableTitle, this.t.disableBody, { signal }));
        });
        if (approved !== true || signal?.aborted || sessionIdOf(ctx) !== sessionId) {
          ctx.ui.notify?.(this.t.disableCancelled, "warning");
          return;
        }
      }
      const ok = this.modeManager.setEnabled(sessionId, enabled, persist);
      ctx.ui.notify?.(this.t.enabledSwitched(enabled, persist && ok), enabled ? "info" : "warning");
      if (!ok) ctx.ui.notify?.(this.t.saveFailed, "warning");
    } else if (arg === "status") {
      const status = this.modeManager.status(sessionId);
      const hint = this.configWarning() ?? this.modelHint(ctx);
      ctx.ui.notify?.(hint ? `${status}\n${hint}` : status, "info");
    } else {
      ctx.ui.notify?.(this.t.cmdHelp, "info");
    }
    this.updateStatus(ctx);
  }
}
