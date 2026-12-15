/**
 * Smart Approve — confirmation dialog.
 *
 * Shows the confirmation dialog (with optional remember choices) and
 * formats the LLM risk analysis into dialog body lines.
 */

import type { ExtensionCtx, RememberChoice, RiskAnalysis } from "../types";
import type { I18n } from "../i18n";

/** Format model analysis into dialog body lines. */
export function formatAnalysis(analysis: RiskAnalysis | null, t: I18n): string | null {
  if (!analysis) return null;
  const lines: string[] = [];
  if (analysis.risk) lines.push(`${t.risk}: ${analysis.risk}`);
  if (analysis.summary) lines.push(`${t.summary}: ${analysis.summary}`);
  if (analysis.detail) lines.push(`${t.detail}: ${analysis.detail}`);
  if (analysis.recommend) lines.push(`${t.recommend}: ${analysis.recommend}`);
  return lines.length ? lines.join("\n") : null;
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

type Answer = { ok: boolean; remember: RememberChoice };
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

  const choices = [t.onceAllow, t.sessionAllow];
  if (scope === "both") choices.push(t.permanentAllow);
  choices.push(t.deny);
  const selected = await waitForDialog(signal, () => ui.select!(full, choices, {
    signal, approval: true, blockedKind: "permission",
  }));
  const choice = typeof selected === "number" ? choices[selected] : selected;
  if (choice === t.onceAllow) return { ok: true, remember: "none" };
  if (choice === t.sessionAllow) return { ok: true, remember: "session" };
  if (scope === "both" && choice === t.permanentAllow) return { ok: true, remember: "permanent" };
  return denied;
}
