import { commandForm, journalFilter, type CommandForm } from "./command-form";
import { forEachChild, parse, type Command, type SyntaxNode } from "unbash";
import { shellWords, simpleCommand } from "../analysis/shell/syntax";
import { analyzeCommand } from "../analysis/shell/analyze";
import { findExecCommands, quoteShellArgument } from "../analysis/shell/shell-words";
import type { DangerAnalysis } from "../types";

const WRAPPERS: Record<string, true> = {
  sudo: true, doas: true, su: true, runuser: true, chroot: true, nsenter: true, unshare: true,
  env: true, command: true, builtin: true, exec: true, eval: true, source: true, trap: true, fc: true,
  xargs: true, parallel: true, timeout: true, time: true, nice: true, nohup: true, setsid: true,
  "-exec": true, "-execdir": true, "-ok": true, "-okdir": true,
  watch: true, busybox: true, ssh: true, sshpass: true, "ssh-agent": true,
  sh: true, bash: true, rbash: true, dash: true, ash: true, zsh: true, mksh: true,
  csh: true, tcsh: true, fish: true, pwsh: true, powershell: true,
  nodejs: true, bun: true, deno: true, ruby: true, perl: true, php: true, lua: true,
  tclsh: true, expect: true, osascript: true,
};

function program(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1).toLowerCase().replace(/\.exe$/, "");
}

// Accept only literal words and whole-word quotes. Never guess what an
// expansion, escape, or concatenated quote would pass to the next shell.
function staticWords(command: string): string[] | undefined {
  if (/[^\w@%+:,./= '"\t-]/.test(command)) return;
  const words = shellWords(command);
  if (!words || !/^(?:\/(?:[\w.+-]+\/)*)?\w[\w.+-]*$/.test(words[0])) return;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (!/['"]/.test(word)) continue;
    if (!/^(?:'[^']*'|"[^"]*")$/.test(word)) return;
    words[i] = word.slice(1, -1);
  }
  return words;
}

function directCommand(words: string[]): boolean {
  for (const word of words) {
    const name = program(word);
    if (WRAPPERS[name] === true || /^(?:python|pypy|node|ksh)[\d.]*$/.test(name)) return false;
  }
  return true;
}

/** Accept a list only inside one literal SSH argument or a quoted stdin script.
 * Never treat operators in the local shell as part of the remote payload. */
function remoteScript(command: string): { connection: string[]; source: string } | undefined {
  const node = simpleCommand(command);
  if (!node?.name || program(node.name.text) !== "ssh" || node.prefix.length) return;
  const last = node.suffix.at(-1);
  if (!last) return;
  const input = last.type === "HereDoc" ? last : undefined;
  const payload = input ? node.suffix.at(-2) : last;
  if (payload?.type !== "Word" || !/^'[^']*'$/.test(payload.text)) return;
  const connection = staticWords(command.slice(0, payload.pos).trimEnd());
  if (!connection) return;
  if (!input) return { connection, source: payload.value };
  if (input.operator !== "<<" || input.descriptor || !input.delimiter?.quoted || !input.closing ||
      !/^bash -s(?:e)?$/.test(payload.value) || command.slice(input.closing.end).trim()) return;
  return { connection, source: input.body.text };
}

// A later name or relative path must not acquire a different meaning in the script.
const STATE_CHANGES: Record<string, true> = {
  cd: true, pushd: true, popd: true, alias: true, unalias: true, hash: true, shopt: true, enable: true,
  declare: true, typeset: true, export: true, unset: true, read: true, readarray: true, mapfile: true,
  local: true, readonly: true, bind: true, let: true,
};

function staticRemoteList(source: string, destination: string): Inspection | undefined {
  if (/[^\w@%+:,./= '"\t\n;&|-]/.test(source)) return;
  const commands: Command[] = [];
  try {
    const script = parse(source);
    if (script.errors?.length || !script.commands.length) return;
    for (const statement of script.commands) {
      if (statement.background) return;
      const chain = statement.command;
      for (const part of chain.type === "AndOr" ? chain.commands : [chain]) {
        if (part.type === "Pipeline" && part.prefixes.length) return;
        for (const node of part.type === "Pipeline" ? part.commands : [part]) {
          if (node.type !== "Command") return;
          const step = source.slice(node.pos, node.end);
          const words = staticWords(step);
          if (!words || STATE_CHANGES[program(words[0])] === true) return;
          if (!directCommand(words) && !journalFilter.test(step)) return;
          if (words[0] === "set" && !/^set -(?:e|eu|euo pipefail|o pipefail)$/.test(words.join(" "))) return;
          commands.push(node);
        }
      }
    }
    return shape(source, commands, destination);
  } catch {
    return;
  }
}

export interface CommandEvidence {
  scope: string;
  form: CommandForm;
  operationForms?: readonly CommandForm[];
  operations?: readonly string[];
  operationScopes?: readonly string[];
  prefixSteps?: number;
}

type Inspection = Partial<CommandEvidence> & { critical?: DangerAnalysis };

/** Parse the local command once. The full source, not these labels, is the
 * evidence. Scan nested commands for mandatory risks even when reuse is disabled. */
function invocations(source: string): Command[] | undefined {
  if (!source.trim() || source.length > 128_000) return;
  const commands: Command[] = [];
  let complete = true;
  function visit(node: SyntaxNode): void {
    if (!complete) return;
    if ((node.type === "Script" && (node.errors?.length || node.source !== undefined)) ||
        (node.type === "CommandExpansion" && !node.script)) {
      complete = false;
      return;
    }
    if (node.type === "Command") {
      if (commands.length >= 64) {
        complete = false;
        return;
      }
      commands.push(node);
    }
    forEachChild(node, visit);
  }
  try {
    visit(parse(source));
  } catch {
    return;
  }
  if (complete && commands.length) return commands;
}

function staticSetup(node: Command): boolean {
  const [first, second] = node.suffix;
  if (node.prefix.length || first?.type !== "Word") return false;
  if (node.name?.text === "set") {
    return node.suffix.length === 1 ? /^-eu?$/.test(first.text)
      : node.suffix.length === 2 && /^-(?:e|eu)?o$/.test(first.text)
        && second.type === "Word" && second.text === "pipefail";
  }
  if (node.name?.text !== "echo" || /^-[neE]+$/.test(first.value)) return false;
  return node.suffix.every(arg => arg.type === "Word" &&
    /^(?:[\w@%+:,./-]+|'[^'\\\r\n]+'|"[^"$`\\\r\n]+")$/.test(arg.text));
}

// Check only the gaps between AST nodes. Operators inside a quoted label
// are data, while pipelines, wrappers and nested commands stop the prefix.
function setupLength(source: string, commands: Command[]): number {
  if (!/^[ \t\n]*$/.test(source.slice(0, commands[0].pos))) return 0;
  for (let i = 0; i < commands.length; i++) {
    const node = commands[i];
    if (!staticSetup(node)) return i;
    const next = commands[i + 1];
    if (!next) return 0;
    if (!/^[ \t]*(?:;|&&|\n)[ \t\n]*$/.test(source.slice(node.end, next.pos))) return i;
  }
  return 0;
}

// Render a canonical key from executable names and the actual gaps between AST
// nodes. The grammar excludes spaces and operators in names. Never store args.
function shape(source: string, commands: Command[], destination?: string): Inspection | undefined {
  if (!commands.length || commands.length > 64 || source.slice(0, commands[0].pos).trim() ||
      !/^\s*;?\s*$/.test(source.slice(commands.at(-1)!.end))) return;
  const operations: string[] = [];
  const separators: string[] = [];
  for (const [i, node] of commands.entries()) {
    if (!node.name || node.prefix.length || node.suffix.some(arg => arg.type !== "Word" ||
        /^~|[$`\\{}]/.test(arg.text) || arg.parts?.some(part => part.type === "Glob"))) return;
    if (i) {
      const gap = source.slice(commands[i - 1].end, node.pos);
      const op = gap.trim() || (gap.includes("\n") ? ";" : "");
      if (![";", "&&", "||", "|"].includes(op)) return;
      separators.push(op);
    }
    operations.push(node.name.text);
  }
  // If cd fails, a subsequent list or fallback could still run in the original directory.
  if (operations[0] === "cd" && separators.some(op => op !== "&&" && op !== "|")) return;
  const prefixSteps = destination ? 0 : setupLength(source, commands);
  const key = (name: string) => destination ? `${destination} :: ${name}` : name;
  const scope = key(operations.map((name, i) => i ? `${separators[i - 1]} ${name}` : name).join(" "));
  if (!validScope(scope)) return;
  const steps = commands.map(node => source.slice(node.pos, node.end));
  const form = commandForm(scope, steps);
  if (operations.length === 1) return { scope, form };
  const result: Inspection = { scope, operations, form };
  if (prefixSteps) result.prefixSteps = prefixSteps;
  // Only flat lists may combine independent grants. A pipeline, conditional
  // or state change needs a single grant for the complete ordered workflow.
  if (separators.every(op => op === ";") &&
      operations.slice(prefixSteps).every(name => !["cd", "set"].includes(program(name)))) {
    result.operationScopes = operations.map((name, i) => key(i < prefixSteps ? operations[prefixSteps] : name));
    result.operationForms = result.operationScopes.map((stepScope, i) =>
      commandForm(stepScope, [steps[Math.max(i, prefixSteps)]]));
  }
  return result;
}

/** A scope only selects candidates. Mandatory checks run before model matching. */
export function inspectCommand(command: string, cwd?: string, sessionRoot?: string): Inspection | undefined {
  const commands = invocations(command);
  if (!commands) return;
  let remote: Inspection | undefined;
  let eligible = true;
  for (const node of commands) {
    const name = node.name?.value ?? "assignment";
    const executable = program(name);
    const last = node.suffix.at(-1);
    const end = last?.type === "HereDoc" ? last.closing?.end ?? node.end : node.end;
    const source = command.slice(node.pos, end);
    if (executable === "ssh") {
      const ssh = inspectSsh(source);
      if (ssh?.critical) return ssh;
      // Mixed local/remote chains have two execution contexts. Still scan
      // the remaining commands for mandatory operations before declining reuse.
      if (!ssh?.scope || commands.length !== 1 || last?.type === "HereDoc") eligible = false;
      remote = ssh;
      continue;
    }
    if (executable === "cd" && (node !== commands[0] || !/^\s*cd\s+/.test(command) ||
        !/^\s*&&/.test(command.slice(end)))) eligible = false;
    const args = node.args.map(arg => arg.type === "Word" ? arg.value : arg.text);
    if (executable === "find") {
      for (const nested of findExecCommands(args)) {
        eligible = false;
        if (program(nested.args[0]) === "ssh") {
          const ssh = inspectSsh(["ssh", ...nested.args.slice(1).map(quoteShellArgument)].join(" "));
          if (ssh?.critical) return ssh;
        }
      }
    }
    // Shell fragments such as re'bo'ot form a single argument. Recheck decoded
    // words without losing the original redirects reviewed by the main gate.
    const decoded = node.name && (name !== node.name.text || node.args.some((arg, i) => arg.text !== args[i]));
    if (decoded || commands.length > 1) {
      const text = decoded ? [name, ...args].map(quoteShellArgument).join(" ") : source;
      const risk = analyzeCommand(text, cwd, sessionRoot);
      if (risk.requiresUserApproval) return { critical: risk };
    }
    if (/^(?:python|pypy|node|ksh)[\d.]*$/.test(executable)) eligible = false;
    if (executable === "set" && !staticSetup(node)) eligible = false;
    if (node.name && (!/^(?:\/(?:[\w.+-]+\/)*)?\w[\w.+-]*$/.test(node.name.text) ||
        WRAPPERS[executable] === true || (STATE_CHANGES[executable] === true && executable !== "cd"))) {
      // A computed launcher or an opaque wrapper could change the SSH destination.
      eligible = false;
    }
  }
  if (!eligible) return;
  if (remote) {
    if (command.slice(0, commands[0].pos).trim() || command.slice(commands[0].end).trim()) return;
    return remote;
  }
  return shape(command, commands);
}

function sshTargetEnd(words: string[]): number | undefined {
  let i = 1;
  let port = false;
  let login = false;
  while (words[i]?.startsWith("-")) {
    const option = words[i++];
    const value = option.slice(2) || words[i++];
    if (!value) return;
    if (option.startsWith("-p")) {
      if (port || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) return;
      port = true;
    } else if (option.startsWith("-l")) {
      if (login || !/^\w[\w.-]*$/.test(value)) return;
      login = true;
    } else return;
  }
  const target = words[i++];
  if (!target || !/^(?:\w[\w.-]*@)?\w[\w.-]*$/.test(target) || (login && target.includes("@"))) return;
  return i;
}

/** Stored scopes never include a remote payload or local arguments. */
export function validScope(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  const parts = value.split(" :: ");
  if (parts.length > 2) return false;
  const words = staticWords(parts[0]);
  if (words && words.join(" ") === parts[0] && program(words[0]) === "ssh") {
    if (sshTargetEnd(words) !== words.length) return false;
    if (parts.length === 1) return true; // Legacy host-only scopes remain listable/revocable.
  } else if (parts.length !== 1) return false;
  const tokens = parts.at(-1)!.split(" ");
  return tokens.length <= 127 && tokens.length % 2 === 1 && tokens.every((word, i) => {
    if (i % 2) return [";", "&&", "||", "|"].includes(word);
    if (!/^(?:\/(?:[\w.+-]+\/)*)?\w[\w.+-]*$/.test(word)) return false;
    const executable = program(word);
    return WRAPPERS[executable] !== true &&
      (STATE_CHANGES[executable] !== true || executable === "cd");
  });
}

function inspectSsh(command: string): Inspection | undefined {
  const simple = staticWords(command);
  const script = !simple && command.includes("'") ? remoteScript(command) : undefined;
  const words = simple ?? script?.connection;
  if (!words || program(words[0]) !== "ssh") return;
  const i = sshTargetEnd(words);
  if (i === undefined || (script ? i !== words.length : !words[i])) return;

  // SSH joins its remaining arguments with spaces and the remote shell parses them again.
  const source = script?.source ?? (i === words.length - 1 ? words[i] : words.slice(i).join(" "));
  const remote = script ? undefined : staticWords(source);
  if (!script && !remote) return;
  // A local workspace or temp directory says nothing about the remote machine.
  const risk = analyzeCommand(source, "/", "", "remote");
  if (risk.requiresUserApproval) return { critical: risk };
  const scope = words.slice(0, i).join(" ");
  return staticRemoteList(source, scope);
}
