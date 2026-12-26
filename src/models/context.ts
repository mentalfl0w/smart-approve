import type { ExtensionCtx, SessionMessage } from "../types";
import { userOrigin } from "../runtime/message-origin";
import type { LoggerLike } from "../runtime/logger";

/** Strip ANSI escape codes and control characters from text. */
function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\x1b][^\x07]*\x07/g, "")
    .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, "");
}

// Keep a trailing correction visible even when a long paste precedes it.
function excerpt(text: string, limit: number): string {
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

type Message = SessionMessage & { stopReason?: string; source?: unknown };
type Gap = "user" | "reference" | "nonText" | "origin" | "budget";
type Reference = { index: number; id?: string; origin: "history" | "interactive" | "rpc" | "assistant" };

// The local index refers to the active branch snapshot, never to a future authorization.
export type ReviewContext = (string | { assistant: string })[] & {
  readonly truncated?: boolean;
  readonly gaps?: readonly Gap[];
  readonly references?: readonly Reference[];
};

function messageAt(entry: unknown): Message | undefined {
  if (!entry || typeof entry !== "object") return;
  if ("type" in entry && entry.type !== "message") return;
  const message = "message" in entry ? entry.message : entry;
  if (message && typeof message === "object" && "role" in message) return message as Message;
}

// OMP session entries, not custom extension state or model-visible custom messages.
const bookkeeping = { model_usage: true, model_change: true, thinking_level_change: true, title_change: true, credential_pin: true };
function metadata(entry: unknown): boolean {
  return !!entry && typeof entry === "object" && "type" in entry && typeof entry.type === "string" &&
    Object.hasOwn(bookkeeping, entry.type) && !("message" in entry) && !("content" in entry) &&
    (entry.type === "model_change" || !("role" in entry));
}

export class SessionContextGatherer {
  constructor(private readonly logger?: LoggerLike) {}

  gather(ctx: ExtensionCtx, maxChars: number): ReviewContext {
    let remaining = Math.floor(maxChars);
    if (!Number.isFinite(remaining) || remaining <= 0) return [];
    try {
      const branch = ctx.sessionManager?.getBranch?.();
      if (!Array.isArray(branch)) return [];
      const turns: ReviewContext = [];
      const references: Reference[] = [];
      const gaps = new Set<Gap>();
      const candidates: { text: string; ref: Reference; limit: number }[] = [];
      function add(message: Message, index: number, origin: Reference["origin"]) {
        const assistant = origin === "assistant";
        const missing = assistant ? "reference" : "user";
        const content = message.content;
        if (typeof content !== "string" && (!Array.isArray(content) || content.some(block =>
          !(assistant && block?.type === "thinking") && (block?.type !== "text" || typeof block.text !== "string")))) {
          gaps.add("nonText");
          gaps.add(missing);
        }
        const raw = extractMessageText(message) ?? "";
        const full = stripAnsi(raw).trim();
        if (!full || full !== raw.trim()) gaps.add(missing);
        if (!full) return false;
        const entry = branch![index];
        const id = entry && typeof entry === "object" && "id" in entry && typeof entry.id === "string" ? entry.id : undefined;
        candidates.push({ text: full, ref: { index, id, origin }, limit: 0 });
        return true;
      }
      for (let i = branch.length - 1; i >= 0; i--) {
        const message = messageAt(branch[i]);
        if (message?.role !== "user") continue;
        const origin = userOrigin(message);
        if (origin === "excluded") continue;
        if (origin === "unknown" || ctx.agent?.kind === "sub") {
          gaps.add("origin");
          continue;
        }
        if (!add(message, i, origin)) continue;
        let p = i - 1;
        while (p >= 0 && metadata(branch[p])) p--;
        if (p < 0) continue;
        // OMP records process activation even in a fresh draft. Never bridge a resume.
        const boundary = branch[p];
        if (boundary && typeof boundary === "object" && "type" in boundary && boundary.type === "custom" &&
            "customType" in boundary && boundary.customType === "session_activation" &&
            !("message" in boundary) && (!("data" in boundary) || boundary.data === undefined)) {
          let start = p - 1;
          while (start >= 0 && metadata(branch[start])) start--;
          if (start < 0) continue;
        }
        const previous = messageAt(branch[p]);
        if (!previous || previous.synthetic || previous.source === "extension" || previous.parentIrc) {
          gaps.add("reference");
          continue;
        }
        if (previous.role !== "assistant") continue;
        if (previous.stopReason !== "stop" || previous.source !== undefined ||
            (Array.isArray(previous.content) && previous.content.some(block => block?.type === "toolCall"))) {
          gaps.add("reference");
          continue;
        }
        add(previous, p, "assistant");
      }
      // Share the budget among users before spending any on assistant references.
      // Redistribute unused shares from short turns, so a single paste cannot evict
      // an earlier short prohibition. Preserve newest-first order for ties.
      for (const assistant of [false, true]) {
        const group = candidates.filter(c => (c.ref.origin === "assistant") === assistant);
        const total = group.reduce((sum, c) => sum + c.text.length, 0);
        if (total <= remaining) {
          for (const c of group) c.limit = c.text.length;
          remaining -= total;
          continue;
        }
        gaps.add("budget");
        gaps.add(assistant ? "reference" : "user");
        if (!remaining) continue;
        // When even head/tail excerpts do not fit, keep the latest correction readable.
        const share = remaining >= 16 && remaining >= group.length;
        if (share) group.sort((a, b) => a.text.length - b.text.length);
        for (let i = 0; i < group.length && remaining; i++) {
          const c = group[i];
          const available = share ? Math.ceil(remaining / (group.length - i)) : remaining;
          c.limit = Math.min(c.text.length, available);
          remaining -= c.limit;
        }
      }
      for (const { text, ref, limit } of candidates) {
        if (!limit) continue;
        const value = excerpt(text, limit);
        turns.push(ref.origin === "assistant" ? { assistant: value } : value);
        references.push(ref);
      }
      Object.defineProperty(turns, "references", { value: references.reverse() });
      if (gaps.size) Object.defineProperties(turns, {
        truncated: { value: true }, gaps: { value: [...gaps] },
      });
      return turns.reverse();
    } catch {
      this.logger?.log("Review context unavailable");
      return [];
    }
  }
}
