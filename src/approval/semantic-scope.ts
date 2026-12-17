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

function staticRemoteList(source: string): string[] | undefined {
  if (/[^\w@%+:,./= '"\t\n;&|-]/.test(source)) return;
  const operations: string[] = [];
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
          const words = staticWords(source.slice(node.pos, node.end));
          if (!words || !directCommand(words) || STATE_CHANGES[program(words[0])] === true) return;
          if (words[0] === "set" && !/^set -(?:e|eu|euo pipefail|o pipefail)$/.test(words.join(" "))) return;
          operations.push(words[0]);
        }
      }
    }
    return operations;
  } catch {
    return;
  }
}

interface Inspection {
  scope?: string;
  /** Leading local steps skipped only when choosing the primary scope. */
  prefixSteps?: number;
  operations?: string[];
  operationScopes?: string[];
  sessionOnly?: boolean;
  critical?: DangerAnalysis;
}

/** Parse the local command once. The full source, not these labels, is the
 * evidence. Repeated executables and commands inside loops retain their slots. */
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

/** A scope only selects candidates. Mandatory checks run before model matching. */
export function inspectCommand(command: string, cwd?: string, sessionRoot?: string): Inspection | undefined {
  const commands = invocations(command);
  if (!commands) return;
  const operations: string[] = [];
  let destination: string | undefined;
  let local = false;
  let changesDirectory = false;
  let sessionOnly = false;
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
      if (!ssh?.scope || (destination && destination !== ssh.scope)) eligible = false;
      else destination = ssh.scope;
      if (last?.type === "HereDoc" && commands.length !== 1) eligible = false;
      if (ssh?.operations) operations.push(...ssh.operations);
      else operations.push(name);
      continue;
    }
    local = true;
    if (executable === "cd") {
      changesDirectory = true;
      // Only a leading, conditional cd is reflected in the revalidated effective cwd.
      if (node !== commands[0] || !/^\s*cd\s+/.test(command) || !/^\s*&&/.test(command.slice(end))) sessionOnly = true;
    }
    operations.push(name);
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
    if (executable === "systemctl" && args.some(arg => /[$`]/.test(arg))) eligible = false;
    if (node.name && (!/^(?:\/(?:[\w.+-]+\/)*)?\w[\w.+-]*$/.test(node.name.text) ||
        WRAPPERS[executable] === true || (STATE_CHANGES[executable] === true && executable !== "cd"))) {
      // A computed launcher or an opaque wrapper could change the SSH destination.
      eligible = false;
    }
  }
  if (!eligible || operations.length > 64) return;
  if (operations.length === 1) return { scope: destination ?? operations[0] };
  const prefixSteps = destination ? 0 : setupLength(command, commands);
  const scope = destination ?? operations[prefixSteps];
  const result: Inspection = { scope, operations };
  if (prefixSteps) result.prefixSteps = prefixSteps;
  // A change of directory or a local/remote boundary needs one workflow grant.
  if (changesDirectory || (local && destination)) result.sessionOnly = sessionOnly;
  else result.operationScopes = destination ? operations.map(() => scope) : operations;
  return result;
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
  const words = staticWords(value);
  if (!words || words.join(" ") !== value) return false;
  if (program(words[0]) === "ssh") return sshTargetEnd(words) === words.length;
  const executable = program(words[0]);
  return words.length === 1 && WRAPPERS[executable] !== true &&
    (STATE_CHANGES[executable] !== true || executable === "cd");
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
  if (remote) return directCommand(remote) ? { scope } : undefined;
  const operations = staticRemoteList(source);
  if (operations) return { scope, operations };
}
