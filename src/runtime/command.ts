import { reviewPlan, usesModel } from "../approval/policy";
import { DIALOG, inReviewTurn } from "../approval/queue";
import { waitForDialog } from "../approval/dialog";
import { rememberReview, reviewHistory, reviewText } from "../approval/explanation";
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
  "analysis auto-only", "analysis on", "analysis off", "model @current",
  "rules", "preapprove", "suggestions", "promote", "edit", "revoke",
];

/** The slash command and status bar share the same session-local state. */
export class ApprovalCommand {
  constructor(
    private readonly modeManager: ModeManager,
    private readonly configStore: ConfigStore,
    private readonly lifetimes: SessionLifetimes,
    private readonly t: I18n,
    private readonly rules: SemanticRules,
    private readonly finalCheck = false,
  ) {}

  private record(ctx: ExtensionCtx, toolName: string, description: string): void {
    const id = sessionIdOf(ctx);
    if (id) rememberReview(this.lifetimes.signal(id), `${reviewText(toolName)} · ${description}`);
  }

  recordHostDecision(ctx: ExtensionCtx, toolName: string, approved: boolean, by: "extension" | "local"): void {
    this.record(ctx, toolName, this.t.review.host(approved, by));
  }

  recordDispatch(ctx: ExtensionCtx, toolName: string, state: keyof I18n["review"]["dispatch"]): void {
    this.record(ctx, toolName, this.t.review.dispatch[state]);
  }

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
    } else if (arg === "rules" || arg === "preapprove" || arg === "suggestions" || rule) {
      await handleRuleCommand(ctx, this.t, this.rules, this.lifetimes, this.configStore, rule?.[1] ?? arg, rule?.[2]);
    } else if (arg === "status") {
      const relayAvailable = this.finalCheck && this.modeManager.enabled(sessionId) && ctx.hasUI &&
        typeof ctx.resolveToolApproval === "function" && typeof ctx.getPendingToolApprovals === "function";
      const host = this.t.hostStatus(ctx.getApprovalMode?.(), this.finalCheck,
        this.configStore.config.relayManualApproval === true, relayAvailable);
      const status = this.modeManager.status(sessionId, host);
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
      ctx.ui.notify?.([status, limit, delegation, restart, script, trace, this.configStore.config.taskScopedApprovals && this.t.taskStatus, strict, hint].filter(Boolean).join("\n"), "info");
    } else {
      ctx.ui.notify?.(this.t.cmdHelp, "info");
    }
    this.updateStatus(ctx);
  }
}
