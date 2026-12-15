// ── Git argument parser ──────────────────────────────────────────────
//
// Parses git subcommand + flags to detect behaviors that regex misses
// (e.g. `git push origin +branch` = force-push via +refspec).
export function skipGitGlobalOptions(args: string[]): { subcommand: string; rest: string[] } | null {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (["-C", "--git-dir", "--work-tree", "-c"].includes(args[i])) i += 2;
    else i += 1;
    if (i > args.length) return null;
  }
  if (i >= args.length) return null;
  return { subcommand: args[i], rest: args.slice(i + 1) };
}

function isForcePush(args: string[]): boolean {
  for (const arg of args) {
    if (arg === "-f" || arg === "--force" || arg === "--mirror") return true;
    if (arg === "--force-with-lease" || arg.startsWith("--force-with-lease=")) return true;
    if (arg === "--force-if-includes") return true;
    if (arg.startsWith("+") && arg.length > 1 && !arg.startsWith("+-")) return true;
  }
  return false;
}

/** Protected branches receive a distinct force-push review label. */
const PROTECTED_PUSH_BRANCHES: Record<string, true> = {
  main: true, master: true, production: true, prod: true, release: true, trunk: true,
};

/** Extract candidate remote branch names from push args (refspecs). */
function pushTargetBranches(args: string[]): string[] {
  const branches: string[] = [];
  for (const arg of args) {
    if (arg === "--") break;
    if (arg.startsWith("-")) continue;
    let target = arg;
    if (target.includes(":")) target = target.slice(target.lastIndexOf(":") + 1);
    if (target.startsWith("+")) target = target.slice(1);
    // Keep only the leaf: refs/heads/main -> main, origin/main -> main.
    target = target.slice(target.lastIndexOf("/") + 1);
    if (target) branches.push(target);
  }
  return branches;
}

/**
 * Match a long option by any nonempty leading prefix without "=".
 *
 * Git accepts unique option abbreviations ("--delet" for "--delete"), so
 * equality checks would let "--delet --forc" slip past the plain-delete
 * review. Prefixes shared by several options are accepted too: git rejects
 * the ambiguous command itself, so a conservative match cannot misclassify
 * a command that actually runs.
 */
function isLongOptionPrefix(arg: string, option: string): boolean {
  if (!arg.startsWith("--") || arg.includes("=")) return false;
  const prefix = arg.slice(2);
  return prefix.length > 0 && option.startsWith(prefix);
}

/**
 * Classify `git branch` deletion flags.
 *
 * Every local branch delete needs review, including plain "-d"/"--delete".
 * Git does not require `-d` to be merged into HEAD: it checks the branch's
 * configured upstream (`branch.<name>.remote`/`.merge`), which command-local
 * `-c` config can point anywhere. A merged-looking delete can therefore
 * discard commits that HEAD cannot reach. "-D" and "-f"/"--force" force the
 * delete; both long forms may be abbreviated like git itself does.
 * "-r"/"--remotes" selects remote-tracking refs, which get their own
 * accurate label. Options after "--" are branch names, not flags.
 */
function analyzeBranchDelete(args: string[]): string[] {
  let deleting = false;
  let remotes = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (isLongOptionPrefix(arg, "delete")) deleting = true;
    else if (isLongOptionPrefix(arg, "remotes")) remotes = true;
    else if (/^-[^-]/.test(arg)) {
      for (const flag of arg.slice(1)) {
        if (flag === "d" || flag === "D") deleting = true;
        else if (flag === "r") remotes = true;
        // "-u" takes the rest of the cluster as its argument.
        else if (flag === "u") break;
      }
    }
  }
  if (!deleting) return [];
  if (remotes) return ["git-branch-delete-remote"];
  return ["git-branch-delete"];
}

/** -e consumes the rest of its cluster or the next word. File names
 * after -- and exclude patterns cannot enable a dry run. */
function isGitCleanDestructive(args: string[]): boolean {
  let destructive = false;
  let dryRun = false;
  let uncertain = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--no-dry-run") dryRun = false;
    else if (arg === "--force" || arg === "--directories") destructive = true;
    else if (arg === "--exclude") i++;
    else if (/^-[^-]/.test(arg)) {
      const exclude = arg.indexOf("e");
      if (exclude === arg.length - 1) i++;
      const flags = exclude < 0 ? arg.slice(1) : arg.slice(1, exclude);
      for (const flag of flags) {
        if (flag === "n") dryRun = true;
        else if ("fxXd".includes(flag)) destructive = true;
        else if (!"iq".includes(flag)) uncertain = true;
      }
    } else if (arg.startsWith("--") && !arg.startsWith("--exclude=") &&
               arg !== "--quiet" && arg !== "--interactive") {
      uncertain = true;
    }
  }
  return destructive && (!dryRun || uncertain);
}

export function analyzeGit(args: string[]): string[] {
  const skipped = skipGitGlobalOptions(args);
  if (!skipped) return [];
  const { subcommand, rest } = skipped;
  switch (subcommand) {
    case "push": {
      const ids: string[] = [];
      if (isForcePush(rest)) {
        ids.push("git-force-push");
        if (pushTargetBranches(rest).some((branch) => PROTECTED_PUSH_BRANCHES[branch] === true)) {
          ids.push("git-force-push-protected");
        }
      }
      if (rest.includes("--delete") || rest.some((arg) => arg.startsWith("--delete="))) {
        ids.push("git-push-delete");
      }
      if (rest.some((arg) => arg.startsWith(":") && arg.length > 1)) {
        ids.push("git-push-colon-ref");
      }
      return ids;
    }
    case "branch":
      return analyzeBranchDelete(rest);
    case "worktree":
      return (rest[0] === "remove" || rest[0] === "rm") ? ["git-worktree-remove"] : [];
    case "reset":
      return rest.includes("--hard") ? ["git-hard-reset"] : [];
    case "clean":
      return isGitCleanDestructive(rest) ? ["git-clean"] : [];
    case "tag":
      return rest.some((arg) => arg === "-d" || arg === "--delete" || /^-[^-]*d/.test(arg))
        ? ["git-tag-delete"]
        : [];
    case "stash":
      return rest[0] === "clear"
        ? ["git-stash-clear"]
        : rest[0] === "drop"
          ? ["git-stash-drop"]
          : [];
    case "reflog":
      return rest[0] === "expire" ? ["git-reflog-expire"] : [];
    case "gc":
      return rest.some((arg) => arg === "--prune" || arg.startsWith("--prune="))
        ? ["git-gc-prune"]
        : [];
    case "filter-branch":
      return ["git-filter-branch"];
    case "filter-repo":
      return ["git-filter-repo"];
    case "commit":
      return rest.includes("--amend") ? ["git-commit-amend"] : [];
    case "remote":
      return ["rm", "remove"].includes(rest[0] ?? "") ? ["git-remote-rm"] : [];
    case "submodule":
      return rest[0] === "deinit" ? ["git-submodule-deinit"] : [];
    case "update-ref":
      return rest.some((arg) => arg === "-d" || arg === "--delete" || /^-[^-]*d/.test(arg))
        ? ["git-update-ref-delete"]
        : [];
    case "checkout": {
      const separator = rest.indexOf("--");
      return separator >= 0 && rest.length > separator + 1 ? ["git-checkout-discard"] : [];
    }
    case "restore":
      return rest.some((arg) => !arg.startsWith("-") && arg !== "--")
        ? ["git-restore-discard"]
        : [];
    case "config":
      return rest.some((arg) => arg === "--global" || arg.startsWith("--global="))
        ? ["git-config-global"]
        : [];
    case "rebase":
      return ["--abort", "--continue", "--skip"].includes(rest[0] ?? "") ? [] : ["git-rebase"];
    case "notes": {
      let index = 0;
      while (index < rest.length && rest[index].startsWith("-")) {
        if (rest[index] === "--ref") index += 2;
        else index++;
      }
      return rest[index] === "remove" ? ["git-notes-remove"] : [];
    }
    default:
      return [];
  }
}
