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

/** A grouping hint, never evidence of permission. Only read/inspect are interchangeable without review. */
export function readFamily(activity: string): string | undefined {
  if (!validActivity(activity) || !/^(?:read|inspect|view|show|list|get|describe|check|query|search|tail)-/.test(activity) ||
      /-(?:and|then|or)-/.test(activity)) return;
  return activity.replace(/^inspect-/, "read-");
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
  // Only observed slugs with a different family need to survive a merge.
  aliases?: string[];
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
      Object.keys(value).some(key => !["scope", "model", "activity", "projects", "hiddenUntil", "aliases"].includes(key))) return false;
  if (value.aliases !== undefined && (!readFamily(value.activity) || !Array.isArray(value.aliases) ||
      !value.aliases.length || !value.aliases.every(readFamily))) return false;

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

function matches(group: Group, activity: string, family = readFamily(activity)): boolean {
  return group.activity === activity || !!family &&
    (readFamily(group.activity) === family || !!group.aliases?.some(label => readFamily(label) === family));
}

function preserveSuppression(target: { hiddenUntil?: Suppression }, until?: Suppression): void {
  if (until === "forever" || (until !== undefined && target.hiddenUntil !== "forever" && until > (target.hiddenUntil ?? 0))) {
    target.hiddenUntil = until;
  }
}

function merge(target: Group, source: Group): void {
  preserveSuppression(target, source.hiddenUntil);
  if (!matches(target, source.activity)) (target.aliases ??= []).push(source.activity);
  if (source.aliases) for (const label of source.aliases) (target.aliases ??= []).push(label);
  for (const [id, project] of Object.entries(source.projects)) {
    const local = target.projects[id];
    if (!local) {
      target.projects[id] = project;
      continue;
    }
    preserveSuppression(local, project.hiddenUntil);
    if (project.projectAccepted) local.projectAccepted = true;
    for (const [session, count] of Object.entries(project.sessions)) {
      local.sessions[session] = (local.sessions[session] ?? 0) + count;
    }
  }
}

function historyFile(raw: unknown): History {
  if (raw === undefined) return { version: 1, groups: [] };
  if (!object(raw) || raw.version !== 1 || Object.keys(raw).length !== 2 || !Array.isArray(raw.groups) ||
      !raw.groups.every(validGroup)) throw new Error("Invalid rule history");
  const seen = new Set<string>();
  const families = new Map<string, Group>();
  for (const group of raw.groups) {
    const { scope, model, activity } = group;
    const identity = JSON.stringify([scope, model, activity]);
    if (seen.has(identity)) throw new Error("Duplicate activity in rule history");
    seen.add(identity);
    const family = readFamily(activity);
    const key = family && family !== activity ? JSON.stringify([scope, model, family]) : identity;
    const previous = families.get(key);
    if (previous) {
      // Pool old read/inspect pairs in memory, retaining the most recent position.
      merge(previous, group);
      if (!validGroup(previous)) throw new Error("Rule history count overflow");
      families.delete(key);
    }
    families.set(key, previous ?? group);
  }
  const groups = Array.from(families.values());
  for (const group of groups) {
    if (!group.aliases) continue;
    for (const label of group.aliases) {
      const key = JSON.stringify([group.scope, group.model, readFamily(label)]);
      if (families.has(key)) throw new Error("Duplicate alias in rule history");
      families.set(key, group);
    }
  }
  return { version: 1, groups };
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

  record(input: Activity, sessionId: string, equivalentActivities?: readonly string[]): string {
    const { project, scope, model, activity } = input;
    if (!validProject(project) || !validScope(scope) || likelyCredential(scope) || !validModel(model) ||
        !validActivity(activity) || typeof sessionId !== "string" || !sessionId.trim()) {
      throw new Error("Invalid rule activity");
    }
    const projectId = hash(project);
    const session = hash(sessionId);
    const family = readFamily(activity);
    const confirmed = family && Array.isArray(equivalentActivities) ? equivalentActivities : undefined;
    let canonical = activity;
    updateJson(this.file, raw => {
      const data = historyFile(raw);
      let group: Group | undefined;
      for (let i = data.groups.length - 1; i >= 0; i--) {
        const candidate = data.groups[i];
        if (candidate.scope !== scope || candidate.model !== model) continue;
        if (!matches(candidate, activity, family)) {
          if (!confirmed || !readFamily(candidate.activity)) continue;
          if (!confirmed.includes(candidate.activity) && !candidate.aliases?.some(label => confirmed.includes(label))) continue;
        }
        data.groups.splice(i, 1);
        if (group) merge(group, candidate);
        else group = candidate;
      }
      group ??= { scope, model, activity, projects: {} };
      if (!matches(group, activity, family)) (group.aliases ??= []).push(activity);
      canonical = group.activity;
      const local: Project = group.projects[projectId] ??= { sessions: {} };
      local.sessions[session] = (local.sessions[session] ?? 0) + 1;
      if (!validGroup(group)) throw new Error("Rule history count overflow");
      // Recording moves the group to the most recent end without storing event timestamps.
      data.groups.push(group);
      return data;
    });
    return canonical;
  }

  suggestion({ project, scope, model, activity }: Activity): Suggestion | undefined {
    if (!validProject(project) || !validModel(model) || !validActivity(activity)) return;
    const { groups } = historyFile(readJson(this.file));
    const family = readFamily(activity);
    const group = groups.find(g => g.scope === scope && g.model === model && matches(g, activity, family));
    return group && eligible(group, project, hash(project), this.now());
  }

  activities(scope: string, model: string, project?: string): string[] {
    const { groups } = historyFile(readJson(this.file));
    const labels: string[] = [];
    const projectId = project && hash(project);
    for (let i = groups.length - 1; i >= 0 && labels.length < 8; i--) {
      const group = groups[i];
      if (group.scope === scope && group.model === model && (!projectId || group.projects[projectId])) labels.push(group.activity);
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
