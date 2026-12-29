import { createHash } from "node:crypto";
import type { Command, Statement } from "unbash";
import type { I18n } from "../i18n";

/** One complete operation, optionally with one explicitly confirmed variable argument. */
export type CommandForm = {
  /** Only v2 forms were approved for local reuse without a reviewer. */
  readonly version?: 2;
  /** Session-only. Never accepted by the on-disk validator. */
  readonly workflow?: "docker-tail-wc-v1" | "ssh-reads-v1";
  readonly taskRead?: true;
  /** Session-only, never a silent grant after the approving input. */
  readonly preapproved?: true;
  readonly rawCount?: true;
  readonly filteredOutputs?: true;
  readonly reads?: readonly CommandForm[];
  /** Only present inside a turn read. No search term is stored. */
  readonly preview?: { stage: string; max: number };
  /** Requested host timeout, in seconds. Only used by session workflows. */
  readonly hostTimeout?: number;
  readonly words?: readonly string[];
  readonly lines?: number;
  readonly key: string;
  /** Optional local display only. Never copy arbitrary arguments or URLs here. */
  readonly target?: string;
  readonly keyword?: true; // inactive legacy wildcard
  readonly limit?: { readonly option: "--tail" | "--max-time" | "--lines"; readonly max: number };
};

export type WorkflowRange = CommandForm & {
  readonly version: 2;
  readonly workflow: "docker-tail-wc-v1";
  readonly limit: { readonly option: "--tail"; readonly max: number };
};

export type TurnReads = CommandForm & {
  readonly version: 2;
  readonly workflow: "ssh-reads-v1";
  readonly reads: readonly CommandForm[];
};

// This filter is a data argument, even when its value happens to be "timeout" or "ssh".
// Keep the service and line count fixed and exclude every regex metacharacter.
export const journalFilter = /^journalctl -u ([A-Za-z0-9_][A-Za-z0-9_.-]*) --grep ([A-Za-z][A-Za-z0-9]{0,31}) -n ([1-9]\d{0,5})$/;

function displayName(value: string): string | undefined {
  if (!/^\w[\w.-]{0,62}$/.test(value) || /token|secret|password|credential|^(?:sk-|gh[pousr]_|github_pat_|akia)/i.test(value)) return;
  return value;
}

function variable(command: string) {
  // Match the entire invocation. Unknown, repeated and conflicting flags stay fixed.
  const filter = journalFilter.exec(command);
  if (filter) return { option: "--grep" as const, fixed: [filter[1], filter[3]], word: filter[2] };
  const logs = /^docker logs (?:--tail|-n) ([1-9]\d{0,5}) (\w[\w.-]*)$/.exec(command);
  const after = /^docker logs (\w[\w.-]*) (?:--tail|-n) ([1-9]\d{0,5})$/.exec(command);
  if (logs) return { option: "--tail" as const, max: Number(logs[1]), fixed: logs[2] };
  if (after) return { option: "--tail" as const, max: Number(after[2]), fixed: after[1] };
  const lines = /^journalctl (?:-n |--lines=)([1-9]\d{0,5})$/.exec(command);
  if (lines) return { option: "--lines" as const, max: Number(lines[1]), fixed: "" };
  const timeout = /^curl -q (?:--max-time|-m) ([1-9]\d{0,5}) (https:\/\/[\w.-]+\/[\w./-]*)$/.exec(command);
  if (timeout) return { option: "--max-time" as const, max: Number(timeout[1]), fixed: timeout[2] };
}

export function commandForm(scope: string, source: string): CommandForm {
  // Keep the original fixed form even when a workflow range is available separately.
  const slot = variable(source);
  const identity = slot ? [scope, slot.option, slot.fixed] : [scope, source];
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const base = { version: 2 as const, key };
  if (!slot) return base;
  if (slot.option === "--grep") {
    return { ...base, words: [slot.word], lines: Number(slot.fixed[1]), target: displayName(slot.fixed[0]) };
  }
  const target = slot.option === "--tail" ? displayName(slot.fixed) : undefined;
  return { ...base, target, limit: { option: slot.option, max: slot.max } };
}

// A pipeline is one operation. Its source grant cannot be reused by a filter
// on its own, or combined with another grant to raise either limit.
function previewRead(form: CommandForm, suffix: string): CommandForm | undefined {
  const match = /^ \| (grep -i [A-Za-z][A-Za-z0-9]{0,31} \| )?(head|tail) -(?:n )?([1-9]\d{0,5})$/.exec(suffix);
  if (!match) return;
  const fixed = suffix.slice(0, -match[3].length);
  const key = createHash("sha256").update(JSON.stringify(["preview", form.key, fixed])).digest("hex");
  const stage = (match[1] ? "grep -i […] | " : "") + match[2];
  return { ...form, key, preview: { stage, max: Number(match[3]) } };
}

/** Keep each top-level statement intact, including any internal pipes. */
export function sshTurnReads(
  input: string, connection: string, source: string, statements: readonly Statement[],
): TurnReads | undefined {
  if (!connection.startsWith("ssh ") || !statements.length || statements.length > 64 ||
      input !== `${connection} '${source}'`) return;
  const steps = statements.map(({ command }) => source.slice(command.pos, command.end));
  if (steps.join("; ") !== source) return;
  const reads: CommandForm[] = [];
  const seen = new Set<string>();
  for (const { command } of statements) {
    if (command.type !== "Command" && command.type !== "Pipeline") return;
    const first = command.type === "Pipeline" ? command.commands[0] : command;
    const step = source.slice(first.pos, first.end);
    const form = commandForm(connection, step);
    // Reject duplicate sources even if their filters differ.
    if (seen.has(form.key)) return;
    seen.add(form.key);
    if (form.limit?.option === "--lines" || (form.limit?.option === "--tail" && form.target)) {
      const read = command.type === "Pipeline" ? previewRead(form, source.slice(first.end, command.end)) : form;
      if (!read) return;
      reads.push(read);
    } else {
      if (command.type !== "Command") return;
      const stats = /^docker stats --no-stream (\w[\w.-]*)$/.exec(step);
      if (step !== "docker ps" && !(stats && displayName(stats[1]))) return;
      reads.push({ ...form, target: step });
    }
  }
  const workflow = "ssh-reads-v1";
  const identity = [workflow, reads.map(read => read.preview
    ? [read.key, read.limit?.max, read.preview.max] : [read.key, read.limit?.max])];
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return { version: 2, workflow, key, reads };
}

/** Only the parsed --tail argument can vary. Keep identical digits in the
 * host, port, and container as well as the entire local SSH spelling. */
export function dockerLogCountRange(
  scope: string, input: string, connection: string, left: Command,
): WorkflowRange | undefined {
  const [, , count, container] = left.suffix;
  if (count?.type !== "Word" || container?.type !== "Word" ||
      !/^[1-9]\d{0,5}$/.test(count.text) || !/^\w[\w.-]*$/.test(container.text)) return;
  const prefix = connection + " '";
  if (!connection.startsWith("ssh ") ||
      input !== `${prefix}docker logs --tail ${count.text} ${container.text} | wc -l'`) return;
  const start = prefix.length + count.pos;
  const end = prefix.length + count.end;
  if (input.slice(start, end) !== count.text) return;
  const workflow = "docker-tail-wc-v1";
  const identity = [workflow, scope, input.slice(0, start), input.slice(end)];
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return { version: 2, workflow, key, target: displayName(container.text), limit: { option: "--tail", max: Number(count.text) } };
}

export function keywordList(input: string, current: string): string[] | undefined {
  if (input.length > 527 || !/^[a-zA-Z0-9 ]+$/.test(input)) return;
  const words = [...new Set(input.trim().split(/ +/))];
  if (words.length <= 16 && words.includes(current) && words.every(w => /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(w))) {
    return words;
  }
}

/** Old forms remain parseable for listing and revocation only. */
export function confirmed(forms?: readonly CommandForm[]): forms is readonly [CommandForm] {
  return forms?.length === 1 && forms[0].version === 2;
}

export function validForms(value: unknown): value is CommandForm[] {
  if (!Array.isArray(value) || !value.length) return false;
  const keys = new Set<string>();
  for (const form of value) {
    if (!form || Array.isArray(form) || typeof form !== "object" || typeof form.key !== "string" ||
        !/^[a-f0-9]{64}$/.test(form.key) || keys.has(form.key) ||
        (form.version !== undefined && (form.version !== 2 || value.length !== 1 || form.keyword !== undefined)) ||
        Object.keys(form).some(k => k !== "version" && k !== "key" && k !== "limit" && k !== "keyword" && k !== "target")) return false;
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

export function sameOperation(a: CommandForm, b: CommandForm): boolean {
  return a.workflow === b.workflow && a.key === b.key && a.hostTimeout === b.hostTimeout;
}

export function covers(forms: readonly CommandForm[] | undefined, request: CommandForm): boolean {
  if (!confirmed(forms) || request.version !== 2) return false;
  const [form] = forms;
  if (!sameOperation(form, request)) return false;
  if ((form.preview?.max ?? 0) < (request.preview?.max ?? 0)) return false;
  if (request.words) return !!form.words?.includes(request.words[0]);
  return !form.words && form.limit?.option === request.limit?.option &&
    (form.limit?.max ?? 0) >= (request.limit?.max ?? 0);
}

export function describeForms(t: I18n, forms: readonly CommandForm[]): string {
  if (!confirmed(forms)) return t.ruleLegacy;
  const [{ key, limit, words, lines, target, workflow, hostTimeout, reads, preapproved }] = forms;
  const duration = preapproved ? t.preapproved : undefined;
  if (forms[0].taskRead && !preapproved && reads?.length === 1 && reads[0].limit) {
    return t.taskReadForm(reads[0].target!, reads[0].limit.max);
  }
  if (workflow === "ssh-reads-v1" && reads) {
    return t.turnReadsForm(reads.map(read => {
      if (!read.limit) return read.target!;
      const name = read.limit.option === "--lines" ? "journalctl" : "docker logs " + read.target;
      const range = name + " · " + t.formRange(read.limit.option, read.limit.max);
      if (forms[0].rawCount) return range + t.rawCountDisclosure + (forms[0].filteredOutputs ? t.outputConsent : "");
      return read.preview ? range + t.previewRange(read.preview.stage, read.preview.max, read.key.slice(0, 8)) : range;
    }), hostTimeout, duration);
  }
  if (workflow && limit) return t.workflowForm(target ?? "#" + key.slice(0, 10), limit.max, hostTimeout, duration);
  const operation = target ? (words ? "journalctl -u " : "docker logs ") + target : "#" + key.slice(0, 10);
  const range = words ? t.formKeyword(words, lines!) : limit ? t.formRange(limit.option, limit.max) : t.formFixed;
  return operation + " · " + range;
}
