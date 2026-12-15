import { createHash } from "node:crypto";
import { readJson, updateJson } from "../runtime/json-file";
import { resolveFilesystemPathCandidates } from "../analysis/paths";
import { fileGrantKey, type WriteTarget } from "../analysis/write-scope";
import type { AllowEntry } from "../types";

export type GrantSubject = string | WriteTarget;

function identity(tool: string, content: GrantSubject, cwd: string): string {
  if (typeof content !== "string") return fileGrantKey(content.paths);
  if (tool === "bash" || tool === "eval") {
    return createHash("sha256").update(content).digest("hex");
  }
  return fileGrantKey(resolveFilesystemPathCandidates(content, cwd));
}

function isEntry(value: unknown): value is AllowEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<AllowEntry>;
  return typeof entry.tool === "string" && typeof entry.key === "string" &&
    typeof entry.cwd === "string" && (entry.version === undefined || entry.version === 2) &&
    (entry.timestamp === undefined || typeof entry.timestamp === "string");
}

function grantFile(raw: unknown): { permanent: AllowEntry[] } {
  if (raw === undefined) return { permanent: [] };
  const data = Array.isArray(raw) ? { permanent: raw } : raw;
  if (!data || typeof data !== "object" || !("permanent" in data) ||
      !Array.isArray(data.permanent) || !data.permanent.every(isEntry)) {
    throw new Error("Invalid approval file");
  }
  return { ...data, permanent: data.permanent };
}

export class AllowList {
  private readonly sessionAllows = new Map<string | undefined, Set<string>>();

  constructor(private readonly allowListPath: string) {}

  endSession(sessionId?: string): void {
    this.sessionAllows.delete(sessionId);
  }

  isAllowed(tool: string, content: GrantSubject, cwd: string, sessionId?: string): boolean {
    return this.unapproved(tool, [content], cwd, sessionId).length === 0;
  }

  /** Take one fresh snapshot per batch so a revoked grant stops matching immediately. */
  unapproved<T extends GrantSubject>(tool: string, subjects: readonly T[], cwd: string, sessionId?: string): T[] {
    const session = this.sessionAllows.get(sessionId);
    let permanent: Set<string> | undefined;
    return subjects.filter(subject => {
      const key = identity(tool, subject, cwd);
      if (session?.has(JSON.stringify([tool, key, cwd]))) return false;
      if (tool === "eval") return true;
      permanent ??= this.permanentKeys(tool, cwd);
      return !permanent.has(key);
    });
  }

  private permanentKeys(tool: string, cwd: string): Set<string> {
    const keys = new Set<string>();
    try {
      const { permanent } = grantFile(readJson(this.allowListPath));
      for (const entry of permanent) {
        if (entry.tool === tool && entry.cwd === cwd && (tool !== "bash" || entry.version === 2)) {
          keys.add(entry.key);
        }
      }
    } catch {
      // An invalid or inaccessible file cannot authorize a request.
    }
    return keys;
  }

  rememberSession(tool: string, content: GrantSubject, cwd: string, sessionId?: string): void {
    const keys = this.sessionAllows.get(sessionId) ?? new Set<string>();
    keys.add(JSON.stringify([tool, identity(tool, content, cwd), cwd]));
    this.sessionAllows.set(sessionId, keys);
  }

  /** Save all targets of one human decision together, or none of them. */
  rememberPermanent(tool: string, subjects: readonly GrantSubject[], cwd: string): boolean {
    if (tool === "eval" || !subjects.length) return false;
    const keys = new Set(subjects.map(subject => identity(tool, subject, cwd)));
    const timestamp = new Date().toISOString();
    try {
      updateJson(this.allowListPath, raw => {
        const data = grantFile(raw);
        const permanent = data.permanent.filter(entry =>
          entry.tool !== tool || entry.cwd !== cwd || !keys.has(entry.key),
        );
        for (const key of keys) permanent.push({ tool, version: 2, key, cwd, timestamp });
        return { ...data, permanent };
      });
      return true;
    } catch {
      return false;
    }
  }
}
