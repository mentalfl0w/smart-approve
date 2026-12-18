/**
 * Smart Approve — type definitions.
 *
 * Extension API surface, tool-call event/ctx shapes, and the risk-analysis
 * result contract returned by the configured reviewer.  Kept free of runtime code so
 * every other module can import the contracts it needs without pulling in
 * side-effecting state.
 */
import type { WriteTarget } from "./analysis/write-scope";
import type { Rule } from "./approval/rule-types";
import type { Api, ApiKey, Model } from "@oh-my-pi/pi-ai";


// ── Extension API surface (minimal; no host import) ──────────────────

export interface ExtensionAPI {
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
  on(
    event: "session_start" | "session_switch" | "session_branch" | "session_clear" | "session_shutdown",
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
  /** Register a custom tool callable by the LLM. */
  registerTool<TParams = unknown, TDetails = unknown>(tool: ToolDefinition<TParams, TDetails>): void;
  /** Return the current configured tool schemas and source metadata when supported. */
  getAllTools?: () => HostToolInfo[];
  /** Injected zod module for tool parameter schemas (runtime-injected by host). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  zod: any;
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

/** Tool definition for registerTool. */
export interface ToolDefinition<TParams = unknown, TDetails = unknown> {
  name: string;
  label?: string;
  description: string;
  parameters: unknown;
  approval?: string;
  deferrable?: boolean;
  hidden?: boolean;
  strict?: boolean;
  execute(
    toolCallId: string,
    params: TParams,
    signal: AbortSignal | undefined,
    onUpdate: ((update: { content: unknown[]; details?: unknown }) => void) | undefined,
    ctx: ExtensionCtx,
  ): Promise<AgentToolResult<TDetails>>;
  onSession?: (event: { reason: string }, ctx: ExtensionCtx) => void | Promise<void>;
}

/** Tool result returned by custom tool execute(). */
export interface AgentToolResult<TDetails = unknown> {
  content: Array<{ type: "text"; text: string }>;
  details?: TDetails;
  isError?: boolean;
}
export interface ToolCallEvent {
  toolName: string;
  toolCallId?: string;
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
  hasUI: boolean;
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
  sessionManager?: {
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
  /** Delegate to the native built-in tool of the same name. */
  invokeTool?: <TDetails = unknown>(
    params: Record<string, unknown>,
    options?: { signal?: AbortSignal; onUpdate?: unknown },
  ) => Promise<AgentToolResult<TDetails>>;

}

/** Minimal chainable zod surface used by gate tool schemas. */
export interface ZodFieldBuilder {
  describe(text: string): ZodFieldBuilder;
  optional(): ZodFieldBuilder;
}

/** The host-injected zod builder, narrowed to what gates need. */
export interface ZodLike {
  object(spec: Record<string, unknown>): unknown;
  string(): ZodFieldBuilder;
  number(): ZodFieldBuilder;
  boolean(): ZodFieldBuilder;
  enum(values: readonly string[]): unknown;
}

// ── Domain value objects ─────────────────────────────────────────────

export interface SemanticReview {
  scope: string;
  operations?: readonly string[];
  prefixSteps?: number;
  /** Absent when only a single rule for the complete workflow can apply. */
  operationScopes?: readonly string[];
  /** Eligible public IDs per position, after filtering and prompt packing. */
  operationRuleCandidates?: readonly (readonly string[])[];
  rules: readonly (Rule | { scope: string; anyOf: readonly Pick<Rule, "id" | "text">[] })[];
  /** Activity labels are grouping hints only, never rule IDs or authorization. */
  knownActivities?: readonly string[];
  /** Relative to the host project; only supplied when evaluating durable grants. */
  workingDirectory?: string;
  /** Even if no candidate fits, a model allow must not bypass the missing match. */
  rulesOmitted?: boolean;
  /** Only chat reviewers can interpret an operator-written rule. */
  onChat?: () => void;
}

/** Model analysis result from the configured reviewer. */
export interface RiskAnalysis {
  risk?: string;
  summary?: string;
  detail?: string;
  recommend?: string;
  proposedRule?: string;
  activity?: string;
  equivalentActivities?: readonly string[];
  matchedRuleId?: string;
  operationRuleIds?: readonly (string | null)[];
  combinedEffectsCovered?: boolean;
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

/** Compact excerpts of the agent's conversation history fed to the LLM. */
export interface SessionContext {
  firstUser: string | null;
  recentAssistant: string[];
}

/** A remember-this-decision outcome from the confirmation dialog. */
export type RememberChoice = "none" | "session" | "permanent";
