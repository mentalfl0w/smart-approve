import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import { resolveFilesystemPathCandidates } from "../paths";

interface LeadingShellCwd {
  target?: string;
  unresolved?: boolean;
}

/** Expand only HOME forms that are known without running the shell. */
function expandShellCwdLiteral(
  raw: string,
  expandTilde: boolean,
  expandVariables: boolean,
): string | undefined {
  let value = raw;
  if (expandTilde) {
    if (value === "~") value = process.env.HOME || os.homedir();
    else if (value.startsWith("~/")) {
      value = path.join(process.env.HOME || os.homedir(), value.slice(2));
    } else if (value.startsWith("~")) {
      return undefined;
    }
  }
  if (expandVariables) {
    const placeholder = "\0HOME\0";
    value = value
      .replace(/\$\{HOME\}/g, placeholder)
      .replace(/\$HOME(?![A-Za-z0-9_])/g, placeholder);
    if (/[$`]/.test(value)) return undefined;
    value = value.split(placeholder).join(process.env.HOME || os.homedir());
  }
  if (!value || value === "-") return undefined;
  return value;
}

/**
 * Parse a leading `cd <literal>` in a shell escape or `%%bash` body,
 * aligned with the Bash gate's leading-cd semantics.  Only the first cd
 * target is considered; later shell operations run inside it.
 */
export function parseLeadingShellCwd(command: string): LeadingShellCwd {
  let start = 0;
  while (start < command.length) {
    const ch = command[start];
    if (/\s/.test(ch)) {
      start++;
      continue;
    }
    if (ch === "#") {
      const newline = command.indexOf("\n", start);
      if (newline === -1) return {};
      start = newline + 1;
      continue;
    }
    break;
  }

  const match = /^cd(?=\s|$)/.exec(command.slice(start));
  if (!match) return {};
  let index = start + match[0].length;
  const skipWhitespace = (): void => {
    while (index < command.length && /\s/.test(command[index])) index++;
  };
  skipWhitespace();

  const home = process.env.HOME || os.homedir();
  if (index >= command.length || command.startsWith("&&", index)) return { target: home };
  if (
    command.startsWith("--", index) &&
    (index + 2 >= command.length || /\s/.test(command[index + 2]))
  ) {
    index += 2;
    skipWhitespace();
    if (index >= command.length) return { target: home };
  }

  let raw: string;
  let expandTilde = true;
  let expandVariables = true;
  const quote = command[index];
  if (quote === "'") {
    const end = command.indexOf("'", index + 1);
    if (end === -1) return { unresolved: true };
    raw = command.slice(index + 1, end);
    expandTilde = false;
    expandVariables = false;
  } else if (quote === "\"") {
    let value = "";
    let cursor = index + 1;
    while (cursor < command.length) {
      const ch = command[cursor];
      if (ch === "\\") {
        const next = command[cursor + 1];
        if (next === undefined) return { unresolved: true };
        if (next === "$" || next === "`" || next === "\"" || next === "\\") value += next;
        else value += ch;
        cursor += 2;
        continue;
      }
      if (ch === "\"") break;
      value += ch;
      cursor++;
    }
    if (cursor >= command.length) return { unresolved: true };
    raw = value;
    expandTilde = false;
  } else {
    let value = "";
    let cursor = index;
    let escapedDynamic = false;
    let literalTilde = false;
    while (cursor < command.length) {
      const ch = command[cursor];
      if (/\s/.test(ch) || ch === "&" || ch === ";" || ch === "|" || ch === "<" || ch === ">") break;
      if (ch === "'" || ch === "\"") return { unresolved: true };
      if (ch === "\\") {
        const next = command[cursor + 1];
        if (next === undefined) return { unresolved: true };
        if (next === "$" || next === "`") escapedDynamic = true;
        else if (value === "" && next === "~") literalTilde = true;
        value += next;
        cursor += 2;
        continue;
      }
      value += ch;
      cursor++;
    }
    if (!value) return { unresolved: true };
    if (escapedDynamic) return { unresolved: true };
    if (/[*?\[\]{}]/.test(value)) return { unresolved: true };
    raw = value;
    expandTilde = !literalTilde;
  }

  const target = expandShellCwdLiteral(raw, expandTilde, expandVariables);
  if (target === undefined) return { unresolved: true };
  return { target };
}

/** Resolve a literal cd target and return it only when it is an existing directory. */
export function existingDirectory(target: string, baseCwd: string): string | undefined {
  const candidates = resolveFilesystemPathCandidates(target, baseCwd);
  const resolved = candidates[candidates.length - 1];
  if (!resolved) return undefined;
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}
