import type { SessionMessage } from "../types";

/** Persisted OMP/Pi messages normally omit source. This is provenance filtering, not authentication. */
export function userOrigin(message: SessionMessage & { source?: unknown; historyRewriteAt?: unknown }) {
  if (message.role !== "user" || message.synthetic || message.parentIrc || message.attribution === "agent" ||
      message.source === "extension") return "excluded";
  if (message.historyRewriteAt !== undefined || (message.attribution !== undefined && message.attribution !== "user")) return "unknown";
  switch (message.source) {
    case undefined: return "history";
    case "interactive": return "interactive";
    case "rpc": return "rpc";
    default: return "unknown";
  }
}
