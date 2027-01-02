/**
 * Smart Approve — type definitions.
 *
 * Extension API surface, tool-call event/ctx shapes, and the risk-analysis
 * result contract returned by the configured reviewer.  Kept free of runtime code so
 * every other module can import the contracts it needs without pulling in
 * side-effecting state.
 */
import type { WriteTarget } from "./analysis/write-scope";
import type { Effect } from "./analysis/shell/effects";
import type { CompactKind } from "./models/compact-types";
import type { Api, ApiKey, Model } from "@oh-my-pi/pi-ai";


// ── Extension API surface (minimal; no host import) ──────────────────

export interface SessionMessage {
  role?: string;
  content?: unknown;
  attribution?: unknown;
  synthetic?: boolean;
  parentIrc?: unknown;
}

export interface ExtensionAPI {
  readonly supportsFinalToolCall?: true;
  on(event: "tool_call_final", handler: (event: ToolCallEvent & { masked: boolean }, ctx: ExtensionCtx) =>
    void | { block: true; reason: string }): void;
  on(event: "tool_approval_requested", handler: (event: HostRequest, ctx: ExtensionCtx) => void): void;
  on(event: "tool_approval_resolved", handler: (event: HostResolution, ctx: ExtensionCtx) => void): void;
  pi?: { getAgentDir?: () => string };
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: ExtensionCtx,
    ) => Promise<void | ToolCallHandlerResult>,
  ): void;
  on(
    event: "tool_result",
    handler: (event: ToolResultEvent, ctx: ExtensionCtx) => Promise<void | ToolResultEventPatch>,
  ): void;
  on(event: "message_start", handler: (event: { message?: SessionMessage }, ctx: ExtensionCtx) => void): void;
  on(
    event: "turn_end" | "input" | "session_tree" | "session_compact" | "session_start" | "session_switch" | "session_branch" | "session_clear" | "session_shutdown",
    handler: (event: unknown, ctx: ExtensionCtx) => void | Promise<void>,
  ): void;
  /** Register a slash command callable from the TUI/RPC host. */
  registerCommand(
    name: string,
    def: {
      description: string;
      getArgumentCompletions?: (prefix: string) => { value: string; label: string }[] | null;
      handler: (args: unknown, ctx: ExtensionCtx) => void | Promise<void>;
    },
  ): void;
  /** Execute a shell command. */
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  /** Return the current configured tool schemas and source metadata when supported. */
  getAllTools?: () => HostToolInfo[];
  /** Only used to recognize legacy OMP profiles. */
  zod?: unknown;
}

/** Minimal exec options (subset of Node/Bun exec). */
export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
  signal?: AbortSignal;
}

/** Minimal exec result. */
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  killed?: boolean;
}

export interface AgentToolResult<TDetails = unknown> {
  content: Array<{ type: "text"; text: string }>;
  details?: TDetails;
  isError?: boolean;
}
export interface ToolCallEvent {
  toolName: string;
  toolCallId?: string;
  parentToolCallId?: string;
  input: { command?: string; path?: string; [k: string]: unknown };
}

export interface ToolCallHandlerResult {
  block?: boolean;
  reason?: string;
  input?: Record<string, unknown>;
  additionalContext?: string;
}

export interface ToolResultEvent {
  toolName: string;
  toolCallId?: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
  content?: unknown[];
  details?: unknown;
  isError: boolean;
}

export interface ToolResultEventPatch {
  content?: unknown[];
  details?: unknown;
  isError?: boolean;
  additionalContext?: string;
}

/** Native metadata is used only when a host exposes a built-in tool schema. */
export interface HostToolInfo {
  name: string;
  description?: string;
  parameters?: unknown;
  sourceInfo?: { source?: string };
  /** MCP metadata supplied by OMP for MCP-backed session tools. */
  mcpServerName?: string;
  mcpToolName?: string;
  mcpReadOnlyHint?: boolean;
}

/** Optional model registry surface; Pi and OMP provide different capabilities. */
export interface HostModelRegistry {
  hasConfiguredAuth?: (model: Model<Api>) => boolean;
  getModelOfType?: (type: "classifier", provider: string, modelId: string) => unknown;
  classify?: (
    model: unknown,
    context: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<unknown>;
  find?: (provider: string, modelId: string) => Model<Api> | undefined;
  resolver?: (model: Model<Api>, sessionId?: string) => ApiKey;
  complete?: (
    model: Model<Api>,
    context: { messages: Array<{ role: "user"; content: string; timestamp: number }> },
    options: { signal: AbortSignal; maxTokens: number },
  ) => Promise<unknown>;
  resolveModelHeaders?: (
    model: Model<Api>,
    signal?: AbortSignal,
  ) => Promise<Record<string, string> | undefined>;
}

/** OMP and Pi use different flags for permission dialogs. */
export interface PermissionOptions {
  signal?: AbortSignal;
  approval?: boolean;
  blockedKind?: "permission";
}

export interface ExtensionCtx {
  getPendingToolApprovals?(): HostRequest[];
  resolveToolApproval?(id: string, answer: "once", options: { reason: string }): boolean;
  getApprovalMode?(): "always-ask" | "always-ask-cached" | "write" | "yolo" | undefined;
  hasUI: boolean;
  agent?: { kind: "main" | "sub"; id?: string };
  cwd?: string;
  signal?: AbortSignal;
  lang?: string;
  modelRegistry?: HostModelRegistry;
  models?: {
    current?: () => Model<Api> | undefined;
    resolve?: (spec: string) => Model<Api> | undefined;
  };
  /** Live session model exposed by either host; `@current` resolves through it. */
  model?: Model<Api>;
  hasPendingMessages?: () => boolean;
  sessionManager?: {
    /** OMP shares this object across one task tree. Only identity is used. */
    getArtifactManager?: () => object | undefined;
    getLeafId?: () => string | null;
    getEntry?: (id: string) => { id: string; parentId: string | null; type: string; message?: SessionMessage } | undefined;
    getBranch?: () => unknown[];
    getEntries?: () => unknown[];
    /** Public session id, when the host exposes one (OMP). */
    getSessionId?: () => string | undefined;
  };
  ui: {
    confirm: (title: string, body: string, options?: PermissionOptions) => Promise<boolean>;
    editor?: (title: string, prefill?: string, options?: PermissionOptions) => Promise<string | undefined>;
    /** OMP native one-shot or session approvals. Other answers are untrusted. */
    approve?: (
      prompt: { full: string; compact: string; session?: string },
      options?: PermissionOptions,
    ) => Promise<unknown>;
    // OMP's ui.select resolves with the chosen option's label (string), not a
    // numeric index. In no-UI/headless contexts it resolves with undefined.
    select?: (title: string, choices: string[], options?: PermissionOptions) => Promise<string | number | undefined>;
    setStatus: (id: string, text: string | undefined) => void;
    notify?: (msg: string, level: "info" | "warning") => void;
  };
}

// ── Domain value objects ─────────────────────────────────────────────

export interface SemanticReview {
  suggestWords?: boolean;
  scope: string;
  operations?: readonly string[];
}

/** Model analysis result from the configured reviewer. */
export interface RiskAnalysis {
  effect?: Effect;
  /** Ephemeral search labels only, never permissions or dialogue. */
  compactTags?: CompactKind[];
  risk?: string;
  summary?: string;
  detail?: string;
  authorization?: "in_scope" | "out_of_scope" | "unclear" | "confirmation_required" | "prohibited";
  legacyVeto?: boolean;
  proposedRule?: string;
  suggestedWords?: readonly string[];
  activity?: string;
}

/** Static evidence for a tool call. Any behavior triggers review.
 * Only requiresUserApproval reserves the decision for a human. */
export interface DangerAnalysis {
  /** Detected behavior ids (deduped). */
  behaviors: string[];
  writes?: readonly WriteTarget[];
  /** Localized labels for display. */
  labels: { en: string; zh: string }[];
  /** True if a matched behavior is critical enough that only a human may
   *  decide: auto-mode verdicts never apply, the confirmation dialog is shown
   *  whenever a UI exists, and the operation is blocked when it does not. */
  requiresUserApproval: boolean;
  /** False when this operation cannot be safely keyed for memorized
   *  decisions because its target depends on runtime state (for example an
   *  unresolved working directory).  The flow then offers no memory choice
   *  and ignores existing entries for that operation. */
  memoryEligible?: boolean;
}

/** A persisted or in-memory allow-list decision. */
export interface AllowEntry {
  /** "bash", "write", or "edit". */
  tool: string;
  /** Old Bash keys lost whitespace, so never reuse them for the new exact match. */
  version?: 2;
  /** Digest of exact code or an absolute file path. */
  key: string;
  /** cwd at time of allow, for scoping. */
  cwd: string;
  /** Legacy entries may omit the timestamp. */
  timestamp?: string;
}

/** A remember-this-decision outcome from the confirmation dialog. */
export type RememberChoice = "none" | "session" | "permanent";

interface HostApproval {
  sessionId: string;
  toolName: string;
  toolCallId: string;
  approvalId: string;
}

export interface HostRequest extends HostApproval {
  source?: "tool" | "mode" | "user" | "restriction";
  input?: unknown;
  masked?: boolean;
  safetyChecks: boolean;
  answerable: boolean;
  signal?: AbortSignal;
}

export interface HostResolution extends HostApproval {
  approved: boolean;
  by: "local" | "extension";
}
