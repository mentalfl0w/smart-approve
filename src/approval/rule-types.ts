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
  level: "session" | PersistentLevel;
  model: string;
  /** Canonical project root, absent for global rules and out-of-project calls. */
  project?: string;
  /** Effective command directory for session rules only. */
  cwd?: string;
  uses: number;
  lastUsed?: number;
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
