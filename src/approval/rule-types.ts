import type { CommandForm } from "./command-form";

export type PersistentLevel = "project" | "global";

export function cleanRule(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
  return value.trim() || undefined;
}

/** Operator-facing note and identity. Never sent to the reviewer. */
export interface Rule {
  readonly id: string;
  readonly text: string;
  readonly scope: string;
}

export interface ManagedRule {
  rule: Rule;
  /** Absent only on inactive legacy records. Never sent to the model. */
  forms?: readonly CommandForm[];
  /** Optional label for grouping related reads in the local list. */
  family?: string;
  level: "session" | PersistentLevel;
  model: string;
  /** Canonical project root, absent for global rules and out-of-project calls. */
  project?: string;
  /** Effective command directory for session rules only. */
  cwd?: string;
  /** Exact workspace-relative directory, also retained across global promotion. */
  directory?: string;
  /** Immutable identity even if a profile is deleted and numbering restarts. */
  generation?: string;
  uses: number;
  lastUsed?: number;
}

/** Grouping changes presentation, not the identity or lifetime of any permission. */
export function ruleFamilies(entries: readonly ManagedRule[]): ManagedRule[][] {
  return Array.from(Map.groupBy(entries, ({ family, project, cwd, level, model, directory, rule }) =>
    family ? JSON.stringify([level, project, cwd, directory, model, rule.scope, family]) : rule.id).values());
}

export interface Suggestion extends Activity {
  key: string;
  level: PersistentLevel;
  count: number;
  sessions: number;
  projects: number;
}

export interface Activity {
  project: string;
  scope: string;
  model: string;
  activity: string;
}
