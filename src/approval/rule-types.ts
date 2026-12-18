import type { CommandForm } from "./command-form";

export type PersistentLevel = "project" | "global";

export function cleanRule(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
  return value.trim() || undefined;
}

/** Only these fields go to the reviewer. */
export interface Rule {
  readonly id: string;
  readonly text: string;
  readonly scope: string;
}

export interface ManagedRule {
  rule: Rule;
  /** Absent only on inactive legacy records. Never sent to the model. */
  forms?: readonly CommandForm[];
  /** A read-only family is a display and packing hint, never a grant. */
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
export function familyKey({ family, project, cwd, level, model, directory, rule }: ManagedRule): string {
  return family ? JSON.stringify([level, project, cwd, directory, model, rule.scope, family]) : rule.id;
}

export function ruleFamilies(entries: readonly ManagedRule[]): ManagedRule[][] {
  const families = new Map<string, ManagedRule[]>();
  for (const entry of entries) {
    const key = familyKey(entry);
    const members = families.get(key);
    if (members) members.push(entry);
    else families.set(key, [entry]);
  }
  return [...families.values()];
}

export interface Suggestion {
  key: string;
  level: PersistentLevel;
  project: string;
  scope: string;
  model: string;
  activity: string;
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
