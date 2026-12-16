import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { readJson, updateJson } from "../runtime/json-file";
import { validSelector } from "../runtime/config";
import { validScope } from "./semantic-scope";
import type { Activity, PersistentLevel, Suggestion } from "./rule-types";

const LATER_MS = 30 * 24 * 60 * 60 * 1000;
const HASH = /^[a-f0-9]{64}$/;
const TOKEN_PREFIX = /(?:^|[-_./ @]| -l)(?:sk[-_]|gh[pousr]_|github[-_]pat[-_]|xox[baprs]-|akia[\da-z]{16})/i;
const SENSITIVE_WORDS = /bearer|password|passwd|passphrase|token|secret|credential|(?:api|private|access)[-_]?key/i;

function likelyCredential(value: string): boolean {
  return TOKEN_PREFIX.test(value) || SENSITIVE_WORDS.test(value);
}

/** The reviewer supplies a generic activity, never a command or an example argument. */
export function validActivity(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && /^[a-z]+(?:-[a-z]+){1,5}$/.test(value) &&
    !likelyCredential(value) && !/[a-z]{24}/.test(value);
}

function validModel(model: unknown): model is string {
  return typeof model === "string" && validSelector(model) && !TOKEN_PREFIX.test(model) &&
    !/[\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(model);
}

function validProject(project: unknown): project is string {
  return typeof project === "string" && isAbsolute(project) && !project.includes("\0") && resolve(project) === project;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

type Suppression = number | "forever";

interface Project {
  // One counter per distinct session, not a list of approvals.
  sessions: Record<string, number>;
  hiddenUntil?: Suppression;
  projectAccepted?: true;
}

interface Group extends Omit<Activity, "project"> {
  projects: Record<string, Project>;
  hiddenUntil?: Suppression;
}

interface History {
  version: 1;
  groups: Group[];
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validSuppression(value: unknown): boolean {
  return value === undefined || value === "forever" ||
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function validGroup(value: unknown): value is Group {
  if (!object(value) || !validScope(value.scope) || likelyCredential(value.scope) || !validModel(value.model) ||
      !validActivity(value.activity) || !validSuppression(value.hiddenUntil) || !object(value.projects) ||
      Object.keys(value).some(key => !["scope", "model", "activity", "projects", "hiddenUntil"].includes(key))) return false;

  let total = 0;
  for (const [id, project] of Object.entries(value.projects)) {
    if (!HASH.test(id) || !object(project) || !validSuppression(project.hiddenUntil) ||
        (project.projectAccepted !== undefined && project.projectAccepted !== true) ||
        Object.keys(project).some(key => !["sessions", "hiddenUntil", "projectAccepted"].includes(key)) ||
        !object(project.sessions) || !Object.keys(project.sessions).length) return false;
    for (const [session, count] of Object.entries(project.sessions)) {
      if (!HASH.test(session) || typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) return false;
      total += count;
    }
  }
  return total > 0 && Number.isSafeInteger(total);
}

function historyFile(raw: unknown): History {
  if (raw === undefined) return { version: 1, groups: [] };
  if (!object(raw) || raw.version !== 1 || Object.keys(raw).length !== 2 || !Array.isArray(raw.groups) ||
      !raw.groups.every(validGroup)) throw new Error("Invalid rule history");
  const seen = new Set<string>();
  for (const { scope, model, activity } of raw.groups) {
    const identity = JSON.stringify([scope, model, activity]);
    if (seen.has(identity)) throw new Error("Duplicate activity in rule history");
    seen.add(identity);
  }
  return { version: 1, groups: raw.groups };
}

function eligible(group: Group, project: string, projectId: string, now: number): Suggestion | undefined {
  const local = group.projects[projectId];
  if (!local || group.hiddenUntil === "forever" || (group.hiddenUntil ?? 0) > now ||
      local.hiddenUntil === "forever" || (local.hiddenUntil ?? 0) > now) return;

  const roots = Object.values(group.projects);
  const sessions = new Set<string>();
  let count = 0;
  // With three non-empty projects, an eligible project implies at least five approvals overall.
  const global = roots.length >= 3;
  if (!global && local.projectAccepted) return;
  for (const root of global ? roots : [local]) {
    for (const [session, approvals] of Object.entries(root.sessions)) {
      count += approvals;
      sessions.add(session);
    }
  }
  if (global ? count < 5 : count < 3 || sessions.size < 2) return;

  const level: PersistentLevel = global ? "global" : "project";
  const { scope, model, activity } = group;
  const snapshot = { project, scope, model, activity, level, count, sessions: sessions.size, projects: global ? roots.length : 1 };
  // An expired snooze is a new offer, even if no approvals arrived during those 30 days.
  return { ...snapshot, key: hash(JSON.stringify([snapshot, group.hiddenUntil, local.hiddenUntil])) };
}

export class RuleHistory {
  constructor(private readonly file: string, private readonly now: () => number = Date.now) {}

  record(input: Activity, sessionId: string): void {
    const { project, scope, model, activity } = input;
    if (!validProject(project) || !validScope(scope) || likelyCredential(scope) || !validModel(model) ||
        !validActivity(activity) || typeof sessionId !== "string" || !sessionId.trim()) {
      throw new Error("Invalid rule activity");
    }
    const projectId = hash(project);
    const session = hash(sessionId);
    updateJson(this.file, raw => {
      const data = historyFile(raw);
      const index = data.groups.findIndex(g => g.scope === scope && g.model === model && g.activity === activity);
      const group: Group = index < 0 ? { scope, model, activity, projects: {} } : data.groups.splice(index, 1)[0];
      const local: Project = group.projects[projectId] ??= { sessions: {} };
      local.sessions[session] = (local.sessions[session] ?? 0) + 1;
      if (!validGroup(group)) throw new Error("Rule history count overflow");
      // Recording moves the group to the most recent end without storing event timestamps.
      data.groups.push(group);
      return data;
    });
  }

  activities(scope: string, model: string): string[] {
    const { groups } = historyFile(readJson(this.file));
    const labels: string[] = [];
    for (let i = groups.length - 1; i >= 0 && labels.length < 8; i--) {
      const group = groups[i];
      if (group.scope === scope && group.model === model) labels.push(group.activity);
    }
    return labels;
  }

  suggestions(project: string, model: string): Suggestion[] {
    if (!validProject(project) || !validModel(model)) return [];
    const { groups } = historyFile(readJson(this.file));
    const projectId = hash(project);
    const now = this.now();
    const results: Suggestion[] = [];
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i];
      if (group.model !== model) continue;
      const offer = eligible(group, project, projectId, now);
      if (offer) results.push(offer);
    }
    return results;
  }

  dismiss(
    suggestion: Suggestion, action: "later" | "never" | "accepted", level: PersistentLevel = suggestion.level,
  ): void {
    const { project, scope, model, activity } = suggestion;
    if (!validProject(project) || !["later", "never", "accepted"].includes(action) ||
        (level !== "project" && level !== "global") || (action !== "accepted" && level !== suggestion.level)) {
      throw new Error("Invalid suggestion action");
    }
    const projectId = hash(project);
    updateJson(this.file, raw => {
      const data = historyFile(raw);
      const group = data.groups.find(g => g.scope === scope && g.model === model && g.activity === activity);
      const now = this.now();
      const current = group && eligible(group, project, projectId, now);
      if (!group || !current || current.key !== suggestion.key || current.level !== suggestion.level ||
          current.count !== suggestion.count || current.projects !== suggestion.projects || current.sessions !== suggestion.sessions) {
        // A separately saved grant can already have retired the offer. Never dismiss its replacement.
        if (action === "accepted") return data;
        throw new Error("Stale rule suggestion");
      }
      const local = group.projects[projectId];
      // Only accepting a project offer locally leaves room for future global promotion.
      // Local refusals and local grants made from a global offer silence both levels here.
      if (action === "accepted" && level === "project" && current.level === "project") {
        local.projectAccepted = true;
      } else {
        const target = level === "global" ? group : local;
        const until = action === "later" ? now + LATER_MS : "forever";
        if (!validSuppression(until)) throw new Error("Invalid suggestion expiration");
        target.hiddenUntil = until;
      }
      return data;
    });
  }
}
