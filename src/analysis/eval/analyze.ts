import * as path from "node:path";
import { resolveFilesystemPathCandidates } from "../paths";
import { makeLabel } from "../../i18n";
import type { DangerAnalysis } from "../../types";
import { analyzeCommand } from "../shell/analyze";
import { isSensitiveWorkingDirectory } from "../shell/shell-paths";
import { prepareCell, type PreparedCell } from "./source";
import { quoteShellArgument } from "../shell/shell-words";
import { processEvidence } from "./syntax";
import { reviewShellCwd } from "../shell/cwd";
import { EvalHostToolContext, scanToolBridgeCalls, scanMcpNamespaceCalls } from "./bridge";
import { writeTargetsFor, type EvalWriteTargets } from "./write-targets";
import {
  CHILD_PROCESS_IMPORT,
  MULTIPROCESSING_IMPORT,
  BUN_DOLLAR,
  PACKAGE_MANAGER_MAGIC,
  MAGIC_DIRECTIVE,
  SPAWN_PATTERNS,
  BARE_EXEC_FAMILY,
  hasDangerousPayload,
  DANGEROUS_ARGUMENT_PATTERNS,
  extractSpawnCommandText,
  shellHelpers,
} from "./process-calls";

// ── Behavior catalog ─────────────────────────────────────────────────

const BEHAVIORS: Record<string, { en: string; zh: string }> = {
  "eval-process-spawn": makeLabel("Reference to a subprocess API or shell command", "代码引用子进程接口或 Shell 命令"),
  "eval-dangerous-payload": makeLabel(
    "Code matches a destructive operation or script execution pattern",
    "代码匹配破坏性操作或脚本执行模式",
  ),
  "eval-risky-process": makeLabel("Executable or arguments match a process review rule", "可执行程序或参数匹配进程审查规则"),
  "eval-mcp-tool-invocation": makeLabel(
    "Invokes an MCP tool from Eval code",
    "Eval 代码调用 MCP 工具",
  ),
  "eval-dynamic-host-tool-invocation": makeLabel(
    "Calls a host tool through a name that cannot be resolved statically",
    "Eval 代码通过无法静态确定的名称调用宿主工具",
  ),
  "eval-sensitive-working-directory": makeLabel(
    "Changes into a sensitive system directory",
    "切换到敏感系统目录",
  ),
  "eval-unresolved-shell-cwd": makeLabel(
    "Shell command changes to a directory that cannot be resolved statically",
    "Shell 命令切换到无法静态确定的目录",
  ),
  "eval-external-source": makeLabel(
    "Runs or loads external source that cannot be inspected statically",
    "执行或加载无法静态检查的外部源码",
  ),
};
// ── Composite analysis ───────────────────────────────────────────────

/**
 * Analyzes eval-tool code snippets (JS/TS, Python, embedded shell) for
 * subprocess / system-command intent and static working-directory escapes,
 * using syntax trees and conservative text checks.  Legacy launch shapes require a user decision only
 * when the code shows spawn intent and only on the parsed command head; legacy
 * dangerous arguments are matched across the joined argument stream.  A
 * plain spawn stays reviewable.  Python shell magics add spawn intent and
 * literal shell text; `%run`/`%load` require confirmation because their
 * source cannot be inspected.  `baseCwd`/`sessionCwd` let callers apply the
 * outside-session-root exception; omit them for conservative standalone
 * checking.  Never executes the code; construction has no side effects.
 */
export class EvalCodeBehaviorAnalyzer {
  analyze(
    code: string,
    language?: string,
    baseCwd?: string,
    sessionCwd?: string,
    hostContext?: EvalHostToolContext,
  ): DangerAnalysis {
    const cell = prepareCell(code, language);
    return this.analyzeCell(cell, writeTargetsFor(cell), baseCwd, sessionCwd, hostContext);
  }

  analyzeCell(
    cell: PreparedCell, targets: EvalWriteTargets, baseCwd?: string, sessionCwd?: string,
    hostContext?: EvalHostToolContext,
  ): DangerAnalysis {
    const { source, language, executable: scrubbed, withStrings, pythonScan, hostView } = cell;
    const base = baseCwd && baseCwd.trim() ? baseCwd : process.cwd();
    const session = sessionCwd && sessionCwd.trim()
      ? sessionCwd
      : path.join(base, ".smart-approve-standalone-session");

    const found = new Set<string>();
    // Python magics execute through the shell, not the JS/Python object graph;
    // scan the masked view so `!echo tool.mcp__x` is not read as a bridge call.
    const shell = shellHelpers(hostView);
    const external = pythonScan?.externalSource || /^\s*%load(?:[ \t]|$)/.test(source);
    if (shell.commands.length || shell.dynamic) found.add("eval-process-spawn");
    const bridgeScan = scanToolBridgeCalls(hostView, hostContext);
    const namespaceScan = scanMcpNamespaceCalls(hostView, hostContext);
    if (bridgeScan.mcp || namespaceScan.mcp) {
      found.add("eval-mcp-tool-invocation");
    }
    if (bridgeScan.dynamic || namespaceScan.dynamic) {
      found.add("eval-dynamic-host-tool-invocation");
    }
    const { text: codeText, legacy, launches } = processEvidence(
      pythonScan?.codeText ?? withStrings.replace(MAGIC_DIRECTIVE, " "), language,
    );
    if (launches.length) found.add("eval-process-spawn");
    const childProcessImport =
      CHILD_PROCESS_IMPORT.test(codeText) ||
      /(?:__import__|importlib\.import_module)\s*\(\s*["']subprocess["']/.test(codeText);
    if (childProcessImport) found.add("eval-process-spawn");
    if (BUN_DOLLAR.test(codeText)) found.add("eval-process-spawn");

    for (const pattern of SPAWN_PATTERNS) {
      if (pattern.test(pattern === PACKAGE_MANAGER_MAGIC ? scrubbed : hostView.code)) found.add("eval-process-spawn");
    }
    if (childProcessImport && BARE_EXEC_FAMILY.test(scrubbed)) {
      found.add("eval-process-spawn");
    }
    if (
      MULTIPROCESSING_IMPORT.test(codeText) &&
      /(?:^|[^\w$])Process\s*\(/.test(scrubbed)
    ) {
      found.add("eval-process-spawn");
    }
    if (pythonScan?.spawnIntent) found.add("eval-process-spawn");

    const hasProcessSpawn = found.has("eval-process-spawn");
    // Magic directives execute through the host.  Their arguments are not
    // shell text; `%%writefile` bodies are file content and `%cd`/`%run`
    // lines are handled by target extraction, so drop them from shell checks.
    const shellText = pythonScan && pythonScan.commands.length > 0
      ? `${codeText}\n${pythonScan.commands.join("\n")}`
      : codeText;
    const dangerousPayload = hasProcessSpawn && hasDangerousPayload(shellText);
    if (dangerousPayload) found.add("eval-dangerous-payload");

    // Launch executables/interpreters are checked on the parsed command head;
    // legacy dangerous arguments are still matched across the joined stream,
    // so `["rm", "-rf", …]` and `/etc/passwd` references keep blocking.
    const launchView = shellText.replace(/["'`]+/g, " ").replace(/\s*,\s*/g, " ");
    const launchCommands = [
      ...extractSpawnCommandText(legacy, childProcessImport),
      ...shell.commands,
      ...(pythonScan?.commands ?? []),
    ];
    // Standalone launch checks use the caller's cwd as the workspace.
    // The synthetic root above is only for conservative chdir checks.
    const launchRoot = sessionCwd?.trim() ? sessionCwd : base;
    const launchAnalyses = hasProcessSpawn
      ? [
          ...launchCommands.map((command) => analyzeCommand(command, base, launchRoot)),
          ...launches.map((argv) => analyzeCommand(argv.map(quoteShellArgument).join(" "), base, launchRoot)),
        ]
      : [];
    const riskyLaunch =
      hasProcessSpawn &&
      !dangerousPayload &&
      launchAnalyses.some((analysis) =>
        analysis.behaviors.some(
          (behavior) =>
            behavior === "high-risk-executable" ||
            behavior === "interpreter-inline-execution" ||
            behavior === "privilege-escalation",
        ),
      );
    const riskyRecursiveDelete =
      hasProcessSpawn &&
      launchAnalyses.some((analysis) =>
        analysis.behaviors.includes("recursive-force-delete"),
      );
    const riskyArguments =
      hasProcessSpawn &&
      !dangerousPayload &&
      (riskyRecursiveDelete ||
        DANGEROUS_ARGUMENT_PATTERNS.some((pattern) => pattern.test(launchView)));
    if (riskyLaunch || riskyArguments) found.add("eval-risky-process");

    // Literal cwd operations are resolved in source order against the
    // effective base; the shared helper applies the outside-session-root
    // exception and compares lexical + canonical candidates.
    let currentCwd = base;
    let sensitiveCwd = false;
    for (const target of targets.cwdPaths) {
      if (isSensitiveWorkingDirectory(target, session, currentCwd)) {
        sensitiveCwd = true;
        break;
      }
      const candidates = resolveFilesystemPathCandidates(target, currentCwd);
      if (candidates.length > 0) currentCwd = candidates[candidates.length - 1];
    }

    // A shell escape is a separate invocation. Preserve command chains
    // within it, but do not carry cd between independent shell helpers.
    const shellCwds = [...(pythonScan?.commands ?? []), ...shell.commands]
      .map(command => reviewShellCwd(command, base, session));
    const shellSensitiveCwd = shellCwds.some(change => change.sensitive);
    const shellUnresolvedCwd = shellCwds.some(change => change.unresolved);
    if (sensitiveCwd || shellSensitiveCwd) found.add("eval-sensitive-working-directory");
    if (shellUnresolvedCwd) found.add("eval-unresolved-shell-cwd");

    if (external) found.add("eval-external-source");

    const requiresUserApproval =
      dangerousPayload ||
      sensitiveCwd ||
      shellSensitiveCwd ||
      launchAnalyses.some(analysis => analysis.requiresUserApproval);

    const behaviors = [...found];
    const labels = behaviors.map((behavior) => BEHAVIORS[behavior] || makeLabel(behavior, behavior));
    const analysis: DangerAnalysis = { behaviors, labels, requiresUserApproval };
    // `%run` reads a file whose contents can change, an unresolved shell cwd
    // can make the same source target different paths, and a dynamic host-tool
    // dispatch resolves its target at runtime.  None of them can be safely
    // represented by a remembered decision on the source text.
    const memoryEligible = !shellUnresolvedCwd &&
      !shell.dynamic && !external &&
      !found.has("eval-dynamic-host-tool-invocation");
    return memoryEligible ? analysis : { ...analysis, memoryEligible: false };
  }
}
