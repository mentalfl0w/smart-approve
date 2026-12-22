import {
  commandForm, dockerLogCountRange, journalFilter, sshTurnReads, type CommandForm, type TurnReads, type WorkflowRange,
} from "./command-form";
import { forEachChild, parse, type Command, type Statement, type SyntaxNode } from "unbash";
import { shellWords, simpleCommand } from "../analysis/shell/syntax";
import { analyzeCommand, SHELL_INTERPRETERS } from "../analysis/shell/analyze";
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

function isLoop(node: SyntaxNode): boolean {
  return node.type === "For" || node.type === "ArithmeticFor" || node.type === "While" || node.type === "Select";
}

// Only a parse hint. Never infer an action from a substring in a command.
export const possibleTaskAction = /docker|journalctl|jcmd|\b(?:sh|bash|dash|ash|ksh|zsh|csh|tcsh|fish|source)\b|(?:^|[\s'"])[.](?=\s)/i;

/** Direct calls and static SSH payloads only. These observations can restrict a call,
 * never verify file contents, recording settings or permission. */
type TaskEvidence = { logLines?: number; restart?: true; script?: true; traceSeconds?: number; oneShot?: true };

/** A repeated command spelling is not a stable grant for a mutation.
 * Inspect decoded commands, including every stage in a local or SSH pipeline. */
function changesState(node: Command, remote = false): boolean {
  const name = program(node.name?.value ?? "");
  const args = node.args.map(arg => arg.type === "Word" ? arg.value : arg.text);
  if (node.redirects.length) return true;
  switch (name) {
    case "rm": case "rmdir": case "unlink": case "shred": case "truncate":
    case "mv": case "cp": case "install": case "tee": case "chmod": case "chown":
    case "scp": case "rsync": case "sftp": case "dd": case "kill": case "pkill":
      return true;
    case "git":
      return args.some(arg => /^(?:push|reset|clean|restore|checkout|rebase|filter-branch|filter-repo|gc|reflog|update-ref|commit|branch|tag|stash|remote|worktree|submodule|notes)$/.test(arg));
    case "curl": case "wget":
      return args.some(arg => /^(-[^-]*[XdFToK]|--(?:request|data|form|upload-file|post|delete-after|output|config|json|body))/.test(arg));
    case "sed": return args.some(arg => /^-i|^--in-place/.test(arg));
    case "docker": case "kubectl": case "gh": case "glab": case "systemctl":
      return args.some(arg => /^(?:apply|create|edit|patch|replace|scale|run|exec|restart|stop|start|kill|push|merge|close|delete|rm|prune|destroy|POST|PUT|PATCH|DELETE)$/.test(arg));
    default:
      return remote && !/^(?:uptime|uname|whoami|hostname|pwd|date|df|free|ps|top|cat|head|tail|ls|stat|wc|grep|rg|awk|sort|uniq|cut|tr|jq|journalctl|echo|printf|set|true|id)$/.test(name);
  }
}

const rawCountPattern = /^docker logs (?:--tail |--tail=|-n )([1-9]\d{0,5}) (\w[\w.-]*)(?: \| wc -l)?$/;

function literalArgs(source: string, node: Command) {
  if (!node.name || node.prefix.length) return;
  const argv = [node.name.text];
  let end = node.name.end;
  for (const arg of node.suffix) {
    if (arg.type !== "Word" || !/^[ \t]+$/.test(source.slice(end, arg.pos))) return;
    const m = /^(?:([\w.-]+)|"([\w.-]+)")$/.exec(source.slice(arg.pos, arg.end));
    if (!m) return;
    argv.push(m[1] ?? m[2]);
    end = arg.end;
  }
  if (end !== node.end) return;
  return argv;
}

function observeCommand(facts: TaskEvidence, source: string, node: Command, loop: boolean, inline = false): void {
  if (!node.name) return;
  const name = program(node.name.value);
  if (SHELL_INTERPRETERS[name] === true) {
    // A literal shell -c payload can be an unrelated command. Inspect one
    // simple level without expanding variables or following opaque launchers.
    const [flag, body] = node.args;
    if (!inline && flag && /^-[a-z]*c$/i.test(flag.text) && body?.type === "Word" && /^(?:'[^']*'|"[^"]*"|[\w./-]+)$/.test(body.text)) {
      const nested = simpleCommand(body.value);
      if (nested?.name && !/[$`\\]/.test(body.value)) {
        observeCommand(facts, body.value, nested, loop, true);
        return;
      }
    }
    facts.script = true;
    return;
  }
  if (name === "source" || name === "." || name.endsWith(".sh")) facts.script = true;
  if (name === "jcmd" || name === "docker") {
    const args = node.args.map(arg => arg.type === "Word" ? arg.value : arg.text);
    const start = args.findIndex(arg => /^JFR\.start(?:\s|$)/i.test(arg));
    if (start >= 0 && (name === "jcmd" ||
        (args.includes("exec") && args.slice(0, start).some(arg => program(arg) === "jcmd")))) {
      const durations = args.slice(start).join(" ").split(/\s+/).filter(arg => arg.startsWith("duration="));
      const seconds = durations.length === 1 && /^duration=([1-9]\d*)s$/.exec(durations[0]);
      facts.traceSeconds = Math.max(facts.traceSeconds ?? 0, seconds ? Number(seconds[1]) : Infinity);
    }
    if (name === "jcmd") return;
    const subcommand = args[0] === "container" || args[0] === "compose" ? args[1] : args[0];
    // Options can precede either the Docker command or a Compose subcommand.
    // Ambiguous positions can restrict a call but never make it reusable.
    const options = subcommand?.startsWith("-");
    if (subcommand === "restart" || (options && args.includes("restart"))) facts.restart = true;
    if (subcommand !== "logs" && !(options && args.includes("logs"))) return;
  } else if (name !== "journalctl") return;
  // Count the source before filtering. Never normalize the executed input or a stored grant.
  const raw = source.slice(node.pos, node.end);
  const argv = name === "docker" ? literalArgs(source, node) : undefined;
  const form = commandForm(name, argv?.join(" ") ?? raw);
  const lines = form.lines ?? form.limit?.max ?? Number(rawCountPattern.exec(raw)?.[1] ?? Infinity);
  facts.logLines = loop ? Infinity : (facts.logLines ?? 0) + lines;
}

// Lookup only. Never turn a normalized spelling into a grant or execution input.
function outputReads(connection: string, source: string, statements: readonly Statement[]) {
  if (statements.length > 64) return;
  const reads: CommandForm[] = [];
  const seen = new Set<string>();
  let end = 0;
  for (const { command } of statements) {
    const nodes = command.type === "Pipeline" ? command.commands : [command];
    if (nodes.length > 3) return;
    let limit = 0;
    for (const [i, node] of nodes.entries()) {
      const gap = source.slice(end, node.pos);
      if (node.type !== "Command" ||
          !(i ? /^[ \t]*\|[ \t]*$/ : end ? /^[ \t]*;[ \t]*$/ : /^$/).test(gap)) return;
      const argv = literalArgs(source, node);
      if (!argv) return;
      end = node.end;
      if (!i) {
        const form = commandForm(connection, argv.join(" "));
        if (form.limit?.option !== "--tail" || !form.target || seen.has(form.key)) return;
        limit = form.limit.max;
        seen.add(form.key);
        reads.push(form);
      } else if (i < nodes.length - 1) {
        if (argv.length !== 3 || argv[0] !== "grep" || argv[1] !== "-i" || !/^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(argv[2])) return;
      } else if (argv[0] === "wc") {
        if (i !== 1 || argv.length !== 2 || argv[1] !== "-l") return;
      } else {
        const preview = /^(?:head|tail) -(?:n )?([1-9]\d{0,5})$/.exec(argv.join(" "));
        if (!preview || Number(preview[1]) > limit) return;
      }
    }
  }
  if (end === source.length && reads.length) return reads;
}

function staticRemoteList(source: string, destination: string, logs: TaskEvidence, input?: string): Inspection | undefined {
  const unsupported = /[^\w@%+:,./= '"\t\n;&|-]/.test(source);
  const checkTask = possibleTaskAction.test(source);
  const excluded = unsupported && !/^\s*(?:for|while|until|select)\b/.test(source);
  if (excluded && !checkTask) return;
  let needsVerifiedContainer = false;
  const commands: Command[] = [];
  try {
    const script = parse(source);
    if (script.errors?.length || !script.commands.length) return;
    // Reuse the parsed payload even if a redirect or a loop prevents a scope.
    if (checkTask) {
      const visit = (node: SyntaxNode, loop: boolean) => {
        if (node.type === "Command") observeCommand(logs, source, node, loop);
        forEachChild(node, child => visit(child, loop || isLoop(node)));
      };
      visit(script, false);
    }
    if (excluded) return;
    if (script.commands.some(statement => isLoop(statement.command))) return { reason: "loop" };
    if (unsupported) return;
    for (const statement of script.commands) {
      if (statement.background) return;
      const chain = statement.command;
      for (const part of chain.type === "AndOr" ? chain.commands : [chain]) {
        if (part.type === "Pipeline" && part.prefixes.length) return;
        for (const node of part.type === "Pipeline" ? part.commands : [part]) {
          if (node.type !== "Command") return;
          if (changesState(node, true)) logs.oneShot = true;
          const step = source.slice(node.pos, node.end);
          const words = staticWords(step);
          if (!words || STATE_CHANGES[program(words[0])] === true) return;
          if (!directCommand(words) && !journalFilter.test(step)) {
            // Only the first step of the exact log-count pipeline may have a
            // container named like a launcher. Defer to the full spelling check.
            if (commands.length || words[0] !== "docker") return;
            needsVerifiedContainer = true;
          }
          if (words[0] === "set" && !/^set -(?:e|eu|euo pipefail|o pipefail)$/.test(words.join(" "))) return;
          commands.push(node);
        }
      }
    }
    const result = shape(source, commands, destination);
    if (input && result?.scope && commands.length === 2 && script.commands[0].command.type === "Pipeline") {
      result.workflowRange = dockerLogCountRange(result.scope, input, destination, commands[0]);
    }
    if (needsVerifiedContainer && !result?.workflowRange) return;
    if (input && result?.scope && !result.workflowRange) {
      const reads = sshTurnReads(input, destination, source, script.commands);
      if (reads) result.turnReads = reads;
    }
    // Normalize only the lookup key. Keep the executed command and fixed grants intact.
    if (result?.scope && input === `${destination} '${source}'` && /^ssh [\w.-]+@[\w.-]+$/.test(destination)) {
      const match = rawCountPattern.exec(source);
      if (!match) result.outputReads = outputReads(destination, source, script.commands);
      if (match) {
        const read = commandForm(destination, `docker logs --tail ${match[1]} ${match[2]}`);
        if (read.target) result.rawCountRead = read;
      }
    }
    return result;
  } catch {
    return;
  }
}

export interface CommandEvidence {
  scope: string;
  form: CommandForm;
  /** Alternative to the fixed form, never an automatic upgrade of it. */
  workflowRange?: WorkflowRange;
  turnReads?: TurnReads;
  /** A lookup key only. Count requests cannot create a raw grant. */
  rawCountRead?: CommandForm;
  outputReads?: CommandForm[];
  operations?: readonly string[];
}

export type ScopeExclusion = "syntax" | "unresolved-ssh" | "loop";
type Inspection = Partial<CommandEvidence> & TaskEvidence & { critical?: DangerAnalysis; reason?: ScopeExclusion };

/** Parse the local command once. The full source, not these labels, is the
 * evidence. Scan nested commands for mandatory risks even when reuse is disabled. */
function invocations(source: string) {
  if (!source.trim() || source.length > 128_000) return;
  const commands: Command[] = [];
  let complete = true;
  let loop = false;
  function visit(node: SyntaxNode): void {
    if (!complete) return;
    if ((node.type === "Script" && (node.errors?.length || node.source !== undefined)) ||
        (node.type === "CommandExpansion" && !node.script)) {
      complete = false;
      return;
    }
    if (isLoop(node)) loop = true;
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
  if (complete && commands.length) return { commands, loop };
}

function staticSetup(node: Command): boolean {
  const [first, second] = node.suffix;
  if (node.prefix.length || first?.type !== "Word") return false;
  return node.suffix.length === 1 ? /^-eu?$/.test(first.text)
    : node.suffix.length === 2 && /^-(?:e|eu)?o$/.test(first.text)
      && second.type === "Word" && second.text === "pipefail";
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
  const sequence = operations.map((name, i) => i ? `${separators[i - 1]} ${name}` : name).join(" ");
  const scope = destination ? `${destination} :: ${sequence}` : sequence;
  if (!validScope(scope)) return;
  return { scope, form: commandForm(scope, source), operations: operations.length > 1 ? operations : undefined };
}

/** Check mandatory risks before offering a complete operation for reuse. */
export function inspectCommand(command: string, cwd?: string, sessionRoot?: string): Inspection {
  const logs: TaskEvidence = {};
  const result = inspect(command, logs, cwd, sessionRoot);
  return Object.assign(result, logs);
}

function inspect(command: string, logs: TaskEvidence, cwd?: string, sessionRoot?: string): Inspection {
  const parsed = invocations(command);
  if (!parsed) return { reason: "syntax" };
  const { commands, loop } = parsed;
  for (const node of commands) {
    observeCommand(logs, command, node, loop);
    if (changesState(node)) logs.oneShot = true;
  }
  let remote: Inspection | undefined;
  let eligible = true;
  for (const node of commands) {
    const name = node.name?.value ?? "assignment";
    const executable = program(name);
    const last = node.suffix.at(-1);
    const end = last?.type === "HereDoc" ? last.closing?.end ?? node.end : node.end;
    const source = command.slice(node.pos, end);
    if (executable === "ssh") {
      const ssh = inspectSsh(source, logs, command);
      if (loop && logs.logLines) logs.logLines = Infinity;
      if (ssh?.critical) return ssh;
      if (!ssh?.scope) logs.oneShot = true;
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
          const ssh = inspectSsh(["ssh", ...nested.args.slice(1).map(quoteShellArgument)].join(" "), logs);
          if (logs.logLines) logs.logLines = Infinity;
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
  if (loop || remote?.reason === "loop") return { reason: "loop" };
  if (!eligible) {
    const dynamic = commands.length === 1 && dynamicSshTarget(commands[0]);
    return { reason: dynamic ? "unresolved-ssh" : "syntax" };
  }
  if (remote) {
    if (command.slice(0, commands[0].pos).trim() || command.slice(commands[0].end).trim()) return { reason: "syntax" };
    if (!remote.scope || !remote.form) return remote;
    // Only a literal SSH command can vary. Fixed workflows keep the entire local spelling.
    const connection = remote.scope.split(" :: ")[0];
    if (!command.startsWith(connection + " '") || !command.endsWith("'") ||
        (!remote.form.limit && !remote.form.words)) {
      remote.form = commandForm(remote.scope, command);
    }
    return remote;
  }
  return shape(command, commands) ?? { reason: "syntax" };
}

function sshOptions(words: string[]) {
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
  return { index: i, login };
}

function sshTargetEnd(words: string[]): number | undefined {
  const options = sshOptions(words);
  if (!options) return;
  const target = words[options.index];
  if (!target || !/^(?:\w[\w.-]*@)?\w[\w.-]*$/.test(target) || (options.login && target.includes("@"))) return;
  return options.index + 1;
}

// Diagnostic only. Expansions in the remote command are not host variables.
function dynamicSshTarget(node: Command): boolean {
  if (!node.name || program(node.name.text) !== "ssh") return false;
  const options = sshOptions([node.name.text, ...node.args.map(arg => arg.type === "Word" ? arg.value : arg.text)]);
  const target = options && node.args[options.index - 1];
  if (target?.type !== "Word") return false;
  const variable = (part: SyntaxNode) => part.type === "SimpleExpansion" || part.type === "ParameterExpansion";
  return !!target.parts?.some(part => variable(part) || (part.type === "DoubleQuoted" && part.parts?.some(variable)));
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

function inspectSsh(command: string, logs: TaskEvidence, input?: string): Inspection | undefined {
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
  const scope = words.slice(0, i).join(" ");
  const list = staticRemoteList(source, scope, logs, input);
  return risk.requiresUserApproval ? { critical: risk } : list;
}
