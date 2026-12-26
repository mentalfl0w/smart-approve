import { reviewPlan, usesModel } from "../approval/policy";
import { DIALOG, inReviewTurn } from "../approval/queue";
import { waitForDialog } from "../approval/dialog";
import { reviewHistory } from "../approval/explanation";
import type { SemanticRules } from "../approval/semantic";
import type { I18n } from "../i18n";
import { unsupportedRole } from "../models/reviewer";
import type { ExtensionCtx } from "../types";
import { validSelector, type ConfigStore, type ReviewChange } from "./config";
import type { ModeManager } from "./mode-manager";
import { handleRuleCommand } from "./rule-command";
import { reviewSignal, sessionIdOf, type SessionLifetimes } from "./session";

const ACTIONS = [
  "status", "history", "interactive", "auto", "on", "off", "on --persist", "off --persist",
  "analysis auto-only", "analysis on", "analysis off", "model @current", "context", "context model", "context 3000",
  "rules", "suggestions", "promote", "edit", "revoke",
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
    if (ctx.hasUI && !warning && !this.configStore.wasConfigured("contextMaxChars")) {
      ctx.ui.notify?.(this.t.contextCapacityNotice, "info");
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

  private async chooseContextBudget(ctx: ExtensionCtx, onlyUnselected = false): Promise<void> {
    if (!ctx.hasUI || !ctx.ui.select || this.configWarning()) return;
    const sessionId = sessionIdOf(ctx);
    const lifetime = this.lifetimes.signal(sessionId);
    const signal = reviewSignal(lifetime, ctx.signal, this.configStore.reviewSignal);
    const selected = await inReviewTurn(lifetime, DIALOG, signal, async () => {
      if (!ctx.hasUI || sessionIdOf(ctx) !== sessionId) return undefined;
      return waitForDialog(signal, () => ctx.ui.select!(this.t.contextBudgetTitle,
        [this.t.contextBudgetModel, this.t.contextBudgetLimited, this.t.contextBudgetCancel], { signal }));
    });
    if (signal?.aborted || sessionIdOf(ctx) !== sessionId || (onlyUnselected && this.configStore.wasConfigured("contextMaxChars"))) return;
    const value = selected === this.t.contextBudgetModel ? "model" : selected === this.t.contextBudgetLimited ? 3000 : undefined;
    if (value === undefined) return;
    const saved = this.configStore.setContextBudget(value);
    ctx.ui.notify?.(saved ? (value === "model" ? this.t.contextCapacitySaved : this.t.contextBudgetSaved) : this.t.contextBudgetSaveFailed, saved ? "info" : "warning");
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
    if (arg === "context") {
      if (!ctx.hasUI || !ctx.ui.select) ctx.ui.notify?.(this.t.contextCapacityNotice, "info");
      else await this.chooseContextBudget(ctx);
      return;
    }
    if (arg === "context model" || arg === "context 3000") {
      const warning = this.configWarning();
      if (warning) return ctx.ui.notify?.(warning, "warning");
      const value = arg === "context model" ? "model" : 3000;
      if (value === "model" && ctx.hasUI) {
        const lifetime = this.lifetimes.signal(sessionId);
        const signal = reviewSignal(lifetime, ctx.signal, this.configStore.reviewSignal);
        const approved = await inReviewTurn(lifetime, DIALOG, signal, async () => {
          if (!ctx.hasUI || sessionIdOf(ctx) !== sessionId) return false;
          return waitForDialog(signal, () => ctx.ui.confirm(this.t.contextBudgetModel, this.t.contextBudgetTitle, { signal }));
        });
        if (approved !== true || signal?.aborted || sessionIdOf(ctx) !== sessionId) return;
      } else if (value === "model") {
        ctx.ui.notify?.(this.t.contextCapacityNotice, "warning");
      }
      const saved = this.configStore.setContextBudget(value);
      ctx.ui.notify?.(saved ? (value === "model" ? this.t.contextCapacitySaved : this.t.contextBudgetSaved) : this.t.contextBudgetSaveFailed, saved ? "info" : "warning");
      return;
    }
    if (arg === "history") {
      ctx.ui.notify?.(sessionId ? reviewHistory(this.lifetimes.signal(sessionId), this.t) : this.t.review.empty, "info");
      return;
    }
    const toggle = /^(on|off)( --persist)?$/.exec(arg);
    const rule = /^(promote|edit|revoke) ([rpg][1-9]\d*)$/.exec(input);
    if (arg === "" || arg === "auto" || arg === "interactive") {
      const { mode, saved } = this.modeManager.setMode(arg || undefined);
      const active = this.modeManager.enabled(sessionId);
      ctx.ui.notify?.(active ? this.t.modeSwitched(mode, this.configStore.config.reviewAll) : this.t.modeWhileOff(mode), active ? "info" : "warning");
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
    } else if (arg === "rules" || arg === "suggestions" || rule) {
      await handleRuleCommand(ctx, this.t, this.rules, this.lifetimes, this.configStore, rule?.[1] ?? arg, rule?.[2]);
    } else if (arg === "status") {
      const status = this.modeManager.status(sessionId);
      const hint = this.configWarning() ?? this.modelHint(ctx);
      const guard = this.lifetimes.taskGuard(ctx);
      const max = guard?.max ?? Infinity;
      const delegation = guard?.delegateLogsOnly && (ctx.agent?.kind === "main" || guard.signal) && this.t.delegateLogsOnly;
      const limit = Number.isFinite(max) ? this.t.logLimitStatus(max) : undefined;
      const restart = guard?.restart && this.t.restartStatus(guard.restart === "deny" ||
        (guard.signal && (!guard.once?.child || guard.delegateLogsOnly)) ? "blocked" :
        guard.once && !guard.once.spent ? "one" : "ask");
      const strict = this.configStore.config.requireTurnApprovalForLogs && this.t.logReview;
      const script = guard?.script && this.t.scriptStatus(guard.script);
      const trace = guard?.traceSeconds !== undefined && this.t.traceStatus(guard.traceSeconds);
      ctx.ui.notify?.([status, this.t.contextCapacityNotice, limit, delegation, restart, script, trace, this.configStore.config.taskScopedApprovals && this.t.taskStatus, strict, hint].filter(Boolean).join("\n"), "info");
      if (!this.configStore.wasConfigured("contextMaxChars")) await this.chooseContextBudget(ctx, true);
    } else {
      ctx.ui.notify?.(this.t.cmdHelp, "info");
    }
    this.updateStatus(ctx);
  }
}
