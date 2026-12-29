/**
 * Smart Approve — confirmation dialog.
 *
 * Shows the confirmation dialog (with optional remember choices) and
 * formats the LLM risk analysis into dialog body lines.
 */

import type { ExtensionCtx, RememberChoice, RiskAnalysis } from "../types";
import type { I18n } from "../i18n";
import type { ApprovalRequest } from "./flow";
import { keywordList } from "./command-form";
import { cleanRule } from "./rule-types";
import { reviewText } from "./explanation";

// Preserve layout added by the dialog. Mark continuation lines from tool input.
export function displayPrompt(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ch =>
    ch === "\n" ? ch : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}

function displayField(text: string): string {
  return displayPrompt(text).replaceAll("\n", "\\n");
}

/** The operator sees the operation and scope before the model's advice.
 * The model never receives this local-only presentation of the grant. */
export function formatReviewBody(
  request: ApprovalRequest,
  analysis: RiskAnalysis | null,
  options: { remember: boolean; reviewNote?: string; workflowDetails?: string; hasVerdict: boolean; enabled: boolean },
  t: I18n,
): string {
  const lines: string[] = [];
  if (request.manualReview === "critical") lines.push(t.requiresUserDecisionNote);
  if (request.manualReview === "task") lines.push(t.taskStatus);
  if (request.restartDialog) lines.push(t.restartChild, `cwd = ${JSON.stringify(request.cwd)}`);
  if (request.manualReview === "restart") lines.push(t.restartReview);
  if (request.manualReview === "path-only") lines.push(t.pathOnlyReview);
  if (request.manualReview === "truncated") lines.push(t.review.truncated);
  if (options.reviewNote) lines.push(options.reviewNote);
  lines.push(`${request.subjectLabel}: ${request.displaySubject.replaceAll("\n", "\n│ ")}`);
  if (options.workflowDetails) {
    lines.push(`cwd = ${JSON.stringify(request.cwd)}`, request.semantic?.turnReads?.taskRead ? t.taskReadDisclosure(!!request.discloseChild) : request.semantic?.turnReads ? t.turnReadsDisclosure : t.workflowDisclosure, options.workflowDetails);
  } else if (options.remember) {
    const paths = typeof request.grants[0] !== "string";
    lines.push(t.grantScope(request.toolName, displayField(request.cwd), paths));
  }
  lines.push(`${t.promptRule}: ${displayField(request.behaviorLabels.join("; ") || request.label)}`, "");

  if (!options.enabled) {
    if (!request.reviewLogs && request.manualReview !== "restart") lines.push(t.decisionSourceAnalysisDisabled);
  } else if (!options.hasVerdict && !analysis) lines.push(t.decisionSourceNoVerdict);
  else if (!request.manualReview) lines.push(t.modelAdvice);
  if (analysis) {
    for (const key of ["risk", "authorization", "summary", "detail"] as const) {
      const value = reviewText(analysis[key]);
      if (value) lines.push(`${t[key]}: ${value}`);
      else if (key === "detail") lines.push(t.review.missingDetail);
    }
  }
  return [...lines, "", t.allowPrompt].join("\n");
}

/** Pass cancellation to the host and stop waiting even on older hosts
 * that ignore it. A closed, failed or cancelled prompt grants nothing. */
export async function waitForDialog<T>(
  signal: AbortSignal | undefined,
  show: () => Promise<T>,
): Promise<T | undefined> {
  if (signal?.aborted) return;
  const closed = Promise.withResolvers<undefined>();
  const cancel = () => closed.resolve(undefined);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const answer = await Promise.race([show(), closed.promise]);
    return signal?.aborted ? undefined : answer;
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

type Answer =
  | { ok: boolean; remember: RememberChoice }
  | { ok: true; remember: "turn" }
  | { ok: true; remember: "workflow"; rule: string; words?: never; preapproved?: true }
  | { ok: true; remember: "extend" | "similar"; rule: string; words?: string[] };
const denied: Answer = { ok: false, remember: "none" };

/** Preserve exact-command and multi-file permanent grants in the selector.
 * OMP's optional native approval dialog covers once and session decisions. */
export async function confirmWithRemember(
  ctx: Pick<ExtensionCtx, "ui" | "hasUI">,
  title: string,
  body: string,
  t: I18n,
  rememberDecisions: boolean,
  scope: "session" | "both",
  signal?: AbortSignal,
  proposal?: {
    scope?: string;
    turnOnly?: boolean;
    turnConsent?: boolean;
    text?: string;
    word?: string;
    suggestions?: readonly string[];
    fixed?: boolean;
    workflow?: { label: string; body: string; preapprove?: boolean };
    extension?: { details: string; text: string; revise: boolean };
  },
  suggestion?: { hint: string; review: () => Promise<void> },
): Promise<Answer> {
  const { ui } = ctx;
  title = displayField(title);
  body = displayPrompt(body);
  const full = title + "\n\n" + body;
  const select = async (prompt: string, labels: string[]) => {
    const selected = await waitForDialog(signal, () => ui.select!(displayPrompt(prompt), labels, {
      signal, approval: true, blockedKind: "permission",
    }));
    const label = typeof selected === "number" ? labels[selected] : selected;
    return ctx.hasUI && label && labels.includes(label) ? label : undefined;
  };
  if (proposal?.turnConsent) {
    if (ctx.hasUI && ui.select) {
      const choice = await select(full, [t.onceAllow, t.turnConsentAllow, t.deny]);
      if (choice === t.onceAllow) return { ok: true, remember: "none" };
      if (choice === t.turnConsentAllow) return { ok: true, remember: "turn" };
      return denied;
    }
    rememberDecisions = false;
  }
  if (ui.approve && (!rememberDecisions || scope === "session" || !ui.select)) {
    const prompt = {
      full, compact: full,
      ...(rememberDecisions ? { session: t.sessionAllow } : {}),
    };
    const answer = await waitForDialog(signal, () => ui.approve!(prompt, { signal }));
    if (answer === "once") return { ok: true, remember: "none" };
    if (answer === "session" && rememberDecisions) return { ok: true, remember: "session" };
    return denied;
  }

  if (!rememberDecisions || !ui.select) {
    const ok = await waitForDialog(signal, () => ui.confirm(title, body, { signal }));
    return { ok: ok === true, remember: "none" };
  }

  const ruleScope = proposal?.scope;
  const draft = scope === "both" && ruleScope?.trim()
    ? proposal?.text === undefined ? "" : cleanRule(proposal.text)
    : undefined;
  const extension = scope === "both" ? proposal?.extension : undefined;
  const word = proposal?.word;
  const available = draft !== undefined && !!ruleScope && !!(draft || ui.editor);
  const workflow = scope === "both" ? proposal?.workflow : undefined;
  const semantic = !!(available || extension || suggestion || workflow);
  const session = semantic ? t.exactSession : t.sessionAllow;
  const permanent = semantic ? t.exactPermanent : t.permanentAllow;
  const choices = proposal?.turnOnly ? [t.onceAllow] : [t.onceAllow, session];
  const more: string[] = [];
  let details = full;
  if (available) {
    details = [title, t.fixedScope(ruleScope), t.ruleDisclosure, ...(draft ? [t.rulePreview(draft)] : []), "", body].join("\n");
    if (word && ui.editor) more.push(t.chooseWords);
    else {
      if (draft) more.push(t.similarAllow);
      if (ui.editor) more.push(t.editSimilar);
    }
  }
  // The primary menu shows just one shortcut and the exact scope it would save.
  let menu = full;
  if (workflow) {
    choices.push(workflow.label);
    if (workflow.preapprove) choices.push(t.preapproveRead);
    menu = title + "\n" + workflow.body;
    if (extension) more.push(t.extendRule);
    if (suggestion) more.push(t.reviewSuggestion);
  } else if (extension) {
    choices.push(t.extendRule);
    menu = [extension.details, t.rulePreview(extension.text), full].join("\n");
    if (suggestion) more.push(t.reviewSuggestion);
  } else if (suggestion) {
    choices.push(t.reviewSuggestion);
    menu = [suggestion.hint, full].join("\n");
  } else if (!proposal?.fixed && more.length) {
    choices.push(more.shift()!);
    menu = details;
  }
  if (scope === "both" && !proposal?.turnOnly) (semantic ? more : choices).push(permanent);
  if (more.length) choices.push(t.moreChoices);
  choices.push(t.deny);
  let choice = await select(menu, choices);
  if (workflow?.preapprove && choice === t.preapproveRead) {
    return { ok: true, remember: "workflow", rule: t.ruleDefault, preapproved: true };
  }
  if (workflow && choice === workflow.label) {
    return { ok: true, remember: "workflow", rule: t.ruleDefault };
  }
  if (choice === t.moreChoices) choice = await select(details, [t.deny, ...more]);
  if (choice === t.reviewSuggestion && suggestion) {
    await suggestion.review();
    if (!ctx.hasUI || signal?.aborted) return denied;
    // A future grant never answers the pending operation.
    choice = await select(full, [t.onceAllow, session, t.deny]);
  }
  if (choice === t.extendRule && extension) {
    let rule = extension.text;
    if (extension.revise) {
      const text = await waitForDialog(signal, () => ui.editor!(displayPrompt(t.reviseLimit + "\n" + extension.details), rule, { signal }));
      const revised = cleanRule(text);
      if (!revised || revised === rule || !ctx.hasUI) return denied;
      rule = revised;
    }
    const prompt = [extension.details, t.rulePreview(rule), "", full].join("\n");
    const ok = await waitForDialog(signal, () => ui.confirm(t.extendRule, displayPrompt(prompt), { signal }));
    return ok === true && ctx.hasUI && !signal?.aborted ? { ok: true, remember: "extend", rule } : denied;
  }
  if (choice === t.onceAllow) return { ok: true, remember: "none" };
  if (choice === session) return { ok: true, remember: "session" };
  if (scope === "both" && choice === permanent) return { ok: true, remember: "permanent" };
  if (draft === undefined || !ruleScope || !ctx.hasUI) return denied;
  if (word && choice === t.chooseWords && ui.editor) {
    const hints = proposal?.suggestions ? [t.suggestedWords(proposal.suggestions)] : [];
    const prompt = [t.wordEditor, ruleScope, ...hints, body].join("\n");
    // Never preselect a model-proposed term, even in a one-click editor.
    const input = await waitForDialog(signal, () => ui.editor!(displayPrompt(prompt), word, { signal }));
    if (typeof input !== "string" || !ctx.hasUI) return denied;
    const words = keywordList(input, word);
    if (!words) {
      ui.notify?.(t.wordEditor, "warning");
      return denied;
    }
    return { ok: true, remember: "similar", rule: t.ruleDefault, words };
  }
  if (choice === t.similarAllow && draft) return { ok: true, remember: "similar", rule: draft };
  if (choice !== t.editSimilar || !ui.editor) return denied;

  const editorTitle = [t.editRuleTitle, t.fixedScope(ruleScope), t.ruleDisclosure, body].join("\n");
  let titleText = editorTitle;
  let prefill = draft;
  for (;;) {
    const edited = await waitForDialog(signal, () => ui.editor!(displayPrompt(titleText), prefill, { signal }));
    if (typeof edited !== "string" || !ctx.hasUI) return denied;
    const rule = cleanRule(edited);
    if (rule) return { ok: true, remember: "similar", rule };
    titleText = `${t.invalidRuleTitle}\n${editorTitle}`;
    prefill = edited.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  }
}
