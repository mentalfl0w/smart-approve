import { reviewPlan, usesModel } from "../approval/policy";
import { DIALOG, inReviewTurn } from "../approval/queue";
import { waitForDialog } from "../approval/dialog";
import type { SemanticRules } from "../approval/semantic";
import type { I18n } from "../i18n";
import { unsupportedRole } from "../models/reviewer";
import type { ExtensionCtx } from "../types";
import { validSelector, type ConfigStore, type ReviewChange } from "./config";
import type { ModeManager } from "./mode-manager";
import { reviewSignal, sessionIdOf, type SessionLifetimes } from "./session";

const ACTIONS = [
  "status", "interactive", "auto", "on", "off", "on --persist", "off --persist",
  "analysis auto-only", "analysis on", "analysis off", "model @current", "rules", "revoke",
];

/** The slash command and status bar share the same session-local state. */
export class ApprovalCommand {
  constructor(
    private readonly modeManager: ModeManager,
    private readonly configStore: ConfigStore,
    private readonly lifetimes: SessionLifetimes,
    private readonly t: I18n,
    private readonly rules: SemanticRules,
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

  complete(prefix: string) {
    const start = prefix.trimStart().toLowerCase().replace(/\s+/g, " ");
    const items = ACTIONS.filter(value => value.startsWith(start));
    return items.length ? items.map(value => ({ value, label: value })) : null;
  }

  private configure(ctx: ExtensionCtx, name: string, value: string): void {
    const warning = this.configWarning();
    if (warning) return ctx.ui.notify?.(warning, "warning");

    let change: ReviewChange;
    if (name === "model" && validSelector(value)) {
      if (unsupportedRole(ctx, value)) return ctx.ui.notify?.(this.t.unsupportedRole(value), "warning");
      change = { model: value };
    } else if (name === "analysis" && ["on", "off", "auto-only"].includes(value)) {
      change = { llmAnalysis: value === "auto-only" ? value : value === "on" };
    } else {
      return ctx.ui.notify?.(this.t.cmdHelp, "info");
    }

    if (!this.configStore.setReview(change)) return ctx.ui.notify?.(this.t.reviewSaveFailed, "warning");
    const { model, llmAnalysis } = this.configStore.config;
    ctx.ui.notify?.(this.t.reviewSaved(model, String(llmAnalysis)), "info");
    const hint = this.modelHint(ctx);
    if (hint) ctx.ui.notify?.(hint, "warning");
  }

  async handle(args: unknown, ctx: ExtensionCtx): Promise<void> {
    const input = String(args ?? "").trim().replace(/\s+/g, " ");
    const arg = input.toLowerCase();
    const option = /^(model|analysis) (\S+)$/i.exec(input);
    if (option) {
      const name = option[1].toLowerCase();
      return this.configure(ctx, name, name === "model" ? option[2] : option[2].toLowerCase());
    }
    const sessionId = sessionIdOf(ctx);
    const toggle = /^(on|off)( --persist)?$/.exec(arg);
    if (arg === "" || arg === "auto" || arg === "interactive") {
      const { mode, saved } = this.modeManager.setMode(arg || undefined);
      const active = this.modeManager.enabled(sessionId);
      ctx.ui.notify?.(active ? this.t.modeSwitched(mode) : this.t.modeWhileOff(mode), active ? "info" : "warning");
      if (!saved) ctx.ui.notify?.(this.t.saveFailed, "warning");
      const hint = active && mode === "auto" ? this.modelHint(ctx) : undefined;
      if (hint) ctx.ui.notify?.(hint, "warning");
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
    } else if (arg === "rules") {
      const lines = this.rules.list(sessionId).map(({ rule: { id, scope, text }, cwd, model }) =>
        `${id} · ${scope} · ${JSON.stringify(cwd)} · ${model}\n${text}`);
      const summary = lines.join("\n\n") || this.t.rulesEmpty;
      if (lines.length && ctx.hasUI && ctx.ui.select) {
        await ctx.ui.select(summary, ["OK"], { signal: ctx.signal });
      } else {
        ctx.ui.notify?.(summary, "info");
      }
    } else if (/^revoke r[1-9]\d*$/.test(arg)) {
      const id = arg.slice("revoke ".length);
      if (this.rules.revoke(sessionId, id)) ctx.ui.notify?.(this.t.ruleRevoked(id), "info");
      else ctx.ui.notify?.(this.t.ruleNotFound, "warning");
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
