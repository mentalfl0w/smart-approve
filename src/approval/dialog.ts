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

/** Offer only the scopes that the caller can actually remember. */
export async function confirmWithRemember(
  ctx: ExtensionCtx,
  title: string,
  body: string,
  t: I18n,
  rememberDecisions: boolean,
  scope: "session" | "both" = "both",
): Promise<{ ok: boolean; remember: RememberChoice }> {
  if (!rememberDecisions || typeof ctx.ui.select !== "function") {
    const ok = await ctx.ui.confirm(title, body);
    return { ok, remember: "none" };
  }

  const choices = [t.onceAllow, t.sessionAllow];
  if (scope === "both") choices.push(t.permanentAllow);
  choices.push(t.deny);
  const selected = await ctx.ui.select(title + "\n\n" + body, choices);
  const choice = typeof selected === "number" ? choices[selected] : selected;
  if (choice === t.onceAllow) return { ok: true, remember: "none" };
  if (choice === t.sessionAllow) return { ok: true, remember: "session" };
  if (scope === "both" && choice === t.permanentAllow) return { ok: true, remember: "permanent" };
  // Undefined / null / deny label / anything else → deny (fail-closed).
  return { ok: false, remember: "none" };
}
