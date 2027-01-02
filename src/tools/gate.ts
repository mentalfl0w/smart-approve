/** Shared Bash and Eval checks. Native execution belongs to the host. */
import type {
  ExtensionCtx,
  AgentToolResult,
  DangerAnalysis,
  HostToolInfo,
} from "../types";
import { describePath, type PathMatcher } from "../analysis/write-scope";
import type { ApprovalDeps, Approved } from "../approval/flow";
import { ApprovalFlow, cancelledResult } from "../approval/flow";
import { logReview } from "../approval/policy";
import { inspectCommand, possibleTaskAction } from "../approval/semantic-scope";
import { reviewSignal, sessionIdOf, type RestartUse } from "../runtime/session";
import * as path from "node:path";
import { realpathSync, statSync } from "node:fs";
import { ProtectedPathMatcher, resolveFilesystemPathCandidates } from "../analysis/paths";
import { shellWords } from "../analysis/shell/syntax";
import { contradictsRead } from "../analysis/shell/effects";
import { implicitWorkspace } from "../models/compact";

export type {
  AllowListLike,
  ContextGathererLike,
  ModelInvokerLike,
} from "../approval/flow";

/** Shared collaborators injected into every gate instance. */
export interface GateDeps extends ApprovalDeps {
  isEnabled?: (ctx: ExtensionCtx) => boolean;
  protectedPathMatcher?: PathMatcher;
  /** Live host tool inventory.  Eval uses it to recognize nested MCP calls
   *  and MCP namespace globals; read lazily because MCP tools connect after
   *  session start. */
  hostTools?: () => readonly HostToolInfo[];
}

export type GateAuthorization =
  | (Omit<Approved, "source"> & { source?: Approved["source"] })
  | { allowed: false; result: AgentToolResult };

function taskStop(reason: string, text: string, missing?: "script" | "trace"): AgentToolResult {
  return {
    content: [{ type: "text", text }], isError: true,
    details: missing ? { blocked: true, reason, missing } : { blocked: true, reason },
  };
}

// Use complete forms. A log read somewhere in a command does not exclude
// a second operation, an output redirect, or a different pipeline.
function onlyLogReads(call: ReturnType<typeof inspectCommand>): boolean {
  if (!Number.isFinite(call.logLines) || call.critical) return false;
  if (call.workflowRange) return true;
  const reads = call.turnReads?.reads ?? (call.form && (call.scope === "docker" || call.scope === "journalctl") ? [call.form] : []);
  return reads.length > 0 && reads.every(r => !r.preview && (r.limit?.option === "--tail" || r.limit?.option === "--lines"));
}

const sensitivePaths = new ProtectedPathMatcher();

function inside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Static evidence for literal local reads, including a pre-dispatch file check. */
function lowImpactBash(subject: string, cwd: string, workspace: string, matcher?: PathMatcher, pinFiles = false): (() => boolean) | undefined {
  if (!/^[ \tA-Za-z0-9_./-]+$/.test(subject)) return;
  const words = shellWords(subject);
  if (!words) return;
  const [command, ...args] = words;
  if (pinFiles && (command !== "cat" || args.length !== 1)) return;
  const status = command === "git" && args.length === 1 && args[0] === "status";
  const version = ["node", "npm", "pnpm", "yarn", "bun", "python", "python3", "git"].includes(command) &&
    args.length === 1 && (args[0] === "--version" ||
      (args[0] === "-v" && command !== "python" && command !== "python3"));
  if (!status && !version && (command !== "cat" || !args.length ||
      args.some(file => file.startsWith("-") || path.isAbsolute(file) || file.split("/").includes("..")))) return;
  const roots = resolveFilesystemPathCandidates(workspace, workspace);
  const dir = resolveFilesystemPathCandidates(cwd, workspace).at(-1);
  const root = roots.at(-1);
  if (!dir || !root || !inside(dir, root)) return;
  const files = command === "cat" ? args : [];
  const targets: string[] = [];
  const versions: string[] | undefined = pinFiles ? [] : undefined;
  // Resolve actual files, not hypothetical missing paths. A symlink may
  // change while the reviewer is running or waiting for dispatch.
  const unchanged = (): boolean => {
    try {
      if (resolveFilesystemPathCandidates(cwd, workspace).at(-1) !== dir) return false;
      for (const [i, file] of files.entries()) {
        const target = realpathSync.native(path.join(cwd, file));
        if (!inside(target, root) || (targets[i] !== undefined && targets[i] !== target)) return false;
        const fileStat = statSync(target);
        if (!fileStat.isFile()) return false;
        if (versions) {
          const version = `${fileStat.dev}:${fileStat.ino}:${fileStat.size}:${fileStat.mtimeMs}:${fileStat.ctimeMs}`;
          if (versions[i] !== undefined && versions[i] !== version) return false;
          versions[i] = version;
        }
        const paths = [path.resolve(cwd, file), target];
        if (sensitivePaths.isProtected(file, cwd, paths) || matcher?.isProtected(file, cwd, paths)) return false;
        targets[i] = target;
      }
      return true;
    } catch {
      return false;
    }
  };
  return unchanged() ? unchanged : undefined;
}

/** Exact decisions must not persist for destructive or indirect operations. */
function reusableOperation(tool: string, subject: string, danger: DangerAnalysis): boolean {
  if (danger.requiresUserApproval || danger.memoryEligible === false ||
      danger.writes?.some(write => write.protected || write.system) ||
      danger.behaviors.some(id => /^(?:git-|recursive-force-delete|docker-destroy|kubectl-delete|permission-change|dd-write|force-kill|analysis-limit)/.test(id))) return false;
  if (tool !== "eval") return true;
  // The host inventory identifies MCP calls even when the cell uses a
  // namespace alias. It does not attest that a method is read-only.
  if (danger.behaviors.some(id => id === "eval-mcp-tool-invocation" || id === "eval-host-tool-invocation" ||
      /dangerous-payload|dynamic|external|protected|system/.test(id))) return false;
  return !/\b(?:unlink(?:Sync)?|rm(?:Sync)?|rmdir(?:Sync)?|remove(?:dirs)?|rmtree|delete|rename(?:Sync)?|truncate(?:Sync)?|push|post|put|patch)\b/i.test(subject);
}

export abstract class ToolGate {
  private readonly approval: ApprovalFlow;

  // Public so concrete gates can be constructed by the orchestrator and
  // tests; the class is abstract, so it cannot be instantiated directly.
  constructor(protected readonly deps: GateDeps) {
    this.approval = new ApprovalFlow(deps);
  }

  // ── Tool identity (per concrete gate) ──────────────────────────────

  abstract readonly toolName: string;
  /** "both" = session+permanent remember; "session" = session only. */
  protected abstract readonly rememberScope: "session" | "both";

  // ── Tool-specific hooks (per concrete gate) ────────────────────────

  /** Extract the analyzable subject string from raw tool params. */
  protected abstract extractSubject(params: unknown): string;
  /** Working directory used for allowlist scoping. */
  protected abstract resolveCwd(params: unknown, ctx: ExtensionCtx): string;
  /** Per-tool behavior analysis. */
  protected abstract analyze(subject: string, params: unknown, ctx: ExtensionCtx): DangerAnalysis;
  /** Allowlist key derived from the subject. */
  protected abstract buildKey(subject: string, params?: unknown): string;
  /** Display label for the subject ("Command" / "Code"). */
  protected abstract subjectDisplayLabel(): string;

  async authorize(
    params: unknown,
    signal: AbortSignal | undefined,
    ctx: ExtensionCtx,
    origin: "tool" | "proc" = "tool",
    afterSuccess?: (save: () => void) => void,
  ): Promise<GateAuthorization> {
    if (signal?.aborted || ctx.signal?.aborted) return { allowed: false, result: cancelledResult() };
    if (!(this.deps.isEnabled?.(ctx) ?? this.deps.config.enabled)) return { allowed: true };

    const { logger, lang, t } = this.deps;
    const subject = this.extractSubject(params);
    const linked = this.deps.lifetimes?.linked(ctx);
    if (!subject.trim() && !linked) return { allowed: true };

    const effectiveCwd = this.resolveCwd(params, ctx);
    logger.log(`${this.toolName}: cwd=${effectiveCwd} hasUI=${ctx.hasUI}`);

    const analysis = this.analyze(subject, params, ctx);
    const bash = this.toolName === "bash";
    const config = this.deps.config;
    const pass = !analysis.behaviors.length && !analysis.requiresUserApproval && !config.reviewAll &&
      !(bash && origin === "tool" && config.mode === "auto" && this.deps.explicitConsentReview && implicitWorkspace(subject));
    const taskScoped = config.taskScopedApprovals === true;
    const strictLogs = config.requireTurnApprovalForLogs === true;
    const logs = logReview(config);
    const checkTask = bash && (logs !== "normal" ||
      (possibleTaskAction.test(subject) && this.deps.lifetimes));
    const inspection = bash && (checkTask || (!pass && !analysis.requiresUserApproval))
      ? inspectCommand(subject, effectiveCwd, ctx.cwd) : undefined;
    const lines = inspection?.logLines;
    const restart = inspection?.restart;
    const seconds = inspection?.traceSeconds;
    const diagnostic = inspection?.script || seconds !== undefined;
    const checkLimits = linked || restart || lines !== undefined || diagnostic;
    let restartReview = false;
    let use: RestartUse | undefined;
    const reviewLogs = lines !== undefined && logs !== "normal";
    const writes = analysis.writes ?? [];
    const input = typeof params === "object" && params !== null ? params as Record<string, unknown> : undefined;
    const named = !!input?.name;
    // Exclude explicit background, PTY and output forwarding requests.
    // Keep an omitted timeout distinct from any explicit value, including zero.
    const timeout = input?.timeout;
    const plain = (input?.pty === undefined || input.pty === false) &&
      (input?.async === undefined || input.async === false) &&
      (input?.notify === undefined || (typeof input.notify === "string" && !input.notify.trim())) &&
      (timeout === undefined || (typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0));
    const direct = origin === "tool" && !named && !writes.length && !analysis.requiresUserApproval ? inspection : undefined;
    const outputs = !linked && logs === "normal" && !config.reviewAll &&
      config.mode === "interactive" && timeout === undefined;
    const rawCountRead = outputs ? direct?.rawCountRead : undefined;
    const outputReads = outputs ? direct?.outputReads : undefined;
    const workflow = direct?.turnReads ?? direct?.workflowRange ?? rawCountRead ?? outputReads;
    const standard = plain && input && (linked || restart || !!workflow) && (input.cwd === undefined || typeof input.cwd === "string") &&
      Object.keys(input).every(key => ["command", "cwd", "timeout", "pty", "async", "notify"].includes(key));
    // The event path may share mutable arguments with the caller.
    const taskOperation = bash && origin === "tool" && this.deps.explicitConsentReview === true &&
      config.mode === "auto" && !linked && !checkLimits && !analysis.requiresUserApproval && !pass;
    const original = input && (checkLimits || (standard && workflow) || taskOperation) ? Object.entries(input) : undefined;
    const sameArgs = () => !original || (!!input && Object.keys(input).length === original.length &&
      original.every(([key, value]) => Object.hasOwn(input, key) && input[key] === value));
    let parentSignal: AbortSignal | undefined;
    const policyChanged = () => checkLimits && (
      (config.taskScopedApprovals === true) !== taskScoped ||
      (lines !== undefined && (config.requireTurnApprovalForLogs === true) !== strictLogs)
    );
    const checkLimit = (initial = false): AgentToolResult | undefined => {
      if (!checkLimits) return;
      if (policyChanged() || this.extractSubject(params) !== subject || !sameArgs()) return cancelledResult();
      if (!this.deps.lifetimes) return;
      const life = this.deps.lifetimes;
      try {
        if (ctx.hasPendingMessages?.() === true) {
          life.workflowReady(ctx); // Retire a previously active range as usual.
          return cancelledResult();
        }
      } catch {
        life.invalidateTurn(sessionIdOf(ctx));
        return cancelledResult();
      }
      const guard = life.taskGuard(ctx);
      if (!guard || parentSignal?.aborted || (linked && !guard.signal)) return cancelledResult();
      parentSignal = guard.signal;
      const { max } = guard;
      if (linked && guard.delegateLogsOnly && !(standard && direct && onlyLogReads(direct))) {
        return taskStop("task-delegation", t.delegateLogsOnly);
      }
      if (restart && guard.restart) {
        if (!standard || !direct || subject !== guard.restart || (linked && !guard.once?.child)) {
          return taskStop("task-restart", t.restartBlocked);
        }
        const available = guard.once && !guard.once.spent ? guard.once : undefined;
        if (initial) {
          restartReview = true;
          use = available;
        } else if (!restartReview || use !== available) return cancelledResult();
      } else if (restartReview) return cancelledResult();
      if (lines !== undefined && lines > max) return taskStop("task-limit", t.logLimit(max));
      if (inspection?.script && guard.script === "deny") return taskStop("task-script", t.scriptBlocked);
      if (seconds !== undefined && guard.traceSeconds !== undefined && seconds > guard.traceSeconds) {
        return taskStop("task-trace", t.traceLimit(guard.traceSeconds));
      }
      // Neither host binds a path to reviewed bytes or attests the effective
      // recording conditions. A remembered command or a model cannot do that.
      if (inspection?.script && guard.script) return taskStop("missing-fact", t.missingFact("script"), "script");
      if (seconds !== undefined && guard.traceSeconds !== undefined) return taskStop("missing-fact", t.missingFact("trace"), "trace");
    };
    const blocked = checkLimit(true);
    if (blocked) return { allowed: false, result: blocked };
    const consent = origin === "tool" && this.deps.explicitConsentReview === true;
    // Static risk and user intent are separate. Preserve task limits and mandatory checks above.
    const taskReview = consent && taskScoped && config.mode === "auto" && ctx.hasUI && ctx.agent?.kind === "main" && !linked;
    if (pass && !taskReview && !reviewLogs && !restartReview) {
      return { allowed: true, commit: checkLimits ? checkLimit : undefined };
    }

    // A log scope cannot validate mutable helper contents, recording settings or a restart.
    // Mandatory stops and missing evidence have already been checked above.
    const fresh = taskScoped && (diagnostic || restart) && !pass;
    const danger = analysis.requiresUserApproval ? analysis : inspection?.critical ?? analysis;
    const reusable = !danger.requiresUserApproval && (restartReview ||
      (!inspection?.oneShot && reusableOperation(this.toolName, subject, analysis)));
    const localRead = origin === "tool" && bash && plain && !named &&
      !reviewLogs && !restart && !diagnostic && !linked && !writes.length && !danger.requiresUserApproval ? input : undefined;
    const lowImpact = config.mode === "auto" && localRead &&
      Object.keys(localRead).every(key => ["command", "cwd", "timeout", "pty", "async", "notify"].includes(key)) &&
      lowImpactBash(subject, effectiveCwd, ctx.cwd || process.cwd(), this.deps.protectedPathMatcher);
    // Some RPC clients serialize absent optional arguments as null.
    const readCandidate = taskOperation && !taskReview && !writes.length && !danger.requiresUserApproval &&
      !!input && Object.keys(input).every(key => ["command", "timeout", "pty", "notify", "name", "ready"].includes(key)) &&
      input.notify == null && input.name == null && input.ready == null &&
      (input.pty == null || input.pty === false) &&
      (timeout == null || (typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0)) &&
      !contradictsRead(subject, danger.behaviors, !!lowImpact);
    const turnRead = consent && config.mode === "interactive" &&
      config.rememberDecisions && ctx.hasUI && ctx.ui.select && localRead && !fresh && !danger.behaviors.length &&
      Object.keys(localRead).every(key => key === "command" || key === "cwd")
      ? lowImpactBash(subject, effectiveCwd, ctx.cwd || process.cwd(), this.deps.protectedPathMatcher, true) : undefined;
    const neutral = !danger.labels.length && (taskReview || config.reviewAll);
    const label = danger.labels[0]?.[lang] || danger.labels[0]?.en || (neutral ? t.reviewAllLabel : "danger");
    const title = neutral ? t.reviewAllTitle : undefined;
    const subjectLabel = this.subjectDisplayLabel();
    const aliases = [...new Set(writes.filter(write => write.paths.length > 1).map(describePath))];
    const evidence = aliases.length ? [subject, "", ...aliases].join("\n") : subject;
    const key = this.buildKey(subject, params);
    const scopedKey = writes.length ? JSON.stringify([key, writes.map(write => write.paths)]) : key;
    // Retire stale ranges before starting the current review, so the caller
    // can still choose an ordinary one-shot or exact approval.
    const scoped = !!(logs === "task" &&
      standard && timeout === undefined && direct?.turnReads?.reads.length === 1 &&
      !direct.turnReads.reads[0].preview && direct.turnReads.reads[0].limit?.option === "--tail" && direct.turnReads.reads[0].target &&
      direct.turnReads.reads[0].limit.max === lines && !direct.critical);
    const life = this.deps.lifetimes;
    const guard = scoped && life ? life.taskGuard(ctx) : undefined;
    const parentRead = linked && !ctx.hasUI && guard?.delegateLogsOnly ? guard.parentRead : undefined;
    const queueClear = () => { try { return ctx.hasPendingMessages?.() === false; } catch { return false; } };
    const childMatch = !!(parentRead && parentRead.command === subject && parentRead.cwd === effectiveCwd &&
      parentRead.model === config.model && config.rememberDecisions && queueClear());
    const reads = standard && direct?.turnReads
      ? { ...direct.turnReads, ...(scoped ? { taskRead: true as const } : {}), hostTimeout: timeout } : undefined;
    const rangeReady = standard && workflow && this.deps.lifetimes?.workflowReady(ctx);
    const taskRange = !!(consent && taskScoped && !strictLogs && !config.reviewAll && reviewLogs &&
      rangeReady && !linked && ctx.agent?.kind === "main" && reusable && !fresh);
    const restartDialog = linked && use?.child && !ctx.hasUI ? use.dialog : undefined;
    const actor = restartDialog && ctx.agent?.id;
    const outcome = await this.approval.decide(
      {
        toolName: this.toolName,
        lowImpact: !!lowImpact && !taskReview,
        taskOperation: taskOperation && !danger.requiresUserApproval,
        readCandidate,
        retryInput: pass && taskReview && plain && !named && !checkLimits && !writes.length && input &&
          Object.values(input).every(v => typeof v === "string" || typeof v === "boolean" || Number.isFinite(v)) ? input : undefined,
        turnRead,
        consent, afterSuccess,
        reviewLogs, taskRange, childMatch, discloseChild: !!(scoped && !linked && guard?.delegateLogsOnly && life?.canDelegateRead(ctx)),
        restartDialog,
        taskChanged: parentSignal || restart || diagnostic ? () => !!checkLimit() : undefined,
        label,
        subjectLabel,
        promptSubject: evidence,
        writes,
        displaySubject: actor && /^[\w.-]{1,80}$/.test(actor) ? `${evidence}\nsubagent = ${actor}` : evidence,
        scopeExclusion: direct?.reason,
        semantic: direct?.scope && direct.form ? {
          form: direct.form, scope: direct.scope, operations: direct.operations,
          turnReads: rangeReady ? reads : undefined,
          outputReads: rangeReady ? outputReads : undefined,
          rawCountRead: rangeReady ? rawCountRead : undefined,
          workflowRange: rangeReady && direct.workflowRange
            ? { ...direct.workflowRange, hostTimeout: timeout } : undefined,
        } : undefined,
        cwdUnchanged: () => !policyChanged() && (!lowImpact || lowImpact()) &&
          (!taskRange || (ctx.agent?.kind === "main" && config.taskScopedApprovals === true && !config.reviewAll && !config.requireTurnApprovalForLogs)) &&
          (!(rawCountRead || outputReads) || (!config.reviewAll && config.mode === "interactive")) && (!scoped || logReview(config) === "task") &&
          (!childMatch || (config.rememberDecisions && config.model === parentRead?.model && !ctx.hasUI &&
            life?.taskGuard(ctx)?.parentRead === parentRead && queueClear())) &&
          this.resolveCwd(params, ctx) === effectiveCwd &&
          (this.toolName !== "bash" || this.extractSubject(params) === subject) &&
          sameArgs(),
        behaviorLabels: danger.labels.map((item) => item[lang] || item.en),
        title,
        grants: fresh || !reusable || (restartReview && !use) ? [] : [scopedKey],
        cwd: effectiveCwd,
        rememberScope: this.rememberScope,
        manualReview: restartReview ? "restart" : fresh ? "task" : danger.requiresUserApproval ? "critical" : undefined,
      },
      ctx,
      reviewSignal(signal, parentSignal),
    );
    if (!outcome.allowed) return { allowed: false, result: outcome.result };
    if (!restartReview) return outcome;
    let committed = false;
    return { ...outcome, commit: () => {
      if (committed) return cancelledResult();
      const stopped = outcome.commit?.();
      if (stopped) return stopped;
      // Last synchronous step before dispatch. A failed native call may
      // already have changed the service, so never refund the use.
      if (use?.spent) return cancelledResult();
      if (use) use.spent = true;
      committed = true;
    } };
  }
}
