import { systemWriteKind } from "../write-scope";
import { resolveFilesystemPathCandidates } from "../paths";
import { executableSource } from "./syntax";
import * as path from "node:path";
import { isUnresolvedCwd, reviewShellCwd, UNRESOLVED_CWD_LABEL } from "./cwd";
import { makeLabel } from "../../i18n";
import type { DangerAnalysis } from "../../types";
import { matchesReviewRule } from "./auto-approve-rules";
import {
  splitShellCommands,
  stripShellComments,
  stripQuotedShellData,
  findShellSubstitutions,
  stripShellSubstitutions,
  commandAndArgs,
  findExecCommands,
  quoteShellArgument,
  createsFilesystemAlias,
  redirectionTargets,
} from "./shell-words";
import { sensitiveAccountFileReference } from "./account-files";
import {
  workingDirectoryAfterCd,
  deletesOnlyEphemeralSubdirectories,
  deletesOnlyWithinSession,
  targetsHomeRoot,
  targetsSystemPath,
  isSensitiveWorkingDirectory,
} from "./shell-paths";
import { analyzeGit } from "./git-rules";

// ── Behavior catalog ─────────────────────────────────────────────────

const BEHAVIORS: Record<string, { en: string; zh: string }> = {
  "recursive-force-delete": makeLabel("Recursive force delete outside the project", "项目外递归强制删除"),
  "recursive-force-delete-workspace": makeLabel("Recursive delete inside the project", "项目内递归删除"),
  "delete-root": makeLabel("Delete root path /", "删除根路径 /"),
  "delete-sys-dir": makeLabel("rm with a system path", "rm 参数包含系统路径"),
  "fork-bomb": makeLabel("Fork bomb", "Fork bomb"),
  "remote-fetch-exec": makeLabel("Pipeline feeds an interpreter", "管道输出传给解释器"),
  "write-sensitive-file": makeLabel("Write to system-sensitive file", "写系统敏感文件"),
  "write-block-device": makeLabel("Write to raw block device", "写裸块设备"),
  "chmod-sys-dir": makeLabel("Change system directory permissions", "改系统目录权限"),
  "shutdown-reboot": makeLabel("Shutdown / reboot", "关机/重启"),
  "disk-format": makeLabel("Disk format / raw write", "格式化/裸写块设备"),
  "mount-block-device": makeLabel("Mount / unmount block device", "挂载/卸载块设备"),
  "force-kill": makeLabel(
    "Process signal or existence check (kill, pkill, killall)",
    "进程信号或存在性检查（kill、pkill、killall）",
  ),
  "pkg-global-uninstall": makeLabel("Package uninstall command", "软件包卸载命令"),
  "git-force-push": makeLabel("git force / mirror push", "git 强制/镜像推送"),
  "git-push-delete": makeLabel("git push --delete (remote ref)", "git push --delete 删远程引用"),
  "git-push-colon-ref": makeLabel("git push :ref (remote ref deletion)", "git push :ref 删除远程引用"),
  "git-hard-reset": makeLabel("git reset --hard (discard changes)", "git reset --hard 丢弃改动"),
  "git-clean": makeLabel("git clean (may remove untracked files)", "git clean 可能删除未跟踪文件"),
  "git-branch-delete": makeLabel(
    "git branch -d/-D (delete local branch)",
    "git branch -d/-D 删除本地分支",
  ),
  "git-branch-delete-remote": makeLabel(
    "git branch -r -d (delete remote-tracking branch)",
    "git branch -r -d 删远程跟踪分支",
  ),
  "git-tag-delete": makeLabel("git tag -d (delete tag)", "git tag -d 删标签"),
  "git-stash-clear": makeLabel("git stash clear", "git stash clear 清空 stash"),
  "git-stash-drop": makeLabel("git stash drop", "git stash drop 丢 stash"),
  "git-reflog-expire": makeLabel("git reflog expire", "git reflog expire 清引用日志"),
  "git-gc-prune": makeLabel("git gc --prune (purge objects)", "git gc --prune 清理对象"),
  "git-filter-branch": makeLabel("git filter-branch (rewrite history)", "git filter-branch 重写历史"),
  "git-filter-repo": makeLabel("git filter-repo (rewrite history)", "git filter-repo 重写历史"),
  "git-commit-amend": makeLabel("git commit --amend", "git commit --amend 修订提交"),
  "git-rebase": makeLabel("git rebase command", "git rebase 命令"),
  "git-remote-rm": makeLabel("git remote rm", "git remote rm 移除远程"),
  "git-submodule-deinit": makeLabel("git submodule deinit", "git submodule deinit"),
  "git-worktree-remove": makeLabel("git worktree remove", "git worktree remove"),
  "git-update-ref-delete": makeLabel("git update-ref -d (delete ref)", "git update-ref -d 删引用"),
  "git-checkout-discard": makeLabel(
    "git checkout with paths (may overwrite local changes)",
    "git checkout 指定路径，可能覆盖本地改动",
  ),
  "git-restore-discard": makeLabel("git restore (index or working tree)", "git restore 恢复暂存区或工作区内容"),
  "git-config-global": makeLabel("git config --global", "git config --global 全局配置"),
  "git-notes-remove": makeLabel("git notes remove", "git notes remove 删 notes"),
  "docker-destroy": makeLabel("docker rm/rmi/volume/network rm", "docker 删除容器/镜像/卷"),
  "kubectl-delete": makeLabel("kubectl delete", "kubectl delete"),
  "mv-sys-dir": makeLabel("mv with a system path", "mv 参数包含系统路径"),
  "cp-root": makeLabel("Recursive copy involving /", "递归复制参数包含根路径 /"),
  "git-force-push-protected": makeLabel(
    "Push argument matches a commonly protected branch name",
    "推送参数匹配常见的保护分支名称",
  ),
  "delete-home": makeLabel("Delete home directory (~)", "删除家目录 ~"),
  "high-risk-executable": makeLabel("Network, cryptography or automation utility", "网络、加密或自动化工具"),
  "interpreter-inline-execution": makeLabel("Interpreter with an execution or interactive option", "解释器带有执行或交互选项"),
  "permission-change": makeLabel(
    "File permission or ownership command (chmod or chown)",
    "文件权限或所有者命令（chmod 或 chown）",
  ),
  "auto-approve-denied": makeLabel("Command matches a terminal review rule", "命令匹配终端审查规则"),
  "privilege-escalation": makeLabel("Privilege escalation", "提权执行"),
  "permission-change-system": makeLabel(
    "Changes permissions on a system path",
    "修改系统路径权限",
  ),
  "dd-write": makeLabel("Writes data to a system path or device with dd", "使用 dd 写入系统路径或设备"),
  "sensitive-file-reference": makeLabel("Access to protected system account files", "访问受保护的系统账号文件"),
  "sensitive-file-read": makeLabel("Reference to the system account file /etc/passwd", "参数引用系统账号文件 /etc/passwd"),
  "sensitive-working-directory": makeLabel("Runs outside the session in a sensitive directory", "在会话目录外的敏感目录运行"),
  "analysis-limit-exceeded": makeLabel(
    "Command analysis limit exceeded",
    "命令分析超出限制",
  ),
};
// Regexes over arbitrary arguments caused false positives in commit messages
// and other data. Retain only this shell-grammar signature; command families
// are matched from parsed executable names and arguments below.
const FORK_BOMB_PATTERN = /(?:^|[;&|])\s*:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;
const HIGH_RISK_EXECUTABLES: Record<string, true> = {
  osascript: true,
  ssh: true,
  scp: true,
  nc: true,
  netcat: true,
  ncat: true,
  socat: true,
  telnet: true,
  openssl: true,
  curl: true,
  wget: true,
};

const PRIVILEGE_ESCALATION: Record<string, true> = { sudo: true, doas: true };

export const SHELL_INTERPRETERS: Readonly<Record<string, true>> = {
  sh: true,
  bash: true,
  zsh: true,
  dash: true,
  ash: true,
  ksh: true,
  csh: true,
  tcsh: true,
  fish: true,
};

/** Inline script passed with `-c`/`-lc` to a POSIX shell, if literal. */
function shellInlineScript(args: string[]): string | undefined {
  const index = args.findIndex(
    (arg) =>
      arg !== "--" &&
      arg.startsWith("-") &&
      !arg.startsWith("--") &&
      arg.includes("c"),
  );
  if (index < 0) return undefined;
  return args[index + 1];
}

const INTERPRETERS: Record<string, true> = {
  sh: true, bash: true, zsh: true, dash: true, csh: true, tcsh: true, ksh: true, fish: true,
  node: true, nodejs: true, bun: true, deno: true, ruby: true, perl: true, php: true,
  lua: true, tclsh: true, expect: true,
};
function hasRecursiveForceFlags(args: string[]): boolean {
  let recursive = false;
  let force = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--recursive") recursive = true;
    else if (arg === "--force") force = true;
    else if (/^-[^-]+$/.test(arg)) {
      const flags = arg.slice(1).toLowerCase();
      recursive ||= flags.includes("r");
      force ||= flags.includes("f");
    }
  }
  return recursive && force;
}
function hasInterpreterExecutionFlag(args: string[]): boolean {
  return args.some((arg) =>
    arg === "-c" ||
    arg === "-e" ||
    arg === "-i" ||
    arg === "--eval" ||
    arg === "--command" ||
    /^-[^-]*[cei]/.test(arg) ||
    /^(?:--eval|--command)=/.test(arg),
  );
}
function isGlobalPackageUninstall(name: string, args: string[]): boolean {
  const globalFlag = args.some((arg) => arg === "-g" || arg === "--global" || arg.startsWith("--global="));
  if (["npm", "pnpm"].includes(name)) {
    return ["uninstall", "remove", "rm"].includes(args[0] ?? "") && globalFlag;
  }
  if (name === "yarn") {
    return (
      (args[0] === "global" && ["remove", "uninstall"].includes(args[1] ?? "")) ||
      (["remove", "uninstall"].includes(args[0] ?? "") && globalFlag)
    );
  }
  return /^pip(?:\d+(?:\.\d+)*)?$/.test(name) && args[0] === "uninstall";
}


// ── Composite analysis ───────────────────────────────────────────────

/** Behaviors that always require a human decision.
 *
 *  Auto-mode verdicts never apply to them: with a UI the confirmation dialog
 *  is shown (carrying the model's advisory analysis); without a UI the
 *  operation blocks, because nobody can confirm it. */
const MANDATORY_REVIEW_BEHAVIORS: Record<string, true> = {
  "recursive-force-delete": true,
  "delete-root": true,
  "fork-bomb": true,
  "remote-fetch-exec": true,
  "write-sensitive-file": true,
  "sensitive-file-reference": true,
  "write-block-device": true,
  "disk-format": true,
  "shutdown-reboot": true,
  "privilege-escalation": true,
  "permission-change-system": true,
  "dd-write": true,
  "sensitive-working-directory": true,
  "analysis-limit-exceeded": true,
};

/** Keep redirection operands separate from the command's own output files. */
function writeOperands(name: string, args: string[], segment: string): string[] {
  if (!["tee", "cp", "mv", "install", "sed", "perl", "curl", "wget", "dd"].includes(name)) return [];
  if (/[<>]/.test(segment)) args = commandAndArgs(segment, true)?.args ?? args;
  if (name === "dd") return args.filter(arg => arg.startsWith("of=")).map(arg => arg.slice(3));
  if (name === "curl" || name === "wget") {
    const output = name === "curl"
      ? /^(?:--output(?:=|$)|-[a-zA-Z]*?o)(.*)$/
      : /^(?:--output-(?:document|file)(?:=|$)|-[a-zA-Z]*?[Oo])(.*)$/;
    const files: string[] = [];
    for (let i = 0; i < args.length && args[i] !== "--"; i++) {
      const match = output.exec(args[i]);
      if (!match) continue;
      const target = match[1] || args[++i];
      if (target && target !== "-") files.push(target);
    }
    return files;
  }
  // A plain sed print range reads its file. Scripts with edit flags or
  // other instructions stay on the conservative path.
  if (name === "sed" && args.length === 3 && args[0] === "-n" &&
      /^(?:\d+(?:,(?:\d+|\$))?)?p$/.test(args[1])) return [];
  const operands = args.filter(arg => !arg.startsWith("-"));
  return name === "tee" ? operands : operands.slice(-1);
}

function recordWrite(behaviors: Set<string>, target: string, localCwd: string | undefined, redirect = false): void {
  let kind = systemWriteKind(target);
  if (!kind && localCwd && !/[$`*?]/.test(target)) {
    const resolved = resolveFilesystemPathCandidates(target, localCwd).at(-1);
    if (resolved) kind = systemWriteKind(resolved);
  }
  if (kind || (redirect && /^\/(?:proc|sys)(?:\/|$)/i.test(target.replace(/\\/g, "/")))) {
    behaviors.add("write-sensitive-file");
  }
  if (kind === "device") behaviors.add("write-block-device");
}

/** Normalize shell input without treating `#` inside quotes as a comment. */
function normalize(cmd: string): string {
  return stripShellComments(cmd).trim();
}

/**
 * Match parsed executable positions and arguments. Narrow syntax patterns
 * handle shell constructs; command substitutions are analyzed separately,
 * while commit messages, output data, and comments remain data.
 */
export function analyzeCommand(
  cmd: string,
  cwd = process.cwd(),
  sessionRoot = cwd,
  location: "local" | "remote" = "local",
): DangerAnalysis {
  const behaviorSet = new Set<string>();
  const pending: Array<{ command: string; cwd: string | undefined }> = [
    { command: String(cmd ?? ""), cwd },
  ];
  const recursiveDeletes: Array<{
    segment: string;
    targets: string[];
    cwd: string | undefined;
  }> = [];
  let aliasSeen = false;
  let pendingBudget = 64;

  while (pending.length > 0 && pendingBudget > 0) {
    pendingBudget--;
    const pendingCommand = pending.pop();
    if (!pendingCommand) break;
    const command = normalize(executableSource(pendingCommand.command));
    const substitutions = findShellSubstitutions(command);

    const executableCommand = stripShellSubstitutions(command, substitutions);
    const syntax = stripQuotedShellData(executableCommand);
    const segments = splitShellCommands(
      executableCommand,
      substitutions.map(({ start }) => start),
    );
    let segmentCwd: string | undefined = pendingCommand.cwd;

    for (const { segment, cwdUnsafe, startOffset, endOffset } of segments) {
      // A cwd established by an earlier `cd` survives `&&`, `;`, and newline
      // only. Pipes, background jobs, `||`, and subshells make it unverifiable.
      if (cwdUnsafe) {
        segmentCwd = undefined;
      }
      for (const substitution of substitutions) {
        if (substitution.start >= startOffset && substitution.start < endOffset) {
          pending.push({ command: substitution.body, cwd: segmentCwd });
        }
      }
      const invocation = commandAndArgs(segment);
      if (!invocation) continue;
      const { name, args } = invocation;
      if (createsFilesystemAlias(name, args)) aliasSeen = true;
      if (name === "git") {
        for (const behavior of analyzeGit(args)) behaviorSet.add(behavior);
      }
      if (name === "find") {
        for (const { args: commandArgs, cwdUnknown } of findExecCommands(args)) {
          pending.push({
            command: commandArgs.map(quoteShellArgument).join(" "),
            cwd: cwdUnknown ? undefined : segmentCwd,
          });
        }
      }
      if (isGlobalPackageUninstall(name, args)) behaviorSet.add("pkg-global-uninstall");
      if (HIGH_RISK_EXECUTABLES[name] === true) behaviorSet.add("high-risk-executable");
      if (PRIVILEGE_ESCALATION[name] === true) behaviorSet.add("privilege-escalation");
      if (
        INTERPRETERS[name] === true ||
        /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*)$/.test(name) ||
        /^node\d+(?:\.\d+)*$/.test(name)
      ) {
        if (hasInterpreterExecutionFlag(args)) behaviorSet.add("interpreter-inline-execution");
      }
      if (SHELL_INTERPRETERS[name] === true) {
        const script = shellInlineScript(args);
        if (script) pending.push({ command: script, cwd: segmentCwd });
      }
      if (name === "eval" && args.length > 0) {
        pending.push({ command: args.join(" "), cwd: segmentCwd });
      }
      const positional = args.filter((arg) => arg !== "--" && !arg.startsWith("-"));
      if (name === "chmod" || name === "chown") {
        behaviorSet.add("permission-change");
        if (positional.some((target) => targetsSystemPath(target, segmentCwd))) {
          behaviorSet.add("permission-change-system");
        }
      }
      const recursiveForce = name === "rm" && hasRecursiveForceFlags(args);
      if (recursiveForce) {
        recursiveDeletes.push({ segment, targets: positional, cwd: segmentCwd });
      } else if (name !== "rmdir") {
        // rmdir stays governed by the analyzer's own root check; VS Code's
        // blanket rmdir deny would otherwise re-flag every ordinary rmdir.
        if (matchesReviewRule(segment)) behaviorSet.add("auto-approve-denied");
      }
      if (name === "rm" && positional.includes("/")) behaviorSet.add("delete-root");
      if (
        name === "rm" &&
        positional.some((target) =>
          /^\/(?:usr|etc|var|bin|sbin|boot|dev|proc|sys|root|home|Library)(?:\/|$)/i.test(target),
        )
      ) {
        behaviorSet.add("delete-sys-dir");
      }
      if (
        recursiveForce &&
        positional.some(targetsHomeRoot)
      ) {
        behaviorSet.add("delete-home");
      }
      // rmdir refuses non-empty directories; keep the baseline root-path
      // hard block instead of flagging every absolute target.
      if (name === "rmdir" && positional.includes("/")) {
        behaviorSet.add("recursive-force-delete");
      }

      if (
        ["shutdown", "poweroff", "halt", "reboot"].includes(name) ||
        (name === "init" && args.some((arg) => arg === "0" || arg === "6"))
      ) {
        behaviorSet.add("shutdown-reboot");
      }
      if (
        name === "systemctl" &&
        ["shutdown", "poweroff", "halt", "reboot"].includes(args.find((arg) => !arg.startsWith("-")) ?? "")
      ) {
        behaviorSet.add("shutdown-reboot");
      }

      const accountReference = sensitiveAccountFileReference(name, args);
      if (accountReference === "protected") {
        behaviorSet.add("sensitive-file-reference");
      }
      if (accountReference === "passwd") {
        behaviorSet.add("sensitive-file-read");
      }
      const localCwd = location === "local" ? segmentCwd : undefined;
      for (const target of writeOperands(name, args, segment)) {
        recordWrite(behaviorSet, target, localCwd);
      }
      const ddTarget = args.find((arg) => /^of=/.test(arg))?.slice(3);
      if (ddTarget && targetsSystemPath(ddTarget, segmentCwd)) {
        behaviorSet.add("dd-write");
      }
      if (name === "mkfs" || name.startsWith("mkfs.")) behaviorSet.add("disk-format");
      if (
        (name === "mount" || name === "umount") &&
        args.some((arg) => /^\/dev\/(?:sd|nvme|disk)/i.test(arg))
      ) {
        behaviorSet.add("mount-block-device");
      }
      if (
        (name === "kill" && args.some((arg) => /^-(?:9|\d+)$/.test(arg))) ||
        (["pkill", "killall"].includes(name) && args.some((arg) => /-[a-zA-Z]*9/.test(arg)))
      ) {
        behaviorSet.add("force-kill");
      }
      if (name === "mv" && positional.some((target) =>
        /^\/(?:usr|etc|var|bin)(?:\/|$)/i.test(target),
      )) {
        behaviorSet.add("mv-sys-dir");
      }
      if (name === "cp" && args.some((arg) => /-[a-zA-Z]*r/i.test(arg)) && positional.includes("/")) {
        behaviorSet.add("cp-root");
      }
      if (
        name === "docker" &&
        (["rm", "rmi"].includes(args[0] ?? "") ||
          (["volume", "network"].includes(args[0] ?? "") && args[1] === "rm"))
      ) {
        behaviorSet.add("docker-destroy");
      }
      if (name === "kubectl" && args[0] === "delete") {
        behaviorSet.add("kubectl-delete");
      }

      for (const target of redirectionTargets(segment)) {
        recordWrite(behaviorSet, target, localCwd, true);
      }

      if (name === "cd") {
        segmentCwd = workingDirectoryAfterCd(args, segmentCwd);
      }
    }

    if (FORK_BOMB_PATTERN.test(syntax)) behaviorSet.add("fork-bomb");
    if (
      /(?:^|[;&|])\s*(?:echo|printf)\b[^|\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|fish|python3?|perl|ruby|node)\b/i.test(syntax) ||
      /(?:^|[;&|])\s*(?:(?:env|command|nohup)\s+)*(?:fetch|curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|fish|python3?|perl|ruby|node)\b/i.test(syntax)
    ) {
      behaviorSet.add("remote-fetch-exec");
    }
  }
  for (const deletion of recursiveDeletes) {
    const ephemeralOnly = location === "local" && !aliasSeen &&
      deletesOnlyEphemeralSubdirectories(deletion.targets, deletion.cwd);
    if (ephemeralOnly) continue;
    const workspaceOnly = location === "local" && !aliasSeen &&
      deletesOnlyWithinSession(deletion.targets, deletion.cwd, sessionRoot);
    if (matchesReviewRule(deletion.segment)) behaviorSet.add("auto-approve-denied");
    behaviorSet.add(
      workspaceOnly ? "recursive-force-delete-workspace" : "recursive-force-delete",
    );
  }
  if (pending.length > 0) behaviorSet.add("analysis-limit-exceeded");


  const behaviors = [...behaviorSet];
  const labels = behaviors.map((behavior) => BEHAVIORS[behavior] || makeLabel(behavior, behavior));
  return { behaviors, labels, requiresUserApproval: behaviorsRequireUserApproval(behaviors) };
}

/** True when any behavior belongs to the mandatory human-confirmation set. */
export function behaviorsRequireUserApproval(behaviors: Iterable<string>): boolean {
  for (const behavior of behaviors) {
    if (behavior in MANDATORY_REVIEW_BEHAVIORS) return true;
  }
  return false;
}

/** Analyze from the launch directory. Relative changes apply exactly once. */
export function analyzeBashOperation(command: string, initial: string, sessionCwd: string): DangerAnalysis {
  const unknown = isUnresolvedCwd(initial);
  const analysis = unknown
    ? analyzeCommand(command, path.parse(process.cwd()).root, "")
    : analyzeCommand(command, initial, sessionCwd);
  const changes = reviewShellCwd(command, initial, sessionCwd);
  if (changes.sensitive || (!unknown && isSensitiveWorkingDirectory(initial, sessionCwd))) {
    analysis.behaviors.push("sensitive-working-directory");
    analysis.labels.push(BEHAVIORS["sensitive-working-directory"]);
    analysis.requiresUserApproval = true;
  }
  if (changes.unresolved) {
    analysis.behaviors.push("bash-unresolved-working-directory");
    analysis.labels.push(UNRESOLVED_CWD_LABEL);
    analysis.memoryEligible = false;
  }
  return analysis;
}
