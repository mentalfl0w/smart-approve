/**
 * Smart Approve — confirmation dialog.
 *
 * Shows the confirmation dialog (with optional remember choices) and
 * formats the LLM risk analysis into dialog body lines.
 */

import type { ExtensionCtx, RememberChoice, RiskAnalysis } from "../types";
import type { I18n } from "../i18n";
import type { ApprovalRequest } from "./flow";
import { cleanRule } from "./rule-types";

/** The operator sees the operation and scope before the model's advice.
 * The model never receives this local-only presentation of the grant. */
export function formatReviewBody(
  request: ApprovalRequest,
  analysis: RiskAnalysis | null,
  options: { remember: boolean; reviewNote?: string; hasVerdict: boolean; enabled: boolean },
  t: I18n,
): string {
  const lines: string[] = [];
  if (request.manualReview === "critical") lines.push(t.requiresUserDecisionNote);
  if (request.manualReview === "path-only") lines.push(t.pathOnlyReview);
  if (options.reviewNote) lines.push(options.reviewNote);
  if (request.toolName === "bash" && !request.semantic && !request.manualReview &&
      /^\s*(?:\/[\w./-]+\/)?ssh\s+"?\$/.test(request.displaySubject)) lines.push(t.sshScopeHint);
  lines.push(`${request.subjectLabel}: ${request.displaySubject}`);
  if (options.remember) {
    const paths = typeof request.grants[0] !== "string";
    lines.push(t.grantScope(request.toolName, request.cwd, paths));
  }
  lines.push(`${t.promptRule}: ${request.behaviorLabels.join("; ") || request.label}`, "");

  if (!options.enabled) lines.push(t.decisionSourceAnalysisDisabled);
  else if (!options.hasVerdict) lines.push(t.decisionSourceNoVerdict);
  else if (!request.manualReview) lines.push(t.modelAdvice);
  if (analysis) {
    for (const key of ["risk", "recommend", "summary", "detail"] as const) {
      const value = analysis[key];
      if (value) lines.push(`${t[key]}: ${value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")}`);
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
  | { ok: true; remember: "extend" }
  | { ok: true; remember: "similar"; rule: string };
const denied: Answer = { ok: false, remember: "none" };

/** Preserve exact-command and multi-file permanent grants in the selector.
 * OMP's optional native approval dialog covers once and session decisions. */
export async function confirmWithRemember(
  ctx: ExtensionCtx,
  title: string,
  body: string,
  t: I18n,
  rememberDecisions: boolean,
  scope: "session" | "both",
  signal?: AbortSignal,
  proposal?: { scope: string; text?: string; extension?: string },
  suggestion?: { hint: string; review: () => Promise<void> },
): Promise<Answer> {
  const { ui } = ctx;
  const full = title + "\n\n" + body;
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
  const choices = [t.onceAllow, t.sessionAllow];
  if (scope === "both") choices.push(t.permanentAllow);
  let menu = full;
  if (draft !== undefined && ruleScope && (draft || ui.editor)) {
    if (draft) choices.push(t.similarAllow);
    if (ui.editor) choices.push(t.editSimilar);
    // OMP pages long approval bodies. Show the grant before untrusted command and model text.
    menu = `${title}\n${draft ? t.rulePreview(draft) + "\n" : ""}${t.fixedScope(ruleScope)}\n${t.ruleDisclosure}\n\n${body}`;
  }
  if (proposal?.extension && scope === "both") {
    choices.push(t.extendRule);
    menu = `${proposal.extension}\n\n${menu}`;
  }
  choices.push(t.deny);
  const select = async (prompt: string, labels: string[]) => {
    const selected = await waitForDialog(signal, () => ui.select!(prompt, labels, {
      signal, approval: true, blockedKind: "permission",
    }));
    return typeof selected === "number" ? labels[selected] : selected;
  };
  let choice: string | undefined;
  if (suggestion) {
    choice = await select(`${suggestion.hint}\n${menu}`, [...choices, t.reviewSuggestion]);
    if (choice === t.reviewSuggestion) {
      if (!ctx.hasUI || signal?.aborted) return denied;
      await suggestion.review();
      if (!ctx.hasUI || signal?.aborted) return denied;
      // Reviewing a future permission never answers the pending command.
      choice = await select(menu, choices);
    }
  } else {
    choice = await select(menu, choices);
  }
  if (choice === t.extendRule && scope === "both" && proposal?.extension) {
    const ok = await waitForDialog(signal, () => ui.confirm(t.extendRule, `${proposal.extension}\n\n${full}`, { signal }));
    return ok === true && ctx.hasUI && !signal?.aborted ? { ok: true, remember: "extend" } : denied;
  }
  if (choice === t.onceAllow) return { ok: true, remember: "none" };
  if (choice === t.sessionAllow) return { ok: true, remember: "session" };
  if (scope === "both" && choice === t.permanentAllow) return { ok: true, remember: "permanent" };
  if (draft === undefined || !ruleScope || !ctx.hasUI) return denied;
  if (choice === t.similarAllow && draft) return { ok: true, remember: "similar", rule: draft };
  if (choice !== t.editSimilar || !ui.editor) return denied;

  const editorTitle = `${t.editRuleTitle}\n${t.fixedScope(ruleScope)}\n${t.ruleDisclosure}`;
  let titleText = editorTitle;
  let prefill = draft;
  for (;;) {
    const edited = await waitForDialog(signal, () => ui.editor!(titleText, prefill, { signal }));
    if (typeof edited !== "string" || !ctx.hasUI) return denied;
    const rule = cleanRule(edited);
    if (rule) return { ok: true, remember: "similar", rule };
    titleText = `${t.invalidRuleTitle}\n${editorTitle}`;
    prefill = edited.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  }
}
