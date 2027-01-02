import { createHash } from "node:crypto";
import type { EvidenceRequest, ReviewContext } from "../models/context";
import { isAbsolute, relative, sep } from "node:path";
/**
 * Smart Approve — shared approval decision flow.
 *
 * One flow for every covered entry point (Bash, Eval, protected-path file
 * tools, and proc stdin routed through a gate):
 *
 *   exact grants -> UI requirements -> confirmed scopes -> model advice
 *   -> auto verdict by threshold, or interactive dialog -> remember.
 *
 * The flow never treats "statically undeterminable" as a decision by itself:
 * dynamic paths, MCP dispatch, and protected files all reach the model (or
 * the user) instead of being auto-approved by a regex fallback.
 */

import type { ManagedRule } from "./rule-types";
import type { CommandEvidence, ScopeExclusion } from "./semantic-scope";
import { describeForms } from "./command-form";
import { DIALOG, inReviewTurn } from "./queue";
import type { AllowList, GrantSubject } from "./allowlist";
import { unchangedWrites, type WriteTarget } from "../analysis/write-scope";
import type { AgentToolResult, ExtensionCtx, RiskAnalysis } from "../types";
import type { ChatReview, ReviewEvidence } from "../models/reviewer";
import { modelExplanation, policyExplanation, rememberReview } from "./explanation";
import { projectRoot, type RuleReview, type SemanticRules } from "./semantic";
import { reviewSuggestion } from "../runtime/rule-command";
import { reviewSignal, sessionIdOf, watchReviewHistory, type RestartDialog, type SessionLifetimes } from "../runtime/session";
import type { SmartApproveConfig } from "../runtime/config";
import { logReview, preapprovalEnabled, turnReadsEnabled, requiresRiskReview, reviewPlan, usesModel, type AutoDecisionPolicy, type NoUIReason, type PolicyDecision } from "./policy";
import type { LoggerLike } from "../runtime/logger";
import type { I18n, Lang } from "../i18n";
import { confirmWithRemember, formatReviewBody } from "./dialog";

/** Narrow collaborator contracts (dependency inversion): concrete classes
 *  satisfy these structurally; tests can supply stubs. */
export type AllowListLike = Pick<AllowList, "unapproved" | "rememberSession" | "rememberPermanent">;

export interface ContextGathererLike {
  gather(ctx: ExtensionCtx, maxChars: number, request?: EvidenceRequest): ReviewContext;
}

interface Coverage {
  complete: boolean;
  detail: string;
  context?: ReviewContext;
  repeatedStop?: boolean;
  rememberStop?: () => void;
}

export interface ModelInvokerLike {
  canAnalyze?(ctx: ExtensionCtx, selector: string): boolean;
  analyze(
    subject: string,
    tool: string,
    contextSection: ReviewContext,
    t: I18n,
    model: string,
    signal?: AbortSignal,
    ctx?: ExtensionCtx,
    chatReview?: ChatReview,
    evidence?: ReviewEvidence,
  ): Promise<RiskAnalysis | null>;
}

export interface ApprovalDeps {
  /** C′ consent review: ignore durable grants; only fresh turn-local consent can be reused. */
  explicitConsentReview?: boolean;
  /** The same single reviewer, with explicit constraints for stale legacy matches. */
  constraintReviewer?: ModelInvokerLike;
  rules?: SemanticRules;
  lifetimes?: SessionLifetimes;
  reviewSettingsSignal?: () => AbortSignal;
  config: SmartApproveConfig;
  allowList: AllowListLike;
  contextGatherer: ContextGathererLike;
  modelInvoker: ModelInvokerLike;
  policy: AutoDecisionPolicy;
  logger: LoggerLike;
  lang: Lang;
  t: I18n;
}

/** One reviewable operation.  `displaySubject` is what the user may see;
 *  `promptSubject` is the exact evidence handed to the model. */
export interface ApprovalRequest {
  consent?: boolean;
  afterSuccess?: (save: () => void) => void;
  toolName: string;
  /** Localized primary label, used in titles and decision reasons. */
  label: string;
  /** Localized subject label ("Command", "Code", "File"). */
  subjectLabel: string;
  /** Subject used by the model prompt. */
  promptSubject: string | (() => string);
  /** Some reviews must omit conversation excerpts even when globally enabled. */
  includeContext?: boolean;
  contentTruncated?: boolean;
  /** Positive static evidence, not the absence of a danger label. */
  lowImpact?: boolean;
  /** Direct automatic Bash review. A candidate still needs an affirmative model effect. */
  taskOperation?: boolean;
  readCandidate?: boolean;
  /** Only an ordinary direct task call can match a previous prohibition. */
  retryInput?: Record<string, unknown>;
  /** A stable, statically eligible exact local read for current-turn consent. */
  turnRead?: () => boolean;
  writes?: readonly WriteTarget[];
  /** Subject rendered in the confirmation dialog and block text. */
  displaySubject: string;
  /** Only a direct Bash command, never stdin, Eval or file evidence. */
  semantic?: CommandEvidence;
  scopeExclusion?: ScopeExclusion;
  cwdUnchanged?: () => boolean;
  /** A linked task can change independently of this session's history. */
  taskChanged?: () => boolean;
  behaviorLabels: string[];
  /** Each subject needs its own grant. An empty list disables memory. */
  grants: readonly GrantSubject[];
  /** Includes targets omitted from a partial file review because they already had grants. */
  requiredGrants?: readonly GrantSubject[];
  cwd: string;
  rememberScope: "session" | "both";
  /** Overrides the default "Dangerous command" dialog title. */
  title?: string;
  /** Only a person can approve these requests. A model verdict is advisory. */
  manualReview?: "critical" | "task" | "path-only" | "restart" | "truncated";
  /** Session and persistent grants cannot satisfy a turn-only log check. */
  reviewLogs?: boolean;
  /** Explicit, bounded read choices. Ordinary session and exact grants stay excluded. */
  taskRange?: boolean;
  childMatch?: boolean;
  discloseChild?: boolean;
  /** Explicit delegation can direct one confirmation to the root operator. */
  restartDialog?: RestartDialog;
}

export type ApprovalSource =
  | "allowlist"
  | "model"
  | "user"
  | "no-ui"
  | "no-verdict"
  | "grant-revoked"
  | "target-changed"
  | "aborted";

export function cancelledResult(): AgentToolResult {
  return { content: [{ type: "text", text: "(aborted)" }], details: { aborted: true } };
}

type Denial = { allowed: false; source: ApprovalSource; result: AgentToolResult };

export interface Approved {
  allowed: true;
  source: "allowlist" | "model" | "user";
  /** Stop holding the UI queue when OMP will check the decision later. */
  release?: () => void;
  current?: () => boolean;
  commit?: () => AgentToolResult | undefined;
}

export type ApprovalOutcome = Approved | Denial;

/** Per-session in-flight analysis count so parallel calls do not clear each
 *  other's status indicator. */
const activeAnalyses = new WeakMap<object, number>();

function beginAnalysisStatus(owner: object, ctx: ExtensionCtx, text: string): void {
  const active = (activeAnalyses.get(owner) ?? 0) + 1;
  activeAnalyses.set(owner, active);
  ctx.ui.setStatus("smart-approve", text);
}

function endAnalysisStatus(owner: object, ctx: ExtensionCtx): void {
  const active = Math.max(0, (activeAnalyses.get(owner) ?? 1) - 1);
  if (active === 0) {
    activeAnalyses.delete(owner);
    ctx.ui.setStatus("smart-approve", undefined);
  } else {
    activeAnalyses.set(owner, active);
  }
}

/**
 * Shared decision flow.  Stateless per call; collaborators are injected so
 * parallel calls cannot share per-request analysis state.
 */
type TurnReceipt = { anchor: string; current: () => boolean };

export class ApprovalFlow {
  // At most one restriction per tool and input. No positive verdict or raw content survives.
  private readonly stops = new WeakMap<AbortSignal, { key: string; settings: AbortSignal }>();
  private readonly turnGrants = new WeakMap<AbortSignal, Map<string, TurnReceipt | null>>();
  // The existing matcher only sees source IDs explicitly granted in this trial and turn.
  private readonly turnReadSources = new WeakMap<AbortSignal, { settings?: AbortSignal; actor?: ExtensionCtx["agent"]; ids: Set<string> } | null>();

  constructor(private readonly deps: ApprovalDeps) {}

  // Scope is still checked by AllowList/SemanticRules. This index only records
  // which scopes the operator actually saved under the current user input.
  private static readonly confirmed = new WeakMap<AbortSignal, Map<string, string>>();

  private exactKey(tool: string, cwd: string, subject: GrantSubject): string {
    return JSON.stringify([tool, cwd, typeof subject === "string" ? subject : subject.paths]);
  }

  private scopeKey(cwd: string, model: string, scope: string, forms: ManagedRule["forms"]): string {
    return JSON.stringify(["scope", cwd, model, scope, forms]);
  }

  private confirmScope(ctx: ExtensionCtx, key: string): void {
    const turn = this.deps.lifetimes?.pending(sessionIdOf(ctx));
    if (!turn || turn.aborted) return;
    try {
      const leaf = ctx.sessionManager?.getLeafId?.();
      if (!leaf || ctx.sessionManager?.getEntry?.(leaf)?.id !== leaf || ctx.hasPendingMessages?.() !== false) return;
      let grants = ApprovalFlow.confirmed.get(turn);
      if (!grants) ApprovalFlow.confirmed.set(turn, grants = new Map());
      grants.set(key, leaf);
    } catch { /* Saving the scope does not establish input continuity. */ }
  }

  private current(ctx: ExtensionCtx, key: string): boolean {
    const life = this.deps.lifetimes;
    if (!life) return true;
    const id = sessionIdOf(ctx);
    const grants = id && ApprovalFlow.confirmed.get(life.pending(id));
    const anchor = grants && grants.get(key);
    if (!anchor) return false;
    try {
      return ctx.hasPendingMessages?.() === false && !watchReviewHistory(ctx, true, anchor)();
    } catch { return false; }
  }

  currentExact(ctx: ExtensionCtx, tool: string, cwd: string, subject: GrantSubject): boolean {
    return this.current(ctx, this.exactKey(tool, cwd, subject));
  }

  private indexTurnRead(turn: AbortSignal, settings: AbortSignal | undefined, actor: ExtensionCtx["agent"], id?: string): boolean {
    let entry = this.turnReadSources.get(turn);
    if (turn.aborted || settings?.aborted || entry === null) return false;
    if (id === undefined) return true;
    if (!entry || entry.settings !== settings || entry.actor?.kind !== actor?.kind || entry.actor?.id !== actor?.id) {
      entry = { settings, actor: actor && { ...actor }, ids: new Set() };
      this.turnReadSources.set(turn, entry);
    }
    entry.ids.add(id);
    return true;
  }

  private writeTurnGrant(turn: AbortSignal, key: string, receipt: TurnReceipt | null): void {
    if (turn.aborted) return;
    let grants = this.turnGrants.get(turn);
    if (!grants) this.turnGrants.set(turn, grants = new Map());
    if (receipt === null || grants.get(key) !== null) grants.set(key, receipt);
  }

  async decide(
    request: ApprovalRequest,
    ctx: ExtensionCtx,
    signal?: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const { config, logger, t } = this.deps;
    const sessionId = sessionIdOf(ctx);
    const lifetime = this.deps.lifetimes?.signal(sessionId);
    const turns = this.deps.lifetimes;
    const turnSignal = turns?.pending(sessionId);
    const settings = this.deps.reviewSettingsSignal?.();
    signal = reviewSignal(signal, ctx.signal, lifetime, turnSignal, settings);
    // A direct SDK enqueue may precede message_start and skip input entirely.
    let initiallyQueued: boolean | undefined;
    try { initiallyQueued = ctx.hasPendingMessages?.(); } catch { return this.aborted(); }
    const consent = request.consent === true;
    // Structured task-log continuation is already a separate, explicit grant.
    // It is not general decision memory and never takes the automatic model path.
    const taskLog = consent && request.reviewLogs === true &&
      (request.semantic?.turnReads?.taskRead === true || request.childMatch === true);
    const trial = consent && !taskLog && !request.taskRange;
    const historyChanged = watchReviewHistory(ctx, trial);
    const canVerifyConsent = !trial || !!sessionId && initiallyQueued === false && !historyChanged();
    // On older hosts, keep restrictive verdicts and one-shot manual approval,
    // but do not infer permission to auto-dispatch or reuse a grant.
    const branchChanged = canVerifyConsent ? historyChanged : watchReviewHistory(ctx);
    let reviewed: ReviewContext | undefined;
    let publishLabels: (() => void) | undefined;
    const stale = () => {
      if (signal?.aborted || sessionIdOf(ctx) !== sessionId || request.taskChanged?.()) return true;
      if (branchChanged() || reviewed?.current?.() === false) {
        turns?.invalidateTurn(sessionId);
        return true;
      }
      try {
        const queued = ctx.hasPendingMessages?.();
        if (!trial ? initiallyQueued !== false || queued === false
          : initiallyQueued !== true && (canVerifyConsent ? queued === false : queued !== true)) return false;
      } catch { /* lost queue visibility */ }
      turns?.invalidateTurn(sessionId);
      return true;
    };
    const rangeReady = !!(request.semantic?.outputReads || request.semantic?.rawCountRead || request.semantic?.workflowRange || request.semantic?.turnReads);
    const owner = lifetime ?? ctx;
    const initialMode = config.mode;
    const dialog = request.manualReview === "restart" && !ctx.hasUI ? request.restartDialog : undefined;
    const hasUI = () => dialog ? !dialog.asked && !dialog.owner.aborted : ctx.hasUI === true;
    let verifyRange = false;
    const plan = () => reviewPlan(config, hasUI(), request.manualReview !== undefined ||
      (!!request.reviewLogs && !verifyRange), initialMode);
    const remember = !trial && config.rememberDecisions && request.grants.length > 0;
    const selector = config.model;
    const root = request.semantic ? projectRoot(ctx) : undefined;
    const turnRead = trial && canVerifyConsent && turnSignal && request.turnRead && request.afterSuccess && initialMode === "interactive" &&
      ctx.hasUI && ctx.ui.select && config.rememberDecisions && !request.manualReview && !request.reviewLogs
      ? { life: turnSignal, key: JSON.stringify([ctx.cwd, request.cwd, request.displaySubject]), check: request.turnRead } : undefined;
    const turnGrants = () => turnRead && this.turnGrants.get(turnRead.life);
    let semantic: RuleReview | undefined;
    const rules = this.deps.rules;
    const group = request.semantic?.turnReads;
    const readSources = () => {
      const entry = turnSignal && this.turnReadSources.get(turnSignal);
      if (!entry || entry.settings !== settings || entry.actor?.kind !== ctx.agent?.kind ||
          entry.actor?.id !== ctx.agent?.id) return;
      return entry;
    };
    const directory = trial && group && root ? relative(root, request.cwd) : undefined;
    const workflow = trial && canVerifyConsent && turnSignal && rules && root && sessionId && request.afterSuccess &&
      directory !== undefined && directory !== ".." && !directory.startsWith(`..${sep}`) && !isAbsolute(directory) &&
      (initialMode === "interactive" || turnReadsEnabled(config)) &&
      !request.manualReview && !request.reviewLogs &&
      group?.reads?.length && !group.taskRead && !group.rawCount && !group.filteredOutputs && request.semantic
      ? { turn: turnSignal, rules, root, sessionId, evidence: {
        scope: request.semantic.scope, form: request.semantic.form, operations: request.semantic.operations, turnReads: group,
      } } : undefined;
    const workflowLive = () => !!workflow && ctx.hasUI && !!ctx.ui.select && config.rememberDecisions &&
      config.mode === initialMode && config.model === selector && !settings?.aborted &&
      projectRoot(ctx) === workflow.root && (initialMode === "interactive" ? turns?.workflowReady(ctx) === true :
        turnReadsEnabled(config) &&
        ctx.agent?.kind === "main" && turns?.canRecheck(ctx) === true && !turns.linked(ctx));

    // Recheck after waiting. Only an explicit grant covering every target
    // can spare the next caller its own review.
    let recheck: Approved | undefined;
    let staleSubset = false;
    const preflight = (fresh = false, allowTurnReuse = false): ApprovalOutcome | undefined => {
      if (stale()) return this.aborted();
      // Once a veto or high-risk assessment has escalated, a grant saved
      // by a concurrent dialog cannot substitute for this user's answer.
      if (trial) {
        const invalid = this.validateApproval(request, sessionId);
        if (invalid || !allowTurnReuse) return invalid;
        if (workflow && workflowLive()) {
          const sources = readSources();
          if (sources) {
            const { readMatches } = workflow.rules.review(workflow.sessionId, request.cwd, workflow.evidence,
              selector, workflow.root, true, sources.ids);
            if (readMatches?.length) return { allowed: true, source: "allowlist", commit: () => {
              if (!workflowLive() || readSources() !== sources) return cancelledResult();
              try { workflow.rules.useReads(readMatches, workflow.sessionId); }
              catch { return this.revokedGrant().result; }
            } };
          }
        }
        if (stale()) return this.aborted();
        if (!turnRead) return;
        const receipt = turnGrants()?.get(turnRead.key);
        if (!receipt) return;
        const changed = watchReviewHistory(ctx, true, receipt.anchor);
        const eligible = () => ctx.hasUI && !!ctx.ui.select && turnGrants()?.get(turnRead.key) === receipt &&
          receipt.current() && turnRead.check() && !changed();
        if (eligible()) {
          logger.log(`${request.toolName}: current-turn consent allows exact read`);
          return { allowed: true, source: "allowlist", commit: () => eligible() ? undefined : this.revokedGrant().result };
        }
        turnGrants()?.delete(turnRead.key);
        return;
      }
      if (fresh) return this.validateApproval(request, sessionId);
      const invalid = this.validateTargets(request);
      if (invalid) return invalid;
      const pending = request.reviewLogs && !request.childMatch ? request.grants : this.pendingGrants(request, sessionId);
      if (pending === undefined) return this.revokedGrant();
      if (remember && pending.length > 0 && pending.length < request.grants.length) {
        // A partial grant cannot stand in for the batch. Review every displayed
        // target once without renewing the stale subset through the dialog.
        staleSubset = request.grants.some(g => !pending.includes(g) &&
          !this.currentExact(ctx, request.toolName, request.cwd, g));
      }
      if (remember && pending.length === 0) {
        const exact: ApprovalOutcome = { allowed: true, source: "allowlist", commit: () =>
          this.pendingGrants(request, sessionId)?.length === 0 ? undefined : this.revokedGrant().result };
        // The tool gate supplies restart grants only with a live, explicitly
        // targeted one-use instruction. It consumes that ceiling at dispatch.
        if (request.childMatch || request.manualReview === "restart" ||
            request.grants.every(g => this.currentExact(ctx, request.toolName, request.cwd, g))) return exact;
        recheck = exact;
        return;
      }
      const current = plan();
      if (current.kind === "blocked") return this.noUI(request, current.reason);
      semantic = undefined;
      if ((initialMode === "interactive" || request.semantic?.turnReads || request.taskRange) &&
          config.mode === initialMode && remember && config.rememberDecisions &&
          root && sessionId && ctx.hasUI && ctx.ui.select && !request.manualReview && request.semantic && this.deps.rules) {
        if (selector !== config.model || root !== projectRoot(ctx)) return this.aborted();
        if (rangeReady && !turns?.workflowReady(ctx)) return this.aborted();
        const rules = this.deps.rules;
        const indexed = request.taskRange && group ? readSources() : undefined;
        semantic = rules.review(sessionId, request.cwd, request.semantic, selector, root, initialMode === "auto" || !!request.reviewLogs,
          undefined, { taskReadsOnly: taskLog, preapproved: !!request.taskRange, turnIds: indexed?.ids });
        const { match, readMatches = [] } = semantic;
        if (match || readMatches.length) {
          const sources = match ? [match] : readMatches;
          const standing = sources.some(entry => entry.forms?.[0]?.preapproved);
          const usesIndex = indexed && readMatches.some(source => indexed.ids.has(source.rule.id));
          const scoped: Approved = { allowed: true, source: "allowlist", commit: () => {
            if (config.mode !== initialMode || !config.rememberDecisions || !ctx.hasUI ||
                config.model !== selector || projectRoot(ctx) !== root) return cancelledResult();
            if (usesIndex && (readSources() !== indexed || !turns?.canRecheck(ctx) || turns.linked(ctx))) return cancelledResult();
            if ((readMatches.length || match?.forms?.[0]?.workflow) && !turns?.workflowReady(ctx)) return cancelledResult();
            try {
              if (match) rules.use(match, sessionId);
              else rules.useReads(readMatches, sessionId);
            } catch {
              return this.revokedGrant().result;
            }
            logger.log(`${request.toolName}: confirmed scope ${match?.rule.id ?? readMatches.map(r => r.rule.id).join(",")}`);
          } };
          if ((!standing && taskLog) || sources.every(entry =>
            this.current(ctx, this.scopeKey(request.cwd, selector, entry.rule.scope, entry.forms)))) return scoped;
          verifyRange = standing;
          recheck = scoped;
        }
      }
    };

    // Release the dialog at handoff, even if OMP still has a prompt to show.
    // Queued followers can reuse only grants already published by a successful result.
    let dispatch: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    const untilDispatch = () => dispatch?.promise;
    const release = () => {
      signal?.removeEventListener("abort", release);
      dispatch?.resolve();
    };
    let assessment: RiskAnalysis | null = null;
    let basis = "";
    const review = async (): Promise<ApprovalOutcome> => {
      const early = preflight(false, true);
      if (early) return early;
      const start = plan();
      const enabled = request.manualReview !== "restart" && request.manualReview !== "task" &&
        (!request.reviewLogs || (verifyRange && preapprovalEnabled(config) && turns?.canRecheck(ctx) === true)) && usesModel(config.llmAnalysis, start);
      let failure = "";
      // Only scope and operation names enter the chat prompt. No stored permissions or IDs.
      const advice = semantic && initialMode === "interactive" ? {
        scope: semantic.scope, operations: semantic.operations, suggestWords: !!semantic.form.words && !!ctx.ui.editor,
      } : undefined;
      const revalidating = !!recheck || staleSubset;
      const constrained = trial || revalidating;
      const coverage: Coverage | undefined = constrained ? { complete: false, detail: "" } : undefined;
      // Reuse the evidence index for preapprovals, never the relaxed completeness rule.
      const compact = (verifyRange || (trial && !revalidating && start.kind === "auto")) &&
        canVerifyConsent && !request.contentTruncated && !request.manualReview ? lifetime : undefined;
      const analysis = enabled ? await this.analyze(request, ctx, owner, signal, advice, reason => {
        failure = t.review[reason];
      }, coverage, revalidating || consent ? this.deps.constraintReviewer : undefined, compact, verifyRange) : null;
      assessment = analysis;
      reviewed = coverage?.context;
      if (stale()) return this.aborted();
      const tags = analysis?.compactTags;
      const rememberLabels = reviewed?.remember;
      if (tags && rememberLabels && analysis?.risk && analysis.authorization && !analysis.legacyVeto) {
        publishLabels = () => rememberLabels(tags);
      }
      if (analysis?.activity && request.displaySubject.toLowerCase().includes(analysis.activity)) {
        delete analysis.activity;
      }

      const current = plan();
      if (current.kind === "blocked") return this.noUI(request, current.reason);
      const authorization = constrained ? analysis?.authorization : undefined;
      if (turnRead && (authorization === "confirmation_required" || authorization === "prohibited" || analysis?.legacyVeto)) {
        this.writeTurnGrant(turnRead.life, turnRead.key, null);
      }
      if (trial && turnSignal && (authorization === "confirmation_required" || authorization === "prohibited" || analysis?.legacyVeto)) {
        // Do not infer which component a constraint applies to. Retire the whole turn's SSH reuse.
        this.turnReadSources.set(turnSignal, null);
      }
      if (authorization === "prohibited" || (constrained && analysis?.legacyVeto)) {
        coverage?.rememberStop?.();
        basis = coverage?.repeatedStop ? t.review.repeatedStop : analysis?.legacyVeto ? t.review.veto : t.review.prohibited;
        return this.applyAutoDecision(request, { verdict: "block", reason: "ai-recommend" }, analysis, ctx, basis);
      }
      const needsConfirmation = authorization === "confirmation_required";
      // Only a budget gap may be relaxed. Never apply this to a grant recheck,
      // a changed branch, missing history, or an assistant-dependent reply.
      const read = request.readCandidate && trial && !revalidating && !request.manualReview &&
        current.kind === "auto" && compact && reviewed?.recentRetained === true &&
        analysis?.risk === "low" && analysis.effect === "read" && !analysis.legacyVeto;
      const budgetRead = read && reviewed?.gaps?.length === 1 && reviewed.gaps[0] === "budget";
      const staticRead = request.lowImpact === true && (!analysis?.effect || analysis.effect === "read");
      const automatic = needsConfirmation ? null : this.deps.policy.decide(analysis,
        !revalidating && (staticRead || !!read && (coverage?.complete || !!budgetRead)));
      const verifiable = revalidating ? !!sessionId && initiallyQueued === false && !watchReviewHistory(ctx, true)() : canVerifyConsent;
      const enough = coverage?.complete || budgetRead ||
        (!revalidating && compact && reviewed?.advisory && authorization === "in_scope");
      const lacksContext = constrained && (!verifiable || !enough) && automatic?.verdict === "allow";
      // A model's positive answer cannot resolve a still-ambiguous workspace
      // reference. This applies to the whole operation, including grant rechecks.
      const unresolvedTarget = constrained && reviewed?.ambiguousTarget && automatic?.verdict === "allow";
      const decision = lacksContext || unresolvedTarget ? null : automatic;
      // This verdict is operation-specific. Never refresh a whole rule, even on
      // a positive answer, and still consume the original live grant at commit.
      if (recheck && decision?.verdict === "allow" && authorization === "in_scope" && !request.manualReview) {
        basis = verifyRange ? t.rechecked : t.review.inScope;
        return recheck;
      }
      basis = needsConfirmation ? t.review.confirmationRequired : unresolvedTarget ? t.review.unresolvedTarget
        : lacksContext ? t.review.contextRequired + (coverage?.detail ?? "")
        : analysis ? policyExplanation(analysis, decision, t) : enabled ? failure || t.review.invalid : t.decisionSourceAnalysisDisabled;
      const saveTurn = turnRead && coverage?.complete && current.kind === "human" && decision?.verdict === "allow" &&
        analysis?.authorization === "in_scope" && analysis.risk === "low" && turnGrants()?.get(turnRead.key) !== null
        ? () => {
          const current = () => !turnRead.life.aborted && !settings?.aborted && config.rememberDecisions &&
            config.mode === initialMode && config.model === selector && turnRead.check();
          if (!current()) return;
          let anchor: string | null | undefined;
          try { anchor = ctx.sessionManager?.getLeafId?.(); } catch { return; }
          if (typeof anchor === "string" && !watchReviewHistory(ctx, true, anchor)()) {
            this.writeTurnGrant(turnRead.life, turnRead.key, { anchor, current });
          }
        } : undefined;
      const saveWorkflow = workflow && coverage?.complete && current.kind === "human" && decision?.verdict === "allow" &&
        analysis?.authorization === "in_scope" && analysis.risk === "low"
        ? (id?: string) => workflowLive() && this.indexTurnRead(workflow.turn, settings, ctx.agent, id) : undefined;
      const prompt = (note?: string) => inReviewTurn(dialog?.owner ?? owner, DIALOG, signal, async () => {
        const stopped = preflight(revalidating || needsConfirmation || current.kind === "auto" && decision?.verdict === "block");
        if (stopped) return stopped;
        if (!hasUI()) return this.noUI(request, "interactive");
        if (dialog) dialog.asked = true;
        const unavailable = !config.rememberDecisions ? t.scopeMemoryOff
          : !sessionId ? t.scopeSessionMissing : !ctx.ui.select ? t.scopeSelectorMissing : undefined;
        const hint = request.semantic?.turnReads?.taskRead ? undefined : request.reviewLogs ? t.logReview : scopeNote(t, request, semantic, config.mode === "auto", unavailable);
        const offerWorkflow = workflow && saveWorkflow && this.turnReadSources.get(workflow.turn) !== null && workflowLive();
        const answer = await this.askUser(request, analysis, decision, enabled, ctx, stale, signal,
          [hint, note].filter(Boolean).join("\n"),
          offerWorkflow ? { ...workflow.evidence, project: workflow.root } : semantic?.storageError || revalidating ? undefined : semantic,
          turnRead && turnGrants()?.get(turnRead.key) !== null ? saveTurn : undefined,
          offerWorkflow ? saveWorkflow : undefined, revalidating);
        if (answer.allowed && answer.commit && !signal?.aborted) {
          dispatch = Promise.withResolvers<void>();
          signal?.addEventListener("abort", release, { once: true });
        }
        return answer;
      }, untilDispatch);
      if (needsConfirmation) {
        if (!hasUI()) return this.noUI(request, "interactive");
        return prompt(`${t.review.policy}: ${basis}`);
      }
      if (current.kind === "human") {
        basis = request.reviewLogs ? t.logReview : request.manualReview === "truncated" ? t.review.truncated
          : request.manualReview === "path-only" ? t.pathOnlyReview : request.manualReview === "restart" ? t.restartReview
          : request.manualReview === "task" ? t.taskStatus : request.manualReview ? t.requiresUserDecisionNote : t.review.interactive;
        return prompt(failure || undefined);
      }
      const note = `${t.review.policy}: ${basis}`;
      if (!decision) {
        if (current.askOnMissing) return prompt(enabled ? note : undefined);
        if (lacksContext || unresolvedTarget) return this.block(request, "no-ui", t.blockedNoUI, note);
        return this.block(request, "no-verdict", t.blockedNoVerdictNoUI, `${t.decisionSourceNoVerdictNoUI}\n${note}`);
      }
      if (decision.verdict === "block" && (current.askOnDeny || (hasUI() && requiresRiskReview(analysis)))) {
        return prompt(`${t.autoDenyReviewNote}\n${note}`);
      }
      if (decision.verdict === "allow") {
        const invalid = this.validateApproval(request, sessionId);
        if (invalid) return invalid;
      }
      return this.applyAutoDecision(request, decision, analysis, ctx, basis,
        request.toolName === "eval" && trial && !revalidating && current.kind === "auto");
    };

    const reviewOrQueue = () => {
      if (!remember || plan().kind !== "human") return review();
      const subjects = request.grants.map(subject => typeof subject === "string" ? subject : subject.paths);
      return inReviewTurn(owner, JSON.stringify([request.toolName, request.cwd, subjects]), signal, review, untilDispatch);
    };
    const outcome = await reviewOrQueue();
    const record = () => {
      if (!sessionId || !lifetime || outcome.source === "aborted") return;
      const r = t.review;
      const source = outcome.source === "allowlist" ? r.grant : outcome.source === "user" ? r.human
        : outcome.source === "model" ? r.automatic : outcome.source;
      const lines = [`${request.toolName} · ${outcome.allowed ? r.allowed : r.blocked} · ${source}`];
      if (outcome.source !== "allowlist" || assessment) {
        if (basis) lines.push(`${r.policy}: ${basis}`);
        if (assessment) lines.push(`${modelDetail(assessment)} · ${modelExplanation(assessment, t)}`);
      }
      rememberReview(lifetime, lines.join("\n"));
    };
    // A review decision and the host's eventual execution are distinct history entries.
    record();
    if (!outcome.allowed) {
      if (publishLabels && outcome.source !== "aborted" && !stale()) publishLabels();
      return outcome;
    }
    // The caller runs commit synchronously just before dispatch. A queued
    // answer or a grant lookup alone is never the last authorization check.
    let consumed = false;
    const current = () => !stale() && !this.validateApproval(request, sessionId);
    const commit = () => {
      if (consumed) return cancelledResult();
      consumed = true;
      try {
        if (stale()) return cancelledResult();
        const invalid = this.validateApproval(request, sessionId);
        if (invalid) return invalid.result;
        publishLabels?.();
        // Publish new permissions only on a matching successful result.
        if (outcome.source === "user" && outcome.commit && request.afterSuccess) {
          request.afterSuccess(() => {
            if (current()) outcome.commit?.();
          });
          return;
        }
        return outcome.commit?.();
      } finally {
        release();
      }
    };
    return { ...outcome, release, current, commit };
  }

  private noUI(request: ApprovalRequest, reason: NoUIReason): ApprovalOutcome {
    const { t, logger } = this.deps;
    logger.log(`${request.toolName}: blocked (no UI, ${reason})`);
    const sources = {
      mandatory: request.manualReview === "path-only" ? t.pathOnlyReview
        : request.manualReview === "truncated" ? t.review.truncated : t.decisionSourceMandatoryReview,
      interactive: t.decisionSourceNoUI,
      "headless-disabled": t.decisionSourceAutoHeadless,
    };
    return this.block(request, "no-ui", t.blockedNoUI, sources[reason]);
  }

  /** Run the configured model.  Failures are logged and become "no verdict";
   *  they never auto-allow. */
  private async analyze(
    request: ApprovalRequest,
    ctx: ExtensionCtx,
    owner: object,
    signal: AbortSignal | undefined,
    chatReview: ChatReview | undefined,
    onFailure: NonNullable<ReviewEvidence["onFailure"]>,
    coverage?: Coverage,
    modelInvoker = this.deps.modelInvoker,
    compact?: AbortSignal,
    preapproved = false,
  ): Promise<RiskAnalysis | null> {
    const { config, contextGatherer, logger, t } = this.deps;
    if (modelInvoker.canAnalyze?.(ctx, config.model) === false) {
      onFailure("unavailable");
      return null;
    }

    let running = false;
    try {
      const subject = typeof request.promptSubject === "function" ? request.promptSubject() : request.promptSubject;
      const contextSection: ReviewContext = request.includeContext !== false && config.contextMaxChars > 0
        ? contextGatherer.gather(ctx, config.contextMaxChars,
          compact ? { subject, lifetime: compact, rootRecall: !preapproved && request.readCandidate } : undefined)
        : [];
      const contextStatus = request.includeContext === false ? "withheld" : config.contextMaxChars <= 0 ? "disabled"
        : !contextSection.length ? "unavailable" : contextSection.truncated ? "truncated" : "available";
      if (coverage) {
        coverage.complete = contextStatus === "available";
        coverage.context = contextSection;
        const labels = t.review.contextGaps;
        const gaps = contextSection.gaps ?? (contextStatus === "available" || contextStatus === "truncated" ? [] : [contextStatus] as const);
        if (gaps.length) coverage.detail = ` (${gaps.map(gap => labels[gap]).join(", ")})`;
      }
      logger.log(
        `${request.toolName}: analyzeRisk behaviors=[${request.behaviorLabels.join(",")}]`,
      );
      const root = projectRoot(ctx);
      const settings = this.deps.reviewSettingsSignal?.();
      const life = this.deps.lifetimes;
      const turn = request.retryInput && coverage?.complete && !contextSection.compact && !request.manualReview &&
        !preapproved && config.rememberDecisions && config.mode === "auto" && settings && root && life?.canRecheck(ctx)
        ? life.pending(sessionIdOf(ctx)) : undefined;
      const key = turn && createHash("sha256").update(JSON.stringify([ctx.agent?.id, ctx.cwd, root, request.cwd,
        config.model, ctx.model?.provider, ctx.model?.id, request.toolName, request.retryInput, subject,
        request.behaviorLabels, contextSection])).digest("hex");
      const stop = turn && this.stops.get(turn);
      if (stop && stop.key === key && stop.settings === settings && coverage) {
        coverage.repeatedStop = true;
        logger.log("same input: repeated prohibited operation");
        return { authorization: "prohibited" };
      }
      running = true;
      beginAnalysisStatus(owner, ctx, t.analyzing);
      const verdict = await modelInvoker.analyze(
        subject,
        request.toolName,
        contextSection,
        t,
        config.model,
        signal,
        ctx,
        chatReview,
        {
          cwd: request.cwd, projectRoot: root, behaviors: request.behaviorLabels,
          targets: request.writes?.filter(write => request.includeContext === undefined || write.protected || write.system)
            .flatMap(write => write.paths) ?? [],
          contentTruncated: request.contentTruncated,
          contextStatus, preapproved,
          taskOperation: request.taskOperation && !preapproved && !request.manualReview,
          onFailure,
        },
      );
      if (turn && settings && key && coverage && verdict?.risk && verdict.authorization === "prohibited") {
        // Publish only after the caller rechecks the branch, queue and settings.
        coverage.rememberStop = () => this.stops.set(turn, { key, settings });
      }
      return verdict;
    } catch {
      onFailure("error");
      logger.log(`${request.toolName}: model request failed`);
      return null;
    } finally {
      if (running) endAnalysisStatus(owner, ctx);
    }
  }

  private applyAutoDecision(
    request: ApprovalRequest,
    decision: PolicyDecision,
    analysis: RiskAnalysis | null,
    ctx: ExtensionCtx,
    basis: string,
    quietApproval = false,
  ): ApprovalOutcome {
    const { logger, t } = this.deps;
    const detail = modelDetail(analysis);
    const explanation = `\n${t.review.policy}: ${basis}` + (analysis ? `\n${t.modelAdvice}: ${modelExplanation(analysis, t)}` : "");
    logger.log(
      `${request.toolName}: auto decision=${decision.verdict} reason=${decision.reason} (${request.label})`,
    );
    if (decision.verdict === "allow") {
      if (!request.taskOperation && !quietApproval) ctx.ui.notify?.(t.autoAllowedByModel(request.label, detail) + explanation, "info");
      return { allowed: true, source: "model" };
    }
    const message = t.autoBlockedByModel(request.label, detail);
    const quiet = request.readCandidate && (analysis?.risk === "low" || analysis?.risk === "medium") &&
      !analysis.legacyVeto && (analysis.authorization === "out_of_scope" || analysis.authorization === "prohibited") &&
      (analysis.effect === "read" || analysis.effect === "sensitive" || analysis.effect === "unknown");
    if (!quiet) ctx.ui.notify?.(message + explanation, "warning");
    const hint = quiet ? `${t.recoveryHint}\n` : "";
    return this.denied("model", `${hint}${message}\n${t.review.policy}: ${basis}\n${request.subjectLabel}: ${request.displaySubject}`, { blocked: true, reason: "auto" });
  }

  private async askUser(
    request: ApprovalRequest,
    analysis: RiskAnalysis | null,
    decision: PolicyDecision | null,
    enabled: boolean,
    ctx: ExtensionCtx,
    stale: () => boolean,
    signal?: AbortSignal,
    reviewNote?: string,
    semantic?: RuleReview,
    saveTurn?: () => void,
    saveWorkflow?: (id?: string) => boolean,
    oneShot = false,
  ): Promise<ApprovalOutcome> {
    const { config, allowList, logger, t, rules } = this.deps;
    // A host notification failure must not change the result of a completed grant save.
    const notify = (message: string, level: "info" | "warning") => {
      try {
        ctx.ui.notify?.(message, level);
      } catch {
        logger.log(`${request.toolName}: unable to display approval notification`);
      }
    };
    const taskLog = request.reviewLogs === true && semantic?.turnReads?.taskRead === true;
    const life = this.deps.lifetimes;
    const remember = !oneShot && (!request.consent || taskLog || request.taskRange === true) && request.manualReview !== "restart" && config.rememberDecisions && request.grants.length > 0 &&
      !(config.mode === "auto" && requiresRiskReview(analysis));
    const sessionId = sessionIdOf(ctx);
    const selector = config.model;
    const mode = config.mode;
    const reviewChanged = () => config.mode !== mode || config.model !== selector || !ctx.hasUI;
    const activity = mode === "interactive" && !semantic?.form.words && semantic?.project && semantic.project === request.cwd && !semantic.storageError && analysis?.activity
      ? { scope: semantic.scope, project: semantic.project, model: config.model, activity: analysis.activity }
      : undefined;
    let suggestion;
    if (rules && activity && semantic) {
      try {
        const item = rules.suggestion(activity);
        if (item) {
          suggestion = {
            hint: t.suggestionHint(item),
            review: () => reviewSuggestion(ctx, t, rules, item, signal, analysis?.proposedRule,
              { form: semantic.form, command: request.displaySubject }),
          };
        }
      } catch {
        notify(t.ruleStorageError, "warning");
      }
    }
    const body = (workflowDetails?: string) => formatReviewBody(request, analysis, {
      workflowDetails,
      remember: !!saveTurn || remember && !request.reviewLogs && !!(ctx.ui.select || ctx.ui.approve),
      reviewNote, hasVerdict: !!decision, enabled,
    }, t);
    // A 1–1 pipeline range is redundant. A one-line read can still be combined.
    const range = semantic?.turnReads ?? semantic?.workflowRange;
    const origin = request.taskRange && ctx.agent?.kind === "main" && life?.canRecheck(ctx)
      ? { turn: life.pending(sessionId), settings: this.deps.reviewSettingsSignal?.(), actor: { ...ctx.agent } } : undefined;
    const preapprove = !!origin && !!request.afterSuccess && !request.discloseChild && preapprovalEnabled(config);
    const workflow = range && (range.workflow === "ssh-reads-v1" || range.limit.max > 1) ? {
      preapprove,
      label: range.taskRead ? t.taskReadAllow : range.workflow === "ssh-reads-v1" ? t.turnReadsAllow : t.workflowAllow(range.limit.max),
      body: body([describeForms(t, [range]), t.ruleModel(selector), ...(preapprove ? [t.preapproveDisclosure] : []),
        ...(semantic?.project !== request.cwd ? [`${t.ruleProject} = ${JSON.stringify(semantic?.project)}`] : [])].join("\n")),
    } : undefined;
    let extension;
    if (semantic?.extension) {
      const { source, option, from, to } = semantic.extension;
      const { id, text, scope } = source.rule;
      const level = { session: t.ruleSession, project: t.ruleProject, global: t.ruleGlobal }[source.level];
      const revise = text.split(/\D+/).includes(String(from));
      if (!revise || ctx.ui.editor) {
        const details = [t.extendLimit(id, option, from, to),
          `${level} · ${scope} · cwd = ${JSON.stringify(source.directory ?? request.cwd)}`,
          describeForms(t, [semantic.form]), t.extensionDisclosure].join("\n");
        extension = { details, text, revise };
      }
    }
    const outcome = await confirmWithRemember(
      request.restartDialog?.host ?? ctx,
      request.title ?? (request.taskOperation && mode === "auto" && !request.manualReview && analysis?.risk !== "high"
        ? t.operationTitle : t.confirmTitle(request.label)),
      body(),
      t,
      !!saveWorkflow || remember && (!request.reviewLogs || !!(workflow && ctx.ui.select)),
      request.rememberScope,
      signal,
      saveTurn ? { turnConsent: true } : saveWorkflow ? { workflow, turnOnly: true }
        : request.reviewLogs || mode === "auto" ? { workflow, turnOnly: request.reviewLogs } : semantic ? { scope: `${semantic.scope} · ${JSON.stringify(request.cwd)}\n${describeForms(t, [semantic.form])}`,
        text: semantic.form.words ? undefined : analysis?.proposedRule ?? t.ruleDefault,
        word: semantic.form.words?.[0], suggestions: analysis?.suggestedWords,
        fixed: !semantic.form.limit && !semantic.form.words, extension, workflow }
        : undefined,
      suggestion,
    );
    if (stale()) return this.aborted();
    if (range && !this.deps.lifetimes?.workflowReady(ctx)) return this.aborted();
    if (!outcome.ok) {
      logger.log(`${request.toolName}: user denied — ${request.label}`);
      return this.denied("user", `${t.userDenied(request.label)}\n${t.declinedHint}`,
        { denied: true, reason: request.label, source: "user" });
    }

    const invalid = this.validateApproval(request, sessionId);
    if (invalid) return invalid;
    if (outcome.remember === "turn") {
      return saveTurn ? { allowed: true, source: "user", commit: () => { saveTurn(); return undefined; } } : this.aborted();
    }
    if (outcome.remember === "extend" && (!sessionId || !semantic?.extension || !rules?.hasGrant(sessionId, semantic.extension.source))) return this.revokedGrant();
    if (semantic && (reviewChanged() || !config.rememberDecisions)) return this.aborted();
    if (semantic?.project && semantic.project !== projectRoot(ctx)) return this.changedTarget();
    if (request.reviewLogs && outcome.remember !== "none" && outcome.remember !== "workflow") return this.aborted();
    const savedRange = outcome.remember === "workflow" && outcome.preapproved && range
      ? { ...range, preapproved: true as const } : range;
    // Until the caller has validated the actual dispatch, no other call may
    // see this answer in session rules or the persistent allow-list.
    return { allowed: true, source: "user", commit: () => {
      if (outcome.remember !== "none" && !config.rememberDecisions) return cancelledResult();
      if (semantic && (reviewChanged() || (semantic.project && projectRoot(ctx) !== semantic.project))) return cancelledResult();
      if (outcome.remember === "workflow" && !this.deps.lifetimes?.workflowReady(ctx)) return cancelledResult();
      if (saveWorkflow && outcome.remember === "workflow" && !saveWorkflow()) return cancelledResult();
      let remembered = outcome.remember;
      let saved: string | ManagedRule | undefined;
      if (outcome.remember === "extend" || outcome.remember === "similar" || outcome.remember === "workflow") {
        if (!semantic || !sessionId || !ctx.hasUI || !rules) return cancelledResult();
        if (!!semantic.form.words !== !!outcome.words) return cancelledResult();
        // A workflow range comes only from the local inspection and its dedicated menu choice.
        const form = outcome.remember === "workflow" ? savedRange
          : outcome.words ? { ...semantic.form, words: outcome.words } : semantic.form;
        if (!form || (outcome.remember === "workflow" && (!workflow || !semantic.project))) return cancelledResult();
        try {
          saved = outcome.remember === "extend" ? rules.extend(semantic, sessionId, outcome.rule)
            : rules.add(sessionId, request.cwd, semantic.scope, config.model, outcome.rule, form, semantic.project,
              !form.workflow && outcome.rule === analysis?.proposedRule ? activity?.activity : undefined);
        } catch {
          notify(t.ruleStorageError, "warning");
          return this.revokedGrant(t.ruleStorageError).result;
        }
        if (saveWorkflow && typeof saved === "string") saveWorkflow(saved);
        // The same successful, explicit turn grant covers its separate reads, too.
        if (origin && remembered === "workflow" && savedRange?.workflow === "ssh-reads-v1" &&
            !savedRange.preapproved && !savedRange.taskRead && typeof saved === "string" &&
            ctx.agent?.kind === "main" && ctx.agent.id === origin.actor.id && life?.canRecheck(ctx) &&
            life.pending(sessionId) === origin.turn && this.deps.reviewSettingsSignal?.() === origin.settings) {
          this.indexTurnRead(origin.turn, origin.settings, origin.actor, saved);
        }
        this.confirmScope(ctx, this.scopeKey(request.cwd, selector, semantic.scope, [form]));
        notify(t.ruleSaved(typeof saved === "string" ? saved : saved.rule.id), "info");
      } else if (remembered === "session") {
        for (const subject of request.grants) {
          allowList.rememberSession(request.toolName, subject, request.cwd, sessionId);
          this.confirmScope(ctx, this.exactKey(request.toolName, request.cwd, subject));
        }
      } else if (remembered === "permanent" &&
          !allowList.rememberPermanent(request.toolName, request.grants, request.cwd)) {
        remembered = "none";
        logger.log(`${request.toolName}: permanent grant save failed`);
        notify(t.grantSaveFailed, "warning");
      } else if (remembered === "permanent") {
        for (const subject of request.grants) this.confirmScope(ctx, this.exactKey(request.toolName, request.cwd, subject));
      }

      if (activity && sessionId && ctx.hasUI && rules) {
        try {
          rules.record(activity, sessionId);
        } catch {
          notify(t.ruleStorageError, "warning");
        }
      }
      logger.log(
        `${request.toolName}: user allowed (remember=${remembered}, model=${decision ? "verdict" : "no-verdict"})`,
      );
      if (saved && sessionId && rules) {
        if (remembered === "workflow" && !this.deps.lifetimes?.workflowReady(ctx)) return cancelledResult();
        if (!rules.hasGrant(sessionId, saved)) return this.revokedGrant().result;
        if (remembered === "workflow" && savedRange?.taskRead && !savedRange.preapproved && typeof saved === "string") {
          const id = saved, project = semantic?.project;
          const read = savedRange.reads![0];
          this.deps.lifetimes?.bindRead(sessionId, {
            id, target: read.target!, max: read.limit!.max, cwd: request.cwd, model: selector,
            command: request.discloseChild ? request.displaySubject : undefined,
            live: () => logReview(config) === "task" && config.rememberDecisions && config.model === selector &&
              ctx.hasUI && projectRoot(ctx) === project && rules.hasGrant(sessionId, id),
          });
        } else if (remembered === "workflow") this.deps.lifetimes?.bindRead(sessionId, null);
      }
      if (remembered === "session" || remembered === "permanent") {
        if (this.pendingGrants(request, sessionId)?.length !== 0) return this.revokedGrant().result;
      }
    } };
  }

  private block(
    request: ApprovalRequest,
    source: ApprovalSource,
    reasonText: (label: string) => string,
    sourceText: string,
  ): ApprovalOutcome {
    const message = `${reasonText(request.label)}\n${sourceText}\n${request.subjectLabel}: ${request.displaySubject}`;
    return this.denied(source, message);
  }

  /** A missing grant outside the displayed review invalidates the whole batch. */
  private pendingGrants(request: ApprovalRequest, sessionId?: string): readonly GrantSubject[] | undefined {
    const { config, allowList } = this.deps;
    const all = request.requiredGrants ?? request.grants;
    const pending = config.rememberDecisions
      ? allowList.unapproved(request.toolName, all, request.cwd, sessionId)
      : all;
    if (request.requiredGrants) {
      const displayed = new Set(request.grants);
      if (pending.some(subject => !displayed.has(subject))) return undefined;
    }
    return pending;
  }

  private validateTargets(request: ApprovalRequest): Denial | undefined {
    if (request.cwdUnchanged && !request.cwdUnchanged()) return this.changedTarget();
    if (request.writes && !unchangedWrites(request.writes)) return this.changedTarget();
  }

  private validateApproval(request: ApprovalRequest, sessionId?: string): Denial | undefined {
    const invalid = this.validateTargets(request);
    if (invalid) return invalid;
    if (request.requiredGrants && this.pendingGrants(request, sessionId) === undefined) return this.revokedGrant();
  }

  private revokedGrant(message = this.deps.t.grantRevoked): Denial {
    return this.denied("grant-revoked", message);
  }

  private changedTarget(): Denial {
    return this.denied("target-changed", this.deps.t.targetChanged);
  }

  private aborted(): Denial {
    return { allowed: false, source: "aborted", result: cancelledResult() };
  }

  private denied(source: ApprovalSource, text: string, details: Record<string, unknown> = { blocked: true, reason: source }): Denial {
    return { allowed: false, source, result: { content: [{ type: "text", text }], details, isError: true } };
  }
}

/** Local evidence only. A missing reviewer verdict is explained separately. */
function scopeNote(t: I18n, request: ApprovalRequest, review: RuleReview | undefined, auto: boolean, unavailable?: string): string | undefined {
  if (request.manualReview || (!request.semantic && !request.scopeExclusion)) return;
  if (auto && !review?.turnReads) return t.scopeAuto;
  if (request.scopeExclusion === "unresolved-ssh") return t.sshScopeHint;
  if (request.scopeExclusion === "loop") return t.scopeLoop;
  if (request.scopeExclusion === "syntax") return t.scopeSyntax;
  if (!review) return unavailable;
  if (review.storageError) return t.ruleStorageError;
  const limit = review.workflowRange?.limit ?? review.form.limit;
  if (limit && review.exceededLimit) return t.scopeExceeded(limit.option, review.exceededLimit.requested, review.exceededLimit.max);
  const note = auto ? t.scopeAuto : review.operations?.length ? t.scopeCompound : t.scopeMiss;
  return review.firstUncoveredRead ? note + "\n" + t.turnReadMiss(review.firstUncoveredRead) : note;
}

/** A compact, user-visible fingerprint of the model verdict. */
export function modelDetail(analysis: RiskAnalysis | null): string {
  const risk = analysis?.risk?.trim();
  const authorization = analysis?.authorization;
  return `risk=${risk || "unknown"}, authorization=${authorization || "unknown"}`;
}
