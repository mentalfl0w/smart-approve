import { parse } from "unbash";
import { matchesReviewRule } from "./auto-approve-rules";
import { commandAndArgs, findShellSubstitutions, redirectionTargets, splitShellCommands, stripShellComments } from "./shell-words";
import { sensitiveAccountFileReference } from "./account-files";

export const effects = ["read", "mutation", "disclosure", "sensitive", "execution", "unknown"] as const;
export type Effect = typeof effects[number];

// These are negative signals only: a command not caught here is not thereby safe.
const mutators: Record<string, true> = { rm: true, rmdir: true, mv: true, cp: true, install: true, mkdir: true, touch: true, ln: true, chmod: true, chown: true, chgrp: true, truncate: true, tee: true, dd: true, patch: true };
const execution: Record<string, true> = { eval: true, source: true, ".": true, sh: true, bash: true, zsh: true, fish: true, dash: true, ksh: true, python: true, python3: true, node: true, bun: true, deno: true, ruby: true, perl: true, php: true };
const senders: Record<string, true> = { curl: true, wget: true, ssh: true, scp: true, sftp: true, rsync: true, nc: true, netcat: true, ncat: true, socat: true, telnet: true, mail: true, sendmail: true };
const sensitivePath = /(?:^|[\s=:'"/])(?:\.ssh|\.aws|\.gnupg|\.kube|\.env(?:\.[\w-]+)?|credentials?|secrets?|id_rsa|id_ed25519)(?:$|[\s/'":=.]|\/)/i;

function destructiveGit(args: string[]): boolean {
  return (args.includes("branch") && args.some(arg => /^-[a-zA-Z]*[dD]|^--delete$/.test(arg))) ||
    (args.includes("reset") && args.includes("--hard")) || args.includes("clean");
}

/** No positive authorization: exclude contradictory effects and unverified file reads. */
export function contradictsRead(command: string, behaviors: readonly string[], verifiedFiles = false): boolean {
  // The generic review trigger covers e.g. process listings and output transforms,
  // as well as destructive operations. Preserve every specific danger signal.
  if (behaviors.some(b => b !== "auto-approve-denied") || !command.trim() || command.length > 128_000) return true;
  try {
    const script = parse(command);
    if (script.errors?.length || !script.commands.length) return true;
  } catch {
    return true;
  }
  const source = stripShellComments(command);
  if (findShellSubstitutions(source).length || sensitivePath.test(source)) return true;

  // Shell expansion can change the executable, operands, destination or code.
  // Single quotes suppress expansion; double quotes do not.
  let quote = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\" && quote !== "'") { i++; continue; }
    if (ch === "'" && quote !== '"') { quote = quote ? "" : "'"; continue; }
    if (ch === '"' && quote !== "'") { quote = quote ? "" : '"'; continue; }
    if (quote !== "'" && (ch === "$" || ch === "`")) return true;
    if (!quote && (ch === "<" || ch === ">") && source[i + 1] === "(") return true;
    if (!quote && ch === ">" && source[i + 1] === "&") return true;
  }

  for (const { segment } of splitShellCommands(source)) {
    if (redirectionTargets(segment).length || /(?:^|\s)(?:xargs|exec)(?:\s|$)/.test(segment)) return true;
    const invocation = commandAndArgs(segment);
    if (!invocation) return true;
    const { name, args } = invocation;
    if (mutators[name] === true || execution[name] === true || senders[name] === true || /^python\d/.test(name)) return true;
    if (sensitiveAccountFileReference(name, args)) return true;
    if (name === "git" && destructiveGit(args)) return true;
    if (name === "cat" && args.length && !verifiedFiles) return true;
    if (args.some(arg => /(?:^|\/)\.\.(?:\/|$)|^(?:~|\/)/.test(arg))) return true;
    if (matchesReviewRule(segment) && !/^(?:jq|ps|top)$/.test(name)) return true;
    if (name === "jq") {
      // Only a filter on stdin. Extra operands, module loading and file flags
      // introduce sources that cannot be pinned to the reviewed bytes.
      const filter = args.at(-1);
      if (!filter || filter.startsWith("-") || args.slice(0, -1).some(arg => !/^-[crsMeS]+$/.test(arg)) ||
          /\b(?:token|password|secret|credential|private_key|env|input|inputs|include|import|module)\b/i.test(filter)) return true;
    }
    if (name === "find" && args.some(arg => /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf)$/.test(arg))) return true;
    if (name === "sed" && args.some(arg => /^-i/.test(arg) || arg === "--in-place" || arg.startsWith("--in-place="))) return true;
    if (name === "awk" && args.some(arg => /\b(?:system|getline)\s*\(/.test(arg))) return true;
  }
  return false;
}
