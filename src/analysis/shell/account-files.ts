import { skipGitGlobalOptions } from "./git-rules";

type AccountFileReference = "passwd" | "protected";

export function sensitiveAccountFileReference(
  name: string,
  args: string[],
): AccountFileReference | undefined {
  if (name === "echo" || name === "printf") return undefined;
  let match: AccountFileReference | undefined;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (name === "git" && isGitMessageArgument(args, index)) continue;
    if (isSearchTextArgument(name, args, index)) continue;
    if (/(?:^|\/)etc\/(?:shadow|sudoers)(?:$|[./])/i.test(value)) return "protected";
    if (/(?:^|\/)etc\/passwd(?:$|[./])/i.test(value)) match = "passwd";
  }
  return match;
}

function isGitMessageArgument(args: string[], index: number): boolean {
  const subcommand = skipGitGlobalOptions(args)?.subcommand;
  if (!["commit", "tag", "notes"].includes(subcommand ?? "")) return false;
  const value = args[index];
  return (
    args[index - 1] === "-m" ||
    args[index - 1] === "--message" ||
    value.startsWith("--message=") ||
    (value.startsWith("-m") && !value.startsWith("--"))
  );
}

function findGrepTextArguments(args: string[]): Set<number> {
  const textArguments = new Set<number>();
  let explicitPattern = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      if (!explicitPattern && args[index + 1] !== undefined) textArguments.add(index + 1);
      break;
    }
    if (arg === "-e" || arg === "--regexp") {
      explicitPattern = true;
      if (args[index + 1] !== undefined) textArguments.add(++index);
      continue;
    }
    if (
      arg.startsWith("--regexp=") ||
      arg.startsWith("--glob=") ||
      arg.startsWith("--iglob=") ||
      arg.startsWith("--include=") ||
      arg.startsWith("--exclude=") ||
      arg.startsWith("--exclude-dir=") ||
      arg.startsWith("--type=") ||
      arg.startsWith("--max-count=") ||
      (arg.startsWith("-e") && !arg.startsWith("--") && arg.length > 2) ||
      /^-g.+/.test(arg) ||
      /^-t.+/.test(arg)
    ) {
      if (
        arg.startsWith("--regexp=") ||
        (arg.startsWith("-e") && !arg.startsWith("--") && arg.length > 2)
      ) {
        explicitPattern = true;
      }
      textArguments.add(index);
      continue;
    }
    if (arg === "--exclude-from" && args[index + 1] !== undefined) {
      index++;
      continue;
    }
    if (arg.startsWith("-")) {
      if (
        ["-A", "-B", "-C", "-d", "-g", "-m", "-t", "--after-context", "--before-context", "--context",
          "--directories", "--exclude", "--exclude-dir", "--glob", "--iglob",
          "--include", "--label", "--max-count", "--sort", "--sortr", "--threads", "--type",
          "--type-add"].includes(arg) &&
        args[index + 1] !== undefined
      ) {
        textArguments.add(index + 1);
        index++;
      } else if (["-f", "--file"].includes(arg) && args[index + 1] !== undefined) {
        index++;
      }
      continue;
    }
    if (!explicitPattern) textArguments.add(index);
    break;
  }
  return textArguments;
}

function findSedScriptArguments(args: string[]): Set<number> {
  const scripts = new Set<number>();
  let foundScript = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-e" || arg === "--expression") {
      foundScript = true;
      if (args[index + 1] !== undefined) scripts.add(++index);
    } else if (arg.startsWith("--expression=") || (arg.startsWith("-e") && arg.length > 2)) {
      foundScript = true;
      scripts.add(index);
    } else if (arg === "-f" || arg === "--file") {
      if (args[index + 1] !== undefined) index++;
    } else if (arg.startsWith("-")) {
      continue;
    } else if (!foundScript) {
      foundScript = true;
      scripts.add(index);
    }
  }
  return scripts;
}

function findAwkTextArguments(args: string[]): Set<number> {
  const textArguments = new Set<number>();
  let foundProgram = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (["-v", "--assign", "-F"].includes(arg)) {
      if (args[index + 1] !== undefined) textArguments.add(++index);
    } else if (/^-(?:v|F).+/.test(arg)) {
      textArguments.add(index);
    } else if (arg === "-f" || arg === "--file") {
      if (args[index + 1] !== undefined) index++;
    } else if (arg.startsWith("-")) {
      continue;
    } else if (!foundProgram) {
      foundProgram = true;
      textArguments.add(index);
    }
  }
  return textArguments;
}

function isSearchTextArgument(name: string, args: string[], index: number): boolean {
  if (["grep", "egrep", "fgrep", "rg", "ripgrep"].includes(name)) {
    return findGrepTextArguments(args).has(index);
  }
  if (name === "sed") return findSedScriptArguments(args).has(index);
  if (name === "awk" || name === "gawk") return findAwkTextArguments(args).has(index);
  if (name !== "git") return false;

  const command = skipGitGlobalOptions(args);
  if (!command) return false;
  const argumentIndex = index - (args.length - command.rest.length);
  if (argumentIndex < 0 || argumentIndex >= command.rest.length) return false;
  if (command.subcommand === "grep") {
    return findGrepTextArguments(command.rest).has(argumentIndex);
  }
  if (command.subcommand !== "log" && command.subcommand !== "show") return false;
  const arg = command.rest[argumentIndex];
  return (
    arg.startsWith("--grep=") ||
    arg.startsWith("--author=") ||
    arg.startsWith("--committer=") ||
    /^-[SG].+/.test(arg) ||
    ["--grep", "--author", "--committer", "-S", "-G"].includes(command.rest[argumentIndex - 1] ?? "")
  );
}
