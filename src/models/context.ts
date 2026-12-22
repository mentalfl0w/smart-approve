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
export type ReviewContext = (string | { assistant: string })[];
export class SessionContextGatherer {
  constructor(private readonly logger?: LoggerLike) {}

  gather(ctx: ExtensionCtx, maxChars: number): ReviewContext {
    let remaining = Math.floor(maxChars);
    if (!Number.isFinite(remaining) || remaining <= 0) return [];
    try {
      const branch = ctx.sessionManager?.getBranch?.();
      if (!Array.isArray(branch)) return [];
      const users: { i: number; text: string; proposal?: string }[] = [];
      for (let i = branch.length - 1; i >= 0 && remaining > 0; i--) {
        const m = messageAt(branch[i]);
        if (m?.role !== "user") continue;
        const text = userExcerpt(stripAnsi(extractMessageText(m) ?? "").trim(), remaining);
        if (!text) continue;
        users.push({ i, text });
        remaining -= text.length;
      }
      let pairs = 0;
      for (const u of users) {
        if (!remaining || pairs === 2) break;
        const m = messageAt(branch[u.i - 1]);
        if (m?.role !== "assistant" || m.stopReason !== "stop") continue;
        if (Array.isArray(m.content) && m.content.some(block => block?.type === "toolCall")) continue;
        const text = stripAnsi(extractMessageText(m) ?? "").trim();
        if (!text) continue;
        u.proposal = userExcerpt(text, Math.min(400, remaining));
        remaining -= u.proposal.length;
        pairs++;
      }
      const turns: ReviewContext = [];
      for (const u of users.reverse()) {
        if (u.proposal) turns.push({ assistant: u.proposal });
        turns.push(u.text);
      }
      return turns;
    } catch {
      this.logger?.log("Review context unavailable");
      return [];
    }
  }
}
