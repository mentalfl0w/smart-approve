/**
 * Smart Approve — shared approval gate (template method).
 *
 * ToolGate owns the decision pipeline that was previously bash-only:
 *
 *   safe pass-through (unless reviewAll) -> allow-list/user decision -> model review
 *   -> remember -> delegate
 *
 * Concrete gates (bash, eval) supply the tool-specific hooks:
 * analyze() / buildKey() / delegate(), plus the schema and subject
 * extraction.  The flow itself never varies, so every covered tool gets
 * identical approval semantics. User-imposed task limits precede all grants
 * and review modes. A limit can never authorize a command.
 */

import type {
  ExtensionAPI,
  ExtensionCtx,
  AgentToolResult,
  DangerAnalysis,
  ZodLike,
  HostToolInfo,
} from "../types";
import { describePath, type PathMatcher } from "../analysis/write-scope";
import type { ApprovalDeps } from "../approval/flow";
import { ApprovalFlow, cancelledResult } from "../approval/flow";
import { logReview } from "../approval/policy";
import { inspectCommand, possibleTaskAction } from "../approval/semantic-scope";
import { reviewSignal, sessionIdOf, type RestartUse } from "../runtime/session";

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
  | { allowed: true; commit?: () => AgentToolResult | undefined }
  | { allowed: false; result: AgentToolResult };

/** Tool update callback, matching ToolDefinition.execute's onUpdate. */
export type ToolUpdateCallback =
  ((update: { content: unknown[]; details?: unknown }) => void) | undefined;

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

export abstract class ToolGate {
  private readonly approval: ApprovalFlow;

  // Public so concrete gates can be constructed by the orchestrator and
  // tests; the class is abstract, so it cannot be instantiated directly.
  constructor(protected readonly deps: GateDeps) {
    this.approval = new ApprovalFlow(deps);
  }

  // ── Tool identity (per concrete gate) ──────────────────────────────

  /** Tool name; must shadow a native built-in for delegation to work. */
  abstract readonly toolName: string;
  protected abstract readonly toolLabel: string;
  protected abstract readonly toolDescription: string;
  /** Mirrors the native tool's strict flag (undefined = not set). */
  protected get strict(): boolean | undefined { return undefined; }
  /** "both" = session+permanent remember; "session" = session only. */
  protected abstract readonly rememberScope: "session" | "both";

  // ── Tool-specific hooks (per concrete gate) ────────────────────────

  /** zod schema builder (the host-injected zod is passed in). */
  protected abstract buildSchema(z: ZodLike): unknown;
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
  /** LLM prompt section label for the subject. */
  protected abstract promptSubjectLabel(): string;
  /** Run the native tool with the original params. */
  protected abstract delegate(
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ToolUpdateCallback,
    ctx: ExtensionCtx,
  ): Promise<AgentToolResult>;
  /** Empty-subject path; default passes through to the native tool. */
  protected onEmpty(
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ToolUpdateCallback,
    ctx: ExtensionCtx,
  ): Promise<AgentToolResult> {
    return this.delegate(params, signal, onUpdate, ctx);
  }

  // ── Registration ───────────────────────────────────────────────────

  /** Register a same-name tool gate, reusing the native tool's live schema when supplied. */
  register(pi: ExtensionAPI, nativeTool?: Pick<HostToolInfo, "description" | "parameters">): void {
    pi.registerTool({
      name: this.toolName,
      label: this.toolLabel,
      description: nativeTool?.description
        ? `${nativeTool.description}\n\n${this.toolDescription}`
        : this.toolDescription,
      parameters: nativeTool?.parameters ?? this.buildSchema(pi.zod),
      approval: "exec",
      strict: this.strict,
      execute: (_toolCallId, params, signal, onUpdate, ctx) =>
        this.execute(params, signal, onUpdate, ctx),
    });
  }

  // ── Template method: the shared decision pipeline ──────────────────

  async authorize(
    params: unknown,
    signal: AbortSignal | undefined,
    ctx: ExtensionCtx,
    origin: "tool" | "proc" = "tool",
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
    const pass = !analysis.behaviors.length && !analysis.requiresUserApproval && !this.deps.config.reviewAll;
    const bash = this.toolName === "bash";
    const config = this.deps.config;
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
    const original = input && (checkLimits || (standard && workflow)) ? Object.entries(input) : undefined;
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
    // Reviewed calls already recheck the active branch and input signal on commit.
    if (pass && !reviewLogs && !restartReview) return { allowed: true, commit: checkLimits ? checkLimit : undefined };

    // A log scope cannot validate mutable helper contents, recording settings or a restart.
    // Mandatory stops and missing evidence have already been checked above.
    const fresh = taskScoped && (diagnostic || restart) && !pass;
    const danger = analysis.requiresUserApproval ? analysis : inspection?.critical ?? analysis;
    const emptyLabels = danger.labels.length === 0;
    const label = danger.labels[0]?.[lang] || danger.labels[0]?.en
      || (this.deps.config.reviewAll ? this.deps.t.reviewAllLabel : "danger");
    const title = emptyLabels && this.deps.config.reviewAll ? this.deps.t.reviewAllTitle : undefined;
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
    const restartDialog = linked && use?.child && !ctx.hasUI ? use.dialog : undefined;
    const actor = restartDialog && ctx.agent?.id;
    const outcome = await this.approval.decide(
      {
        toolName: this.toolName,
        reviewLogs, childMatch, discloseChild: !!(scoped && !linked && guard?.delegateLogsOnly && life?.canDelegateRead(ctx)),
        restartDialog,
        taskChanged: parentSignal || restart || diagnostic ? () => !!checkLimit() : undefined,
        label,
        subjectLabel,
        promptSubject: evidence,
        writes,
        promptSubjectLabel: this.promptSubjectLabel(),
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
        cwdUnchanged: () => !policyChanged() && (!(rawCountRead || outputReads) || (!config.reviewAll && config.mode === "interactive")) && (!scoped || logReview(config) === "task") &&
          (!childMatch || (config.rememberDecisions && config.model === parentRead?.model && !ctx.hasUI &&
            life?.taskGuard(ctx)?.parentRead === parentRead && queueClear())) &&
          this.resolveCwd(params, ctx) === effectiveCwd &&
          (this.toolName !== "bash" || this.extractSubject(params) === subject) &&
          sameArgs(),
        behaviorLabels: danger.labels.map((item) => item[lang] || item.en),
        title,
        grants: fresh || analysis.memoryEligible === false || (restartReview && !use) ? [] : [scopedKey],
        cwd: effectiveCwd,
        rememberScope: this.rememberScope,
        manualReview: restartReview ? "restart" : fresh ? "task" : danger.requiresUserApproval ? "critical" : undefined,
      },
      ctx,
      reviewSignal(signal, parentSignal),
    );
    if (!outcome.allowed) return { allowed: false, result: outcome.result };
    if (!restartReview) return { allowed: true, commit: outcome.commit };
    let committed = false;
    return { allowed: true, commit: () => {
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

  async execute(
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ToolUpdateCallback,
    ctx: ExtensionCtx,
  ): Promise<AgentToolResult> {
    signal = reviewSignal(signal, ctx.signal, this.deps.lifetimes?.signal(sessionIdOf(ctx)));
    const authorization = await this.authorize(params, signal, ctx);
    if (!authorization.allowed) return authorization.result;
    if (signal?.aborted) return cancelledResult();
    const stopped = authorization.commit?.();
    if (stopped) return stopped;
    if (!this.extractSubject(params).trim()) {
      this.deps.logger.log(`${this.toolName}: empty subject, passing through`);
      return this.onEmpty(params, signal, onUpdate, ctx);
    }
    this.deps.logger.log(`${this.toolName}: approved, delegating to native`);
    return this.delegate(params, signal, onUpdate, ctx);
  }
}
