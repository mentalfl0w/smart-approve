import type { I18n } from "../i18n";
import type { ToolCallEvent, ExtensionCtx } from "../types";
import { resolveFilesystemPathCandidates, type ProtectedPathMatcher } from "../analysis/paths";
import { sessionIdOf } from "../runtime/session";
import { ApprovalFlow, type ApprovalDeps } from "../approval/flow";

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

function isSystemSensitiveFileTarget(target: string, cwd: string): boolean {
  return resolveFilesystemPathCandidates(target, cwd).some((candidate) =>
    /^(?:\/private)?\/etc\/(?:passwd|shadow|sudoers|hosts)(?:$|[./])/i.test(candidate) ||
    /^\/dev\/(?:sd[a-z]\d*|nvme\d+(?:n\d+)?(?:p\d+)?|disk\d+(?:s\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|mapper\/[^/]+|md\d+|sg\d+|st\d+|nst\d+)$/i.test(candidate)
  );
}

const MAX_REVIEW_CHANGE_CHARS = 4000;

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
    if (typeof candidate === "string" && candidate.trim()) return candidate;
    if (candidate === undefined) continue;
    try {
      const serialized = JSON.stringify(candidate);
      if (serialized && serialized !== "{}" && serialized !== "[]") return serialized;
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
  shareContent: boolean,
  t: I18n,
): string {
  const lines = [
    `${t.tool}: ${event.toolName}`,
    `${t.targets}:`,
    ...targets.map((target) => `- ${target}`),
  ];
  if (!shareContent) return [...lines, "", t.contentWithheld].join("\n");
  const change = readRequestedChange(event);
  if (change) {
    const clipped = change.length > MAX_REVIEW_CHANGE_CHARS
      ? `${change.slice(0, MAX_REVIEW_CHANGE_CHARS)}\n... (truncated)`
      : change;
    lines.push("", `${t.requestedChange}:`, clipped);
  }
  return lines.join("\n");
}

export class FileToolGate {
  private readonly approvalFlow: ApprovalFlow;

  constructor(private readonly deps: ApprovalDeps, private readonly pathMatcher: ProtectedPathMatcher) {
    this.approvalFlow = new ApprovalFlow(deps);
  }

  async authorize(
    event: ToolCallEvent,
    ctx: ExtensionCtx,
  ): Promise<void | { block: true; reason: string }> {
    const config = this.deps.config;
    const cwd = ctx.cwd || process.cwd();
    const targets = collectProtectedTargets(event).filter(
      (target) => !/^(?:proc|xd|agent|out):\/\//i.test(target),
    );
    const systemSensitivePaths = targets.filter(
      (target) => isSystemSensitiveFileTarget(target, cwd),
    );
    const protectedPaths = targets.filter((target) => this.pathMatcher.isProtected(target, cwd));
    const candidates = [...new Set([...systemSensitivePaths, ...protectedPaths])];
    if (candidates.length === 0) return;

    const id = sessionIdOf(ctx);
    const needsReview = config.rememberDecisions
      ? candidates.filter((target) => !this.deps.allowList.isAllowed(event.toolName, target, cwd, id))
      : candidates;
    if (needsReview.length === 0) return;

    const t = this.deps.t;
    const targetLabel = needsReview.join("\n");
    const systemReview = needsReview.filter((target) => systemSensitivePaths.includes(target));
    const requiresUserApproval = systemReview.length > 0;
    const title = requiresUserApproval
      ? t.systemSensitivePathLabel
      : t.confirmPathTitle(
        needsReview.length === 1 ? needsReview[0] : t.fileCount(needsReview.length),
      );
    const behaviorLabels = requiresUserApproval
      ? [t.systemSensitivePathBehavior, t.protectedPathBehavior]
      : [t.protectedPathBehavior];
    const outcome = await this.approvalFlow.decide(
      {
        toolName: event.toolName,
        label: requiresUserApproval ? t.systemSensitivePathLabel : t.protectedPathLabel,
        subjectLabel: t.filePath,
        promptSubject: formatProtectedReviewSubject(event, needsReview, config.shareProtectedContent, t),
        includeContext: config.shareProtectedContent === true,
        promptSubjectLabel: t.filePath,
        displaySubject: targetLabel,
        behaviorLabels,
        // Targets were already filtered through the allow-list above; the
        // flow must review exactly `needsReview`, and remember each target.
        memoryKey: null,
        cwd,
        rememberScope: "both",
        title,
        requiresUserApproval,
        remember: (choice) => {
          for (const target of needsReview) {
            if (choice === "session") {
              this.deps.allowList.rememberSession(event.toolName, target, cwd, id);
            } else {
              this.deps.allowList.rememberPermanent(event.toolName, target, cwd);
            }
          }
        },
      },
      ctx,
      ctx.signal,
    );
    if (outcome.allowed) return;
    return {
      block: true,
      reason: outcome.result.content[0]?.text || t.userDenied(targetLabel),
    };
  }
}
