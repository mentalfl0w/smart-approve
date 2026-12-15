import * as path from "node:path";

function unquoteToken(token: string): string {
  if (
    token.length >= 2 &&
    ((token[0] === "'" && token[token.length - 1] === "'") ||
      (token[0] === "\"" && token[token.length - 1] === "\""))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(unquoteToken(token));
}
interface ShellSegment {
  segment: string;
  /** Operator preceding this segment (`&&`, `||`, `|`, …), or null for the first. */
  separator: string | null;
  /** True when `||`, a pipe/background job, or a subshell boundary separates
   *  this segment from any earlier `cd`, so the cwd cannot be carried. */
  cwdUnsafe: boolean;
  startOffset: number;
  endOffset: number;
}

export function splitShellCommands(command: string, substitutionStarts: number[] = []): ShellSegment[] {
  const result: ShellSegment[] = [];
  let start = 0;
  let quote: string | undefined;
  let escaped = false;
  let separator: string | null = null;
  let cwdUnsafe = false;

  const push = (end: number): void => {
    const segment = command.slice(start, end).trim();
    const hasSubstitution = substitutionStarts.some((offset) => offset >= start && offset < end);
    if (!segment && !hasSubstitution) return;
    result.push({ segment, separator, cwdUnsafe, startOffset: start, endOffset: end });
    cwdUnsafe = false;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "(" || ch === ")") {
      push(i);
      // `&&`, `||`, and `|&` are single separators. Consume both characters
      // so the next segment starts at the following command instead of the
      // operator, which `commandAndArgs` would otherwise treat as the
      // executable and stop at.
      const doubled = (ch === "|" || ch === "&") &&
        (command[i + 1] === ch || (ch === "|" && command[i + 1] === "&"));
      separator = doubled ? `${ch}${command[i + 1]}` : ch;
      if (separator !== "&&" && separator !== ";" && separator !== "\n") {
        cwdUnsafe = true;
      }
      start = i + (doubled ? 2 : 1);
      if (doubled) i++;
    }
  }

  const tail = command.slice(start).trim();
  const hasSubstitution = substitutionStarts.some(
    (offset) => offset >= start && offset < command.length,
  );
  if (tail || hasSubstitution) {
    result.push({
      segment: tail,
      separator,
      cwdUnsafe,
      startOffset: start,
      endOffset: command.length,
    });
  }
  return result;
}

/** Remove shell comments without treating `#` inside quotes as a comment. */
export function stripShellComments(command: string): string {
  let result = "";
  let quote: string | undefined;
  let escaped = false;
  let comment = false;

  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    if (comment) {
      if (ch === "\n") {
        result += ch;
        comment = false;
      } else {
        result += " ";
      }
      continue;
    }
    if (quote !== undefined) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\" && quote !== "'") escaped = true;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      result += ch;
      continue;
    }
    if (
      ch === "#" &&
      (index === 0 || /[\s;&|]/.test(command[index - 1]))
    ) {
      comment = true;
      result += " ";
      continue;
    }
    result += ch;
  }
  return result;
}

/** Remove quoted data before applying regex rules that describe shell syntax.
 *  Keep double-quoted command substitutions and backticks: they execute code. */
export function stripQuotedShellData(command: string): string {
  const source = stripShellComments(command);
  let result = "";
  for (let index = 0; index < source.length; index++) {
    const quote = source[index];
    if (quote !== "'" && quote !== "\"") {
      result += quote;
      continue;
    }
    let cursor = index + 1;
    let escaped = false;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (escaped) escaped = false;
      else if (quote === "\"" && ch === "\\") escaped = true;
      else if (ch === quote) break;
      cursor++;
    }
    const contents = source.slice(index + 1, cursor);
    const executesSubstitution = quote === "\"" && /(?:\$\(|`)/.test(contents);
    const literal = source.slice(index, Math.min(cursor + 1, source.length));
    result += executesSubstitution
      ? literal
      : literal.replace(/[^\n]/g, " ");
    index = cursor;
  }
  return result;
}
interface ShellSubstitution {
  start: number;
  end: number;
  body: string;
}

function findClosingParenthesis(source: string, open: number): number {
  let depth = 1;
  let quote: string | undefined;
  let escaped = false;

  for (let index = open + 1; index < source.length; index++) {
    const ch = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return index;
  }
  return -1;
}

function findClosingBacktick(source: string, start: number): number {
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === "\\") {
      index++;
      continue;
    }
    if (source[index] === "`") return index;
  }
  return -1;
}

/** Find executable substitutions, including those inside double quotes. */
export function findShellSubstitutions(source: string): ShellSubstitution[] {
  const substitutions: ShellSubstitution[] = [];
  let quote: string | undefined;
  let escaped = false;

  for (let index = 0; index < source.length; index++) {
    const ch = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (quote === "\"") {
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === "\"") {
        quote = undefined;
        continue;
      }
    } else if (ch === "\\") {
      escaped = true;
      continue;
    } else if (ch === "'") {
      quote = "'";
      continue;
    } else if (ch === "\"") {
      quote = "\"";
      continue;
    }

    if (ch === "`") {
      const closing = findClosingBacktick(source, index);
      if (closing >= 0) {
        substitutions.push({
          start: index,
          end: closing + 1,
          body: source.slice(index + 1, closing),
        });
        index = closing;
      }
      continue;
    }

    const processSubstitution =
      quote !== "\"" && (ch === "<" || ch === ">") && source[index + 1] === "(";
    const commandSubstitution = ch === "$" && source[index + 1] === "(";
    if (!processSubstitution && !commandSubstitution) continue;

    const open = index + 1;
    const closing = findClosingParenthesis(source, open);
    if (closing < 0) continue;
    substitutions.push({
      start: index,
      end: closing + 1,
      body: source.slice(open + 1, closing),
    });
    index = closing;
  }
  return substitutions;
}

export function stripShellSubstitutions(
  command: string,
  substitutions: ShellSubstitution[],
): string {
  if (substitutions.length === 0) return command;
  let result = "";
  let cursor = 0;
  for (const substitution of substitutions) {
    result += command.slice(cursor, substitution.start);
    result += " ".repeat(substitution.end - substitution.start);
    cursor = substitution.end;
  }
  return result + command.slice(cursor);
}



export function commandAndArgs(segment: string): { name: string; args: string[] } | undefined {
  const tokens = roughTokenize(segment);
  let index = 0;

  while (index < tokens.length) {
    const token = unquoteToken(tokens[index]);
    const name = path.basename(token).toLowerCase();
    if (isAssignment(tokens[index]) || ["!", "if", "then", "do", "else", "elif"].includes(name)) {
      index++;
      continue;
    }
    if (name === "env") {
      index++;
      while (index < tokens.length) {
        const option = unquoteToken(tokens[index]);
        if (isAssignment(tokens[index])) {
          index++;
          continue;
        }
        if (option === "--") {
          index++;
          break;
        }
        if (!option.startsWith("-")) break;
        index++;
        if (["-u", "--unset", "-C", "--chdir"].includes(option) && index < tokens.length) index++;
      }
      continue;
    }
    if (name === "xargs") {
      index++;
      while (index < tokens.length) {
        const option = unquoteToken(tokens[index]);
        if (option === "--") {
          index++;
          break;
        }
        if (!option.startsWith("-")) break;
        index++;
        if (
          ["-E", "--eof", "-I", "--replace", "-L", "--max-lines", "-n", "--max-args",
            "-P", "--max-procs", "-s", "--max-chars", "-d", "--delimiter", "-a", "--arg-file"].includes(option) &&
          index < tokens.length
        ) {
          index++;
        }
      }
      continue;
    }
    if (["command", "exec", "nohup", "time", "setsid"].includes(name)) {
      index++;
      if (["command", "time"].includes(name) && tokens[index] === "-p") index++;
      if (name === "setsid" && tokens[index] === "-f") index++;
      if (tokens[index] === "--") index++;
      if (name === "exec" && tokens[index] === "-a") index += 2;
      continue;
    }
    if (name === "timeout") {
      index++;
      while (index < tokens.length && tokens[index].startsWith("-")) {
        const option = tokens[index++];
        if (["-k", "--kill-after", "-s", "--signal"].includes(option) && index < tokens.length) index++;
      }
      if (tokens[index] !== undefined) index++;
      continue;
    }
    if (name === "nice") {
      index++;
      if (tokens[index] === "-n") index += 2;
      else if (/^-n\d+$/.test(tokens[index] ?? "")) index++;
      continue;
    }
    return {
      name,
      args: tokens.slice(index + 1).map(unquoteToken),
    };
  }

  return undefined;
}

export function findExecCommands(
  args: string[],
): Array<{ args: string[]; cwdUnknown: boolean }> {
  const commands: Array<{ args: string[]; cwdUnknown: boolean }> = [];
  for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (!["-exec", "-execdir", "-ok", "-okdir"].includes(option)) continue;
    const start = index + 1;
    let end = start;
    while (
      end < args.length &&
      args[end] !== ";" &&
      args[end] !== "\\;" &&
      !(args[end] === "+" && (end === args.length - 1 || args[end + 1].startsWith("-")))
    ) {
      end++;
    }
    if (end > start) {
      commands.push({
        args: args.slice(start, end),
        cwdUnknown: option === "-execdir" || option === "-okdir",
      });
    }
    index = end;
  }
  return commands;
}

export function quoteShellArgument(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}
/** Commands that can redirect later filesystem operations through aliases. */
function createsFilesystemAlias(name: string, args: string[]): boolean {
  if (["sudo", "doas", "pkexec"].includes(name)) {
    const valueOptions = [
      "-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt",
      "-C", "--close-from", "-T", "--command-timeout", "-r", "--role",
      "-t", "--type", "-D", "--chdir", "-R", "--chroot",
    ];
    let index = 0;
    while (index < args.length) {
      const option = args[index];
      if (option === "--") {
        index++;
        break;
      }
      if (!option.startsWith("-")) break;
      index += valueOptions.includes(option) ? 2 : 1;
    }
    const nested = commandAndArgs(args.slice(index).map(quoteShellArgument).join(" "));
    return nested ? createsFilesystemAlias(nested.name, nested.args) : false;
  }

  if (name === "ln") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "--symbolic" || /^-[^-]*s/.test(arg)) return true;
    }
  }

  if (name === "mount") {
    const bindOption = /(?:^|,)r?bind(?:,|$)/i;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--bind" || arg === "--rbind" || arg === "-B" || arg === "-R") return true;
      if (arg === "-o" && bindOption.test(args[index + 1] ?? "")) return true;
      if (/^-o.+/.test(arg) && bindOption.test(arg.slice(2))) return true;
    }
  }

  return false;
}

export function segmentCreatesFilesystemAlias(segment: string): boolean {
  const invocation = commandAndArgs(segment);
  return invocation ? createsFilesystemAlias(invocation.name, invocation.args) : false;
}
export function redirectionTargets(segment: string): string[] {
  const targets: string[] = [];
  let quote: string | undefined;
  let escaped = false;

  for (let index = 0; index < segment.length; index++) {
    const ch = segment[index];
    if (quote !== undefined) {
      if (escaped) escaped = false;
      else if (ch === "\\" && quote === "\"") escaped = true;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "\\" ) {
      index++;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (ch !== ">") continue;

    let cursor = index + 1;
    if (segment[cursor] === ">") cursor++;
    while (/\s/.test(segment[cursor] ?? "")) cursor++;
    if (segment[cursor] === "&" || segment[cursor] === "|") continue;

    let target = "";
    const targetQuote = segment[cursor];
    if (targetQuote === "'" || targetQuote === "\"") {
      cursor++;
      while (cursor < segment.length && segment[cursor] !== targetQuote) {
        if (segment[cursor] === "\\" && targetQuote === "\"" && cursor + 1 < segment.length) cursor++;
        target += segment[cursor++];
      }
      if (segment[cursor] === targetQuote) cursor++;
    } else {
      while (cursor < segment.length && !/[\s;&|()<>\n]/.test(segment[cursor])) {
        target += segment[cursor++];
      }
    }
    if (target) targets.push(target);
    index = cursor - 1;
  }
  return targets;
}
function roughTokenize(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ""; }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}
