import type { ExtensionCtx } from "../types";
import type { LoggerLike } from "../runtime/logger";

/** Strip ANSI escape codes and control characters from text. */
function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\x1b][^\x07]*\x07/g, "")
    .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, "");
}

// Keep a trailing correction visible even when a long paste precedes it.
function userExcerpt(text: string, budget: number): string {
  const limit = Math.min(budget, 1000);
  if (text.length <= limit || limit < 16) return text.slice(0, limit);
  const head = Math.floor((limit - 3) / 2);
  return text.slice(0, head) + "\n…\n" + text.slice(head + 3 - limit);
}

/** Extract text content from a session message (unknown shape from session manager). */
function extractMessageText(msg: unknown): string | null {
  if (!msg || typeof msg !== "object") return null;
  if (!("content" in msg)) return null;
  const c = (msg as Record<string, unknown>).content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return null;
  const parts: string[] = [];
  for (const block of c) {
    if (block && typeof block === "object" && "type" in block && "text" in block) {
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        parts.push(b.text);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

interface Message {
  role?: string;
  stopReason?: string;
  content?: unknown;
  synthetic?: boolean;
  source?: string;
}

function messageAt(entry: unknown): Message | undefined {
  const m = entry && typeof entry === "object" && "message" in entry ? entry.message : entry;
  if (!m || typeof m !== "object") return;
  const message = m as Message;
  if (!message.synthetic && message.source !== "extension") return message;
}

/** Strings are user messages. Assistant text can explain a reply but cannot authorize. */
export type ReviewContext = (string | { assistant: string })[] & { readonly truncated?: boolean };
export class SessionContextGatherer {
  constructor(private readonly logger?: LoggerLike) {}

  gather(ctx: ExtensionCtx, maxChars: number): ReviewContext {
    let remaining = Math.floor(maxChars);
    if (!Number.isFinite(remaining) || remaining <= 0) return [];
    try {
      const branch = ctx.sessionManager?.getBranch?.();
      if (!Array.isArray(branch)) return [];
      const users: { text: string; proposal?: string }[] = [];
      let pairs = 0;
      let truncated = false;
      for (let i = branch.length - 1; i >= 0; i--) {
        const m = messageAt(branch[i]);
        if (m?.role !== "user") continue;
        if (!remaining) {
          truncated = true;
          break;
        }
        const content = m.content;
        if (typeof content !== "string" && (!Array.isArray(content) ||
            content.some(block => !block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string"))) {
          truncated = true;
        }
        const full = stripAnsi(extractMessageText(m) ?? "").trim();
        if (!full) continue;
        const text = userExcerpt(full, remaining);
        if (text.length < full.length) truncated = true;
        remaining -= text.length;
        const previous = messageAt(branch[i - 1]);
        let proposal: string | undefined;
        if (previous?.role === "assistant" && previous.stopReason === "stop" &&
            !(Array.isArray(previous.content) && previous.content.some(block => block?.type === "toolCall"))) {
          const fullProposal = stripAnsi(extractMessageText(previous) ?? "").trim();
          if (fullProposal) {
            proposal = pairs < 2 ? userExcerpt(fullProposal, Math.min(400, remaining)) : "";
            if (proposal.length < fullProposal.length) truncated = true;
            remaining -= proposal.length;
            pairs++;
          }
        }
        if (text) users.push({ text, proposal });
      }
      const turns: ReviewContext = [];
      for (const u of users.reverse()) {
        if (u.proposal) turns.push({ assistant: u.proposal });
        turns.push(u.text);
      }
      if (truncated) Object.defineProperty(turns, "truncated", { value: true });
      return turns;
    } catch {
      this.logger?.log("Review context unavailable");
      return [];
    }
  }
}
