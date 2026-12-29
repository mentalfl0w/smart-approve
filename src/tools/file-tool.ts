import type { I18n } from "../i18n";
import type { ToolCallEvent, ExtensionCtx } from "../types";
import { ProtectedPathMatcher } from "../analysis/paths";
import { inspectWrite, describePath, unchangedWrites } from "../analysis/write-scope";
import { reviewPlan, usesModel } from "../approval/policy";
import { reviewSignal, sessionIdOf } from "../runtime/session";
import type { GateAuthorization } from "./gate";
import { ApprovalFlow, cancelledResult, type ApprovalDeps } from "../approval/flow";

function collectProtectedTargets(event: ToolCallEvent): string[] {
  const targets = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim()) targets.add(value.trim());
  };

  add(event.input.path);
  if (Array.isArray(event.input.paths)) {
    for (const target of event.input.paths) add(target);
  }
  if (event.toolName === "edit" && Array.isArray(event.input.edits)) {
    for (const operation of event.input.edits) {
      if (operation !== null && typeof operation === "object" && "rename" in operation) {
        add(operation.rename);
      }
    }
  }

  if (event.toolName === "apply_patch" || event.toolName === "edit") {
    const patch = typeof event.input.input === "string"
      ? event.input.input
      : typeof event.input._input === "string"
        ? event.input._input
        : "";
    for (const line of patch.split(/\r?\n/)) {
      const file = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line);
      if (file) add(file[1]);
      const moved = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line);
      if (moved) add(moved[1]);
    }
  }

  return [...targets];
}

const MAX_REVIEW_CHANGE_CHARS = 4000;
const sensitivePaths = new ProtectedPathMatcher();

/** Pull the requested content/patch/edits for the model prompt, clipped. */
function readRequestedChange(event: ToolCallEvent): string | undefined {
  const candidates = [
    event.input.content,
    event.input.input,
    event.input._input,
    event.input.edits,
    event.input.ops,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      if (candidate.trim()) return candidate;
      continue;
    }
    if (!candidate || typeof candidate !== "object") continue;
    try {
      const serialized = JSON.stringify(candidate);
      if (serialized && serialized !== "null" && serialized !== "{}" && serialized !== "[]") return serialized;
    } catch {
      // Non-serializable input; the target list still identifies the review.
    }
  }
  return undefined;
}

/** Review evidence for a protected-path write: tool, targets, requested change. */
function formatProtectedReviewSubject(
  event: ToolCallEvent,
  targets: string[],
  change: string | undefined,
  t: I18n,
): string {
  const lines = [
    `${t.tool}: ${event.toolName}`,
    `${t.targets}:`,
    ...targets.map((target) => `- ${target}`),
  ];
  if (!change) return [...lines, "", t.contentWithheld].join("\n");
  const clipped = change.length > MAX_REVIEW_CHANGE_CHARS
    ? `${change.slice(0, MAX_REVIEW_CHANGE_CHARS)}\n... (truncated)`
    : change;
  lines.push("", `${t.requestedChange}:`, clipped);
  return lines.join("\n");
}

export class FileToolGate {
  private readonly approvalFlow: ApprovalFlow;

  constructor(private readonly deps: ApprovalDeps, private readonly pathMatcher: ProtectedPathMatcher) {
    this.approvalFlow = new ApprovalFlow(deps);
  }

  async prepare(
    event: ToolCallEvent,
    ctx: ExtensionCtx,
    signal?: AbortSignal,
    afterSuccess?: (save: () => void) => void,
  ): Promise<GateAuthorization> {
    const life = this.deps.lifetimes;
    const linked = life?.linked(ctx);
    const parent = linked ? life?.taskGuard(ctx) : undefined;
    if (linked && !parent?.signal) return { allowed: false, result: cancelledResult() };
    if (parent?.delegateLogsOnly) return { allowed: false, result: { content: [{ type: "text", text: this.deps.t.delegateLogsOnly }] } };
    const config = this.deps.config;
    const cwd = ctx.cwd || process.cwd();
    const writes = collectProtectedTargets(event)
      .filter(target => !/^(?:proc|xd|agent|out):\/\//i.test(target))
      .map(target => inspectWrite(target, cwd, this.pathMatcher));
    const id = sessionIdOf(ctx);
    const sensitive = writes.some(write =>
      write.system || sensitivePaths.isProtected(write.input, cwd, write.paths));
    const protectedWrites = writes.filter(write =>
      write.system || write.protected || sensitivePaths.isProtected(write.input, cwd, write.paths));
    if (protectedWrites.length === 0) return { allowed: true, commit: () =>
      !parent?.signal?.aborted && unchangedWrites(writes) ? undefined : cancelledResult() };

    const plan = reviewPlan(config, ctx.hasUI === true, sensitive);
    const share = config.shareProtectedContent && usesModel(config.llmAnalysis, plan);
    // Detect incomplete evidence even when a previously granted path or a
    // headless policy would otherwise skip the model call.
    const mayShare = !sensitive && config.shareProtectedContent &&
      (config.llmAnalysis === true || (config.llmAnalysis === "auto-only" && config.mode === "auto"));
    const change = share || mayShare ? readRequestedChange(event) : undefined;
    const truncated = change !== undefined && change.length > MAX_REVIEW_CHANGE_CHARS;
    const pending = sensitive || truncated || !config.rememberDecisions
      ? protectedWrites
      : this.deps.allowList.unapproved(event.toolName, protectedWrites, cwd, id);
    // Even a complete match goes through the normal grant path for revocation checks.
    const targetsToCheck = !pending.length || (life && pending.length < protectedWrites.length && protectedWrites.some(write =>
      !pending.includes(write) && !this.approvalFlow.currentExact(ctx, event.toolName, cwd, write)))
      ? protectedWrites : pending;

    const t = this.deps.t;
    const targets = targetsToCheck.map(describePath);
    const targetLabel = targets.join("\n");
    const system = targetsToCheck.some(write => write.system);
    const pathOnly = !config.shareProtectedContent || (share && change === undefined);
    const title = system
      ? t.systemSensitivePathLabel
      : t.confirmPathTitle(
        targets.length === 1 ? targets[0] : t.fileCount(targets.length),
      );
    const behaviorLabels = system
      ? [t.systemSensitivePathBehavior, t.protectedPathBehavior]
      : [t.protectedPathBehavior];
    return this.approvalFlow.decide(
      {
        afterSuccess,
        toolName: event.toolName,
        taskChanged: linked ? () => {
          const current = life?.taskGuard(ctx);
          return !current?.signal || !!current.delegateLogsOnly;
        } : undefined,
        label: system ? t.systemSensitivePathLabel : t.protectedPathLabel,
        subjectLabel: t.filePath,
        promptSubject: () => formatProtectedReviewSubject(event, targets, change, t),
        writes,
        includeContext: change !== undefined,
        contentTruncated: truncated,
        displaySubject: targetLabel,
        behaviorLabels,
        grants: sensitive || truncated ? [] : targetsToCheck,
        requiredGrants: !sensitive && !truncated && targetsToCheck.length < protectedWrites.length ? protectedWrites : undefined,
        cwd,
        rememberScope: "both",
        title,
        manualReview: sensitive ? "critical" : truncated ? "truncated" : pathOnly ? "path-only" : undefined,
      },
      ctx,
      reviewSignal(signal, ctx.signal, parent?.signal),
    );
  }
}
