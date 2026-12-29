import { confirmed, describeForms, type CommandForm } from "../approval/command-form";
import { preapprovalEnabled } from "../approval/policy";
import { inspectCommand } from "../approval/semantic-scope";
import { relative } from "node:path";
import { displayPrompt, waitForDialog } from "../approval/dialog";
import { DIALOG, inReviewTurn } from "../approval/queue";
import { cleanRule, ruleFamilies, type ManagedRule, type Suggestion } from "../approval/rule-types";
import { projectRoot, type SemanticRules } from "../approval/semantic";
import type { I18n } from "../i18n";
import type { ExtensionCtx } from "../types";
import type { ConfigStore } from "./config";
import { reviewSignal, sessionIdOf, type SessionLifetimes } from "./session";

function location(t: I18n, level: ManagedRule["level"], project?: string, cwd?: string, directory?: string): string {
  if (level !== "session" && !directory) return t.ruleLegacy;
  const suffix = level === "session" ? "" : ` · cwd = ${JSON.stringify(directory)}`;
  if (level === "global") return t.ruleGlobal + suffix;
  const path = level === "project" ? project : cwd;
  return `${level === "project" ? t.ruleProject : t.ruleSession} · ${JSON.stringify(path)}${suffix}`;
}

function describe(t: I18n, entry: ManagedRule): string {
  const { rule, level, project, cwd, model, uses, lastUsed } = entry;
  const forms = entry.forms ? describeForms(t, entry.forms) : t.ruleLegacy;
  const stats = t.ruleStats(uses, lastUsed === undefined ? undefined : new Date(lastUsed).toISOString());
  return `${rule.id} · ${rule.scope} · ${location(t, level, project, cwd, entry.directory)}\n${t.ruleModel(model)} · ${stats}\n${forms}\n${rule.text}`;
}

/** Capture identity before queueing. A dialog answer is only valid in its original session and project. */
function ruleDialogs(ctx: ExtensionCtx, t: I18n, signal: AbortSignal | undefined) {
  const sessionId = sessionIdOf(ctx);
  const project = projectRoot(ctx);
  const current = () => !signal?.aborted && sessionIdOf(ctx) === sessionId && projectRoot(ctx) === project;
  const active = () => ctx.hasUI && !!sessionId && current();
  const options = { signal, approval: true, blockedKind: "permission" } as const;

  async function choose(title: string, labels: string[]): Promise<string | undefined> {
    if (!ctx.ui.select) {
      ctx.ui.notify?.(t.ruleUIRequired, "warning");
      return;
    }
    const answer = await waitForDialog(signal, () => ctx.ui.select!(displayPrompt(title), labels, options));
    if (typeof answer === "number") return labels[answer];
    if (answer !== undefined && labels.includes(answer)) return answer;
  }

  async function confirm(details: string, draft?: string, action?: string): Promise<string | undefined> {
    let text = cleanRule(draft);
    // A complete inline draft goes straight to explicit confirmation.
    // Management commands still allow editing before promotion.
    if (ctx.ui.editor && (!text || action)) {
      const edited = await waitForDialog(signal, () => ctx.ui.editor!(`${t.ruleDraft}\n${displayPrompt(details)}`, text ?? "", { signal }));
      if (edited === undefined || !active()) return;
      text = cleanRule(edited);
      if (!text) {
        ctx.ui.notify?.(t.ruleInvalid, "warning");
        return;
      }
    } else if (!text || action === "edit") {
      ctx.ui.notify?.(t.ruleUIRequired, "warning");
      return;
    }
    const body = `${details}\n${t.rulePreview(text)}\n\n${t.ruleEffects}`;
    const approved = await waitForDialog(signal, () => ctx.ui.confirm(t.ruleConfirmation, displayPrompt(body), options));
    if (approved === true) return text;
  }

  return { sessionId, project, current, active, choose, confirm };
}

/** Already inside a review turn. Managing a future rule never answers the caller's approval prompt. */
export async function reviewSuggestion(
  ctx: ExtensionCtx, t: I18n, rules: SemanticRules, suggestion: Suggestion,
  signal: AbortSignal | undefined, draft?: string, example?: { form: CommandForm; command: string },
): Promise<void> {
  try {
    const { project, active, choose, confirm } = ruleDialogs(ctx, t, signal);
    if (!active() || project !== suggestion.project) return;
    const choices = [t.ruleProject];
    if (suggestion.level === "global") choices.push(t.ruleGlobal);
    choices.push(t.suggestionLater, t.suggestionNever);
    const title = [t.reviewSuggestion, t.suggestionHint(suggestion), t.ruleModel(suggestion.model),
      location(t, "project", project, undefined, ".")].join("\n");
    const answer = await choose(title, choices);
    if (!answer || !active()) return;
    if (answer === t.suggestionLater || answer === t.suggestionNever) {
      rules.dismiss(suggestion, answer === t.suggestionLater ? "later" : "never");
      return;
    }
    const level = answer === t.ruleProject ? "project" : "global";
    // History intentionally stores no command. Never turn an activity label into a wildcard.
    if (!example) {
      const editor = ctx.ui.editor;
      if (!editor) return ctx.ui.notify?.(t.ruleExample, "warning");
      const command = await waitForDialog(signal, () => editor(t.ruleExample, "", { signal }));
      if (!command || !active()) return;
      const inspection = inspectCommand(command, project, project);
      if (inspection?.scope !== suggestion.scope || !inspection.form || inspection.operations?.includes("cd")) {
        return ctx.ui.notify?.(t.ruleExample, "warning");
      }
      example = { command, form: inspection.form };
    }
    if (example.form.words) return ctx.ui.notify?.(t.wordsSessionOnly, "warning");
    if (example.form.workflow) return ctx.ui.notify?.(t.workflowSessionOnly, "warning");
    const details = [location(t, level, project, undefined, "."), t.ruleModel(suggestion.model),
      t.fixedScope(suggestion.scope), describeForms(t, [example.form]), JSON.stringify(example.command)].join("\n");
    const text = await confirm(details, draft?.trim() === suggestion.activity ? undefined : draft);
    if (!text || !active()) return;
    const saved = rules.accept(suggestion, level, text, example.form, () => ctx.ui.notify?.(t.ruleHistoryWarning, "warning"));
    ctx.ui.notify?.(t.ruleSaved(saved.rule.id), "info");
  } catch {
    ctx.ui.notify?.(t.ruleStorageError, "warning");
  }
}

export async function handleRuleCommand(
  ctx: ExtensionCtx, t: I18n, rules: SemanticRules, lifetimes: SessionLifetimes,
  config: ConfigStore, action: string, id?: string,
): Promise<void> {
  try {
    // Revocation must invalidate in-flight reviews without waiting for their dialogs.
    if (action === "revoke" && id) {
      if (rules.revoke(sessionIdOf(ctx), id, projectRoot(ctx))) ctx.ui.notify?.(t.ruleRevoked(id), "info");
      else ctx.ui.notify?.(t.ruleNotFound, "warning");
      return;
    }
    const lifetime = lifetimes.signal(sessionIdOf(ctx));
    const signal = reviewSignal(lifetime, ctx.signal, config.reviewSignal,
      action === "preapprove" ? lifetimes.pending(sessionIdOf(ctx)) : undefined);
    const { sessionId, project, current, active, choose, confirm } = ruleDialogs(ctx, t, signal);
    await inReviewTurn(lifetime, DIALOG, signal, async () => {
      if (!current()) return;
      if (action === "rules") {
        const lines = ruleFamilies(rules.managed(sessionId, project)).map(group => {
          const [first] = group;
          if (group.length === 1) return describe(t, first);
          const where = location(t, first.level, first.project, first.cwd, first.directory);
          const clauses = group.map(({ rule, uses, lastUsed, forms }) =>
            `${rule.id} · ${rule.text}\n  ${forms ? describeForms(t, forms) : t.ruleLegacy}\n  ${t.ruleStats(uses, lastUsed === undefined ? undefined : new Date(lastUsed).toISOString())}`);
          return `${first.family} · ${first.rule.scope} · ${where}\n${t.ruleModel(first.model)}\n${clauses.join("\n")}`;
        });
        const summary = lines.join("\n\n") || t.rulesEmpty;
        if (lines.length && ctx.hasUI && ctx.ui.select) await choose(summary, [t.ruleClose]);
        else ctx.ui.notify?.(summary, "info");
        return;
      }
      if (!ctx.hasUI || !sessionId) return ctx.ui.notify?.(t.ruleUIRequired, "warning");
      if (action === "preapprove") {
        const { cwd } = ctx;
        const ready = () => active() && ctx.cwd === cwd && ctx.agent?.kind === "main" &&
          preapprovalEnabled(config.config) && ctx.hasPendingMessages?.() === false;
        if (!project || !cwd || !ctx.ui.editor || !ready()) return ctx.ui.notify?.(t.preapproveUnavailable, "warning");
        const command = await waitForDialog(signal, () => ctx.ui.editor!(t.preapproveExample, "", { signal }));
        if (!command || !ready()) return;
        // Match the canonical workspace directory used by the tool-call gate.
        const read = inspectCommand(command, project, project);
        const range = read.turnReads ?? read.workflowRange;
        if (!range || !read.scope || !Number.isFinite(read.logLines) || read.oneShot || read.critical) {
          return ctx.ui.notify?.(t.preapproveExample, "warning");
        }
        const form = { ...range, preapproved: true as const };
        const details = [JSON.stringify(command), location(t, "session", project, project), t.ruleModel(config.config.model),
          describeForms(t, [form]), t.preapproveFuture].join("\n");
        const yes = await waitForDialog(signal, () => ctx.ui.confirm(t.preapproved, displayPrompt(details), { signal }));
        if (yes && ready()) {
          const saved = rules.add(sessionId, project, read.scope, config.config.model, t.ruleDefault, form, project);
          ctx.ui.notify?.(t.ruleSaved(saved), "info");
        }
        return;
      }
      if (action === "suggestions") {
        const items = project ? rules.suggestions(project, config.config.model) : [];
        if (!items.length) return ctx.ui.notify?.(t.suggestionsEmpty, "info");
        const labels = items.map((item, i) => displayPrompt(`${i + 1}. ${t.suggestionHint(item)}`));
        const choice = await choose(t.suggestionsTitle, labels);
        if (!choice || !active()) return;
        return reviewSuggestion(ctx, t, rules, items[labels.indexOf(choice)], signal);
      }
      const source = rules.managed(sessionId, project).find(entry => entry.rule.id === id);
      if (!source) return ctx.ui.notify?.(t.ruleNotFound, "warning");
      if (!confirmed(source.forms) || (source.level !== "session" && !source.generation)) return ctx.ui.notify?.(t.ruleLegacy, "warning");
      let level = source.level;
      if (action === "promote") {
        if (source.forms[0].words) return ctx.ui.notify?.(t.wordsSessionOnly, "warning");
        if (source.forms[0].workflow) return ctx.ui.notify?.(t.workflowSessionOnly, "warning");
        if (level === "global") return ctx.ui.notify?.(t.ruleAlreadyGlobal, "info");
        if (level === "session" && (!project || source.project !== project)) {
          return ctx.ui.notify?.(t.ruleOutsideProject, "warning");
        }
        const choices = [t.ruleGlobal];
        if (level === "session") choices.unshift(t.ruleProject);
        const choice = await choose(`${t.rulePromotion}\n${describe(t, source)}`, choices);
        if (!choice || !active()) return;
        level = choice === t.ruleProject ? "project" : "global";
      }
      const directory = source.cwd && project ? relative(project, source.cwd) || "." : source.directory;
      const target = location(t, level, project, source.cwd, directory);
      // Opaque fingerprints cannot tell an operator what they are promoting.
      const [form] = source.forms;
      let example = "";
      if (action === "promote" && !form.target && form.limit?.option !== "--lines") {
        if (!ctx.ui.editor) return ctx.ui.notify?.(t.ruleUIRequired, "warning");
        const command = await waitForDialog(signal, () => ctx.ui.editor!(t.verifyExample, "", { signal }));
        if (!command || !active()) return;
        const inspected = inspectCommand(command, source.cwd ?? project, project);
        if (inspected?.scope !== source.rule.scope || inspected.form?.key !== form.key ||
            inspected.form.limit?.max !== form.limit?.max) return ctx.ui.notify?.(t.verifyExample, "warning");
        example = "\n" + JSON.stringify(command);
      }
      const details = `${source.rule.id} · ${target} · ${t.ruleModel(source.model)}\n${t.fixedScope(source.rule.scope)}\n${describeForms(t, source.forms)}${example}`;
      const text = await confirm(details, source.rule.text, action);
      if (!text || !active()) return;
      const saved = action === "promote" && level !== "session"
        ? rules.promote(source, level, text, sessionId)
        : rules.edit(source, text, sessionId);
      ctx.ui.notify?.(t.ruleSaved(saved.rule.id), "info");
    });
  } catch {
    ctx.ui.notify?.(t.ruleStorageError, "warning");
  }
}
