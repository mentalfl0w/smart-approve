/**
 * Smart Approve — shared approval gate (template method).
 *
 * ToolGate owns the decision pipeline that was previously bash-only:
 *
 *   safe pass-through -> allow-list/user decision -> model review
 *   -> remember -> delegate
 *
 * Concrete gates (bash, eval) supply the tool-specific hooks:
 * analyze() / buildKey() / delegate(), plus the schema and subject
 * extraction.  The flow itself never varies, so every covered tool gets
 * identical approval semantics.  There is no static veto: an operation that
 * matches a critical behavior always asks the user (and blocks only when no
 * UI can present the question).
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
import { inspectCommand } from "../approval/semantic-scope";
import { reviewSignal, sessionIdOf } from "../runtime/session";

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
  | { allowed: true }
  | { allowed: false; result: AgentToolResult };

/** Tool update callback, matching ToolDefinition.execute's onUpdate. */
export type ToolUpdateCallback =
  ((update: { content: unknown[]; details?: unknown }) => void) | undefined;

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

    const { logger, lang } = this.deps;
    const subject = this.extractSubject(params);
    if (!subject.trim()) return { allowed: true };

    const effectiveCwd = this.resolveCwd(params, ctx);
    logger.log(`${this.toolName}: cwd=${effectiveCwd} hasUI=${ctx.hasUI}`);

    const analysis = this.analyze(subject, params, ctx);
    if (!analysis.behaviors.length && !analysis.requiresUserApproval) {
      return { allowed: true };
    }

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
    const inspection = this.toolName === "bash" && !analysis.requiresUserApproval
      ? inspectCommand(subject, effectiveCwd, ctx.cwd) : undefined;
    const direct = origin === "tool" && !named && !writes.length ? inspection : undefined;
    const danger = inspection?.critical ?? analysis;
    const label = danger.labels[0]?.[lang] || danger.labels[0]?.en || "danger";
    const subjectLabel = this.subjectDisplayLabel();
    const aliases = [...new Set(writes.filter(write => write.paths.length > 1).map(describePath))];
    const evidence = aliases.length ? [subject, "", ...aliases].join("\n") : subject;
    const key = this.buildKey(subject, params);
    const scopedKey = writes.length ? JSON.stringify([key, writes.map(write => write.paths)]) : key;
    const outcome = await this.approval.decide(
      {
        toolName: this.toolName,
        label,
        subjectLabel,
        promptSubject: evidence,
        writes,
        promptSubjectLabel: this.promptSubjectLabel(),
        displaySubject: evidence,
        scopeExclusion: direct?.reason,
        semantic: direct?.scope && direct.form ? {
          form: direct.form, scope: direct.scope, operations: direct.operations,
          workflowRange: plain && direct.workflowRange
            ? { ...direct.workflowRange, hostTimeout: timeout } : undefined,
        } : undefined,
        cwdUnchanged: () => this.resolveCwd(params, ctx) === effectiveCwd,
        behaviorLabels: danger.labels.map((item) => item[lang] || item.en),
        grants: analysis.memoryEligible === false ? [] : [scopedKey],
        cwd: effectiveCwd,
        rememberScope: this.rememberScope,
        manualReview: danger.requiresUserApproval ? "critical" : undefined,
      },
      ctx,
      signal,
    );
    if (outcome.allowed) return { allowed: true };
    return { allowed: false, result: outcome.result };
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
    if (!this.extractSubject(params).trim()) {
      this.deps.logger.log(`${this.toolName}: empty subject, passing through`);
      return this.onEmpty(params, signal, onUpdate, ctx);
    }
    this.deps.logger.log(`${this.toolName}: approved, delegating to native`);
    return this.delegate(params, signal, onUpdate, ctx);
  }
}
