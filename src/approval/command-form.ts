import { createHash } from "node:crypto";
import type { I18n } from "../i18n";

/** One complete alternative. The digest includes scope, step order and fixed arguments.
 * Only one explicitly recognized argument may vary per alternative. */
export type CommandForm = {
  readonly key: string;
  /** Optional local display only. Never copy arbitrary arguments or URLs here. */
  readonly target?: string;
  readonly keyword?: true;
  readonly limit?: { readonly option: "--tail" | "--max-time" | "--lines"; readonly max: number };
};

// This filter is a data argument, even when its value happens to be "timeout" or "ssh".
// Keep the service and line count fixed and exclude every regex metacharacter.
export const journalFilter = /^journalctl -u ([A-Za-z0-9_][A-Za-z0-9_.-]*) --grep [A-Za-z][A-Za-z0-9]{0,31} -n ([1-9]\d{0,5})$/;

function displayName(value: string): string | undefined {
  if (!/^\w[\w.-]{0,62}$/.test(value) || /token|secret|password|credential|^(?:sk-|gh[pousr]_|github_pat_|akia)/i.test(value)) return;
  return value;
}

function variable(command: string) {
  // Match the entire invocation. Unknown, repeated and conflicting flags stay fixed.
  const filter = journalFilter.exec(command);
  if (filter) return { option: "--grep" as const, fixed: [filter[1], filter[2]] };
  const logs = /^docker logs (?:--tail|-n) ([1-9]\d{0,5}) (\w[\w.-]*)$/.exec(command);
  const after = /^docker logs (\w[\w.-]*) (?:--tail|-n) ([1-9]\d{0,5})$/.exec(command);
  if (logs) return { option: "--tail" as const, max: Number(logs[1]), fixed: logs[2] };
  if (after) return { option: "--tail" as const, max: Number(after[2]), fixed: after[1] };
  const lines = /^journalctl (?:-n |--lines=)([1-9]\d{0,5})$/.exec(command);
  if (lines) return { option: "--lines" as const, max: Number(lines[1]), fixed: "" };
  const timeout = /^curl -q (?:--max-time|-m) ([1-9]\d{0,5}) (https:\/\/[\w.-]+\/[\w./-]*)$/.exec(command);
  if (timeout) return { option: "--max-time" as const, max: Number(timeout[1]), fixed: timeout[2] };
}

export function commandForm(scope: string, commands: readonly string[]): CommandForm {
  const parts = commands.map(variable);
  const index = parts.findIndex(Boolean);
  const slot = index < 0 || parts.slice(index + 1).some(Boolean) ? undefined : parts[index];
  const fixed = commands.map((cmd, i) => slot && i === index ? [slot.option, slot.fixed] : cmd);
  const key = createHash("sha256").update(JSON.stringify([scope, fixed])).digest("hex");
  if (slot?.option === "--grep") return { key, keyword: true, target: displayName(slot.fixed[0]) };
  if (slot?.option === "--tail") return { key, limit: { option: slot.option, max: slot.max }, target: displayName(slot.fixed) };
  return slot ? { key, limit: { option: slot.option, max: slot.max } } : { key };
}

export function validForms(value: unknown): value is CommandForm[] {
  if (!Array.isArray(value) || !value.length) return false;
  const keys = new Set<string>();
  for (const form of value) {
    if (!form || Array.isArray(form) || typeof form !== "object" || typeof form.key !== "string" ||
        !/^[a-f0-9]{64}$/.test(form.key) || keys.has(form.key) ||
        Object.keys(form).some(k => k !== "key" && k !== "limit" && k !== "keyword" && k !== "target")) return false;
    if (form.target !== undefined && (typeof form.target !== "string" || displayName(form.target) !== form.target ||
        (!form.keyword && form.limit?.option !== "--tail"))) return false;
    keys.add(form.key);
    if (form.keyword !== undefined && (form.keyword !== true || form.limit !== undefined)) return false;
    const limit = form.limit;
    if (limit !== undefined && (!limit || !["--tail", "--lines", "--max-time"].includes(limit.option) ||
        !Number.isSafeInteger(limit.max) || limit.max < 1 || limit.max > 999999 || Object.keys(limit).length !== 2)) return false;
  }
  return true;
}

export function covers(forms: readonly CommandForm[], request: CommandForm): boolean {
  return forms.some(form => form.key === request.key && form.keyword === request.keyword && form.limit?.option === request.limit?.option &&
    (form.limit?.max ?? 0) >= (request.limit?.max ?? 0));
}

export function describeForms(t: I18n, forms: readonly CommandForm[]): string {
  return forms.map(({ key, limit, keyword, target }) => {
    const operation = target ? (keyword ? "journalctl -u " : "docker logs ") + target : "#" + key.slice(0, 10);
    return operation + " · " + (keyword ? t.formKeyword : limit ? t.formRange(limit.option, limit.max) : t.formFixed);
  }).join("\n");
}
