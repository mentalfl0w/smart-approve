/**
 * Smart Approve — decision memory (allow-list).
 *
 * Tracks session (in-memory) and permanent (disk-persisted) allow
 * decisions so a repeated dangerous command doesn't re-prompt within
 * the same session or ever (if permanent).  Encapsulates key generation,
 * dedup, and persistence so the hook stays linear.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveFilesystemPathCandidates } from "../analysis/paths";
import { fileGrantKey, type WriteTarget } from "../analysis/write-scope";
import type { AllowEntry } from "../types";
import { createHash } from "node:crypto";

export type GrantSubject = string | WriteTarget;

function identity(tool: string, content: GrantSubject, cwd: string): string {
  if (typeof content !== "string") return fileGrantKey(content.paths);
  if (tool === "bash" || tool === "eval") {
    return createHash("sha256").update(content).digest("hex");
  }
  return fileGrantKey(resolveFilesystemPathCandidates(content, cwd));
}

/**
 * Allow-list with session + permanent tiers.
 * Session allows live in-memory; permanent allows are JSON-persisted.
 */
export class AllowList {
  private readonly sessionAllows = new Map<string | undefined, Set<string>>();
  private permanent: AllowEntry[];
  private readonly allowListPath: string;

  constructor(allowListPath: string) {
    this.allowListPath = allowListPath;
    this.permanent = this.loadPermanent();
  }

  /** Load permanent allow-list from disk. */
  private loadPermanent(): AllowEntry[] {
    try {
      if (fs.existsSync(this.allowListPath)) {
        const raw = fs.readFileSync(this.allowListPath, "utf-8");
        const data = JSON.parse(raw);
        if (Array.isArray(data.permanent)) return data.permanent;
        if (Array.isArray(data)) return data; // legacy format
      }
    } catch {
      // ignore
    }
    return [];
  }

  /** Save permanent allow-list to disk. */
  private savePermanent(): void {
    try {
      const dir = path.dirname(this.allowListPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.allowListPath, JSON.stringify({ permanent: this.permanent }, null, 2), "utf-8");
    } catch {
      // best-effort; don't block execution
    }
  }

  endSession(sessionId?: string): void {
    this.sessionAllows.delete(sessionId);
  }

  isAllowed(tool: string, content: GrantSubject, cwd: string, sessionId?: string): boolean {
    const key = identity(tool, content, cwd);
    if (this.sessionAllows.get(sessionId)?.has(JSON.stringify([tool, key, cwd]))) return true;
    return this.permanent.some((entry) =>
      entry.tool === tool && entry.cwd === cwd && entry.key === key &&
      (tool !== "bash" || entry.version === 2) && tool !== "eval",
    );
  }

  rememberSession(tool: string, content: GrantSubject, cwd: string, sessionId?: string): void {
    const keys = this.sessionAllows.get(sessionId) ?? new Set<string>();
    keys.add(JSON.stringify([tool, identity(tool, content, cwd), cwd]));
    this.sessionAllows.set(sessionId, keys);
  }

  /** Record a permanent allow (persisted to disk). */
  rememberPermanent(tool: string, content: GrantSubject, cwd: string): void {
    const entry: AllowEntry = {
      tool,
      version: 2,
      key: identity(tool, content, cwd),
      cwd,
      timestamp: new Date().toISOString(),
    };
    this.permanent = this.permanent.filter(
      (e) => !(e.tool === entry.tool && e.key === entry.key && e.cwd === entry.cwd),
    );
    this.permanent.push(entry);
    this.savePermanent();
  }
}
