/**
 * Smart Approve — configuration.
 *
 * Loads JSON config from ~/.omp/agent/smart-approve.json (or ~/.pi/agent/...)
 * and deep-merges over defaults.  Encapsulates config + paths so callers
 * don't repeat directory-resolution logic.
 */

import { readJson, updateJson } from "./json-file";
import * as path from "node:path";
import * as os from "node:os";
import type { ExtensionAPI, ExtensionCtx } from "../types";
import type { LoggerLike } from "./logger";
import { DEFAULT_PROTECTED_PATHS } from "../analysis/paths";

export type ModelAnalysis = boolean | "auto-only";
export type ReviewChange = { model: string } | { llmAnalysis: ModelAnalysis };
export type ApprovalMode = "interactive" | "auto";
export type AutoFallback = "regex" | "block";
export type AutoBlockRisk = "high" | "medium";

export interface SmartApproveConfig {
  enabled: boolean;
  /** Approval flow: interactive review or automatic decisions with optional escalation. */
  mode: ApprovalMode;
  /** Force every covered call with a subject through review even when static analysis flags nothing. */
  reviewAll: boolean;
  /** Use the five-state authorization policy for reviewed direct Bash and Eval calls. */
  consentReview?: boolean;
  /** Forward a fresh manual confirmation to the same OMP mode prompt, once. */
  relayManualApproval?: boolean;
  /** Require explicit approval in the current turn for recognized log reads. */
  requireTurnApprovalForLogs?: boolean;
  taskScopedApprovals?: boolean;
  /** Risk at or above this level cannot auto-allow. High risk can require human review. */
  autoBlockRisk: AutoBlockRisk;
  /** Auto mode: ask the operator instead of blocking on a model-based denial when a UI is available. */
  autoAskOnDeny: boolean;
  /** Auto mode: legacy compatibility key for LLM-chain failure behavior.
   *  The unified approval flow no longer auto-allows operations without a
   *  usable verdict: a UI session asks the user, and a headless session
   *  blocks.  This key is still parsed and written back untouched so
   *  existing user configs keep loading, but it does not affect decisions.
   *  See `autoInHeadless` for the no-UI model gate. */
  autoFallback: AutoFallback;
  /** Auto mode: subagent sessions (no UI) also use model verdicts.  Valid
   *  verdicts are auto-decided only when this is true; no-verdict operations
   *  still block without a UI. */
  autoInHeadless: boolean;
  /** Per-tool coverage toggles. */
  coverage: { eval: boolean };
  /** Protected path glob patterns for write/edit interception. */
  protectedPaths: string[];
  /** "auto-only" skips advisory calls when only a person may decide. */
  llmAnalysis: ModelAnalysis;
  /** Include the requested edit and conversation excerpts for direct file reviews. */
  shareProtectedContent: boolean;
  /** Whether to remember decisions. */
  rememberDecisions: boolean;
  /** Max characters of session context to feed the LLM. */
  contextMaxChars: number;
  /** Total model review deadline in milliseconds. Zero disables the deadline. */
  analysisTimeoutMs: number;
  /** Chat role alias/provider/id, or an exact provider/model-id registered as
   *  a Pi classifier or OMP native judgment model. OMP may default to a
   *  registered Terra when the existing reviewer provider is Codex; otherwise @tiny.
   *  `@current` is plugin-local and strict current-only: it follows the live
   *  session model at its exact provider/model-id, never falls back
   *  to an alias, and returns no verdict when no live model is exposed or the
   *  current attempt fails. */
  model: string;
}

const DEFAULT_CONFIG: SmartApproveConfig = {
  enabled: true,
  mode: "interactive",
  reviewAll: false,
  consentReview: true,
  relayManualApproval: false,
  requireTurnApprovalForLogs: false,
  taskScopedApprovals: false,
  autoBlockRisk: "high",
  autoAskOnDeny: false,
  autoFallback: "regex",
  autoInHeadless: false,
  coverage: { eval: true },
  protectedPaths: DEFAULT_PROTECTED_PATHS,
  llmAnalysis: true,
  shareProtectedContent: false,
  rememberDecisions: true,
  contextMaxChars: 3000,
  analysisTimeoutMs: 30_000,
  model: "@tiny",
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configObject(parsed: unknown): Record<string, unknown> {
  if (parsed === undefined) return {};
  if (!isObject(parsed)) throw new Error("Expected a configuration object");
  return parsed;
}

export function validSelector(value: string): boolean {
  return /^(?:@[\w.-]+|[^\s/]+\/[^\s/]+(?:\/[^\s/]+)*)$/.test(value) && !/[\x00-\x1f\x7f]/.test(value);
}

/** Report field names only. Unknown fields belong to the user and survive saves. */
function mergeConfig(raw: Record<string, unknown>, issues: string[]): SmartApproveConfig {
  const config = { ...DEFAULT_CONFIG, coverage: { ...DEFAULT_CONFIG.coverage } };
  for (const key of ["enabled", "reviewAll", "consentReview", "relayManualApproval", "taskScopedApprovals", "requireTurnApprovalForLogs", "autoAskOnDeny", "autoInHeadless", "shareProtectedContent", "rememberDecisions"] as const) {
    if (!(key in raw)) continue;
    if (typeof raw[key] === "boolean") config[key] = raw[key];
    else issues.push(key);
  }
  for (const key of ["analysisTimeoutMs", "contextMaxChars"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
        (key !== "analysisTimeoutMs" || value <= 2_147_483_647)) config[key] = value;
    else issues.push(key);
  }
  if ("mode" in raw) {
    if (raw.mode === "auto" || raw.mode === "interactive") config.mode = raw.mode;
    else issues.push("mode");
  }
  if ("autoBlockRisk" in raw) {
    if (raw.autoBlockRisk === "medium" || raw.autoBlockRisk === "high") config.autoBlockRisk = raw.autoBlockRisk;
    else issues.push("autoBlockRisk");
  }
  if (raw.autoFallback === "block") config.autoFallback = "block";
  if ("coverage" in raw) {
    if (!isObject(raw.coverage)) issues.push("coverage");
    else if (typeof raw.coverage.eval === "boolean") config.coverage.eval = raw.coverage.eval;
    else if ("eval" in raw.coverage) issues.push("coverage.eval");
  }
  if ("protectedPaths" in raw) {
    const paths = raw.protectedPaths;
    const valid = Array.isArray(paths)
      ? paths.filter((path): path is string => typeof path === "string" && !!path.replace(/^!/, "").trim())
      : [];
    if (Array.isArray(paths) && paths.length === valid.length) config.protectedPaths = valid;
    else {
      issues.push("protectedPaths");
      // A partly broken list must not weaken the built-in protections.
      config.protectedPaths = [...DEFAULT_PROTECTED_PATHS, ...valid.filter(path => !path.startsWith("!"))];
    }
  }
  if ("llmAnalysis" in raw) {
    if (typeof raw.llmAnalysis === "boolean" || raw.llmAnalysis === "auto-only") config.llmAnalysis = raw.llmAnalysis;
    else issues.push("llmAnalysis");
  }
  if ("model" in raw) {
    if (typeof raw.model === "string" && validSelector(raw.model.trim())) config.model = raw.model.trim();
    else issues.push("model");
  }
  if (issues.length) {
    config.llmAnalysis = false;
    config.rememberDecisions = false;
    config.relayManualApproval = false;
  }
  return config;
}

type HostProfile = Pick<ExtensionAPI, "pi" | "zod">;

/** Select the active host profile even when both hosts are installed. */
export function getConfigDir(api?: HostProfile): string {
  const home = process.env.HOME || os.homedir();
  const active = api?.pi?.getAgentDir?.();
  if (active) return active;
  if (api?.zod || api?.pi) return path.join(home, ".omp", "agent");
  const custom = process.env.PI_CODING_AGENT_DIR;
  if (!custom) return path.join(home, ".pi", "agent");
  return path.resolve(custom.replace(/^~(?=[/\\]|$)/, () => home));
}

/** Read defaults once and write only the keys explicitly requested by a command. */
export class ConfigStore {
  readonly config: SmartApproveConfig;
  readonly issues: string[] = [];
  private reviews = new AbortController();
  private readonly ompHost: boolean;

  get reviewSignal(): AbortSignal {
    return this.reviews.signal;
  }
  readonly configPath: string;
  readonly allowListPath: string;
  /** Top-level keys present in the user's config file.  Runtime defaults and
   *  values written by persist() do not count. */
  private readonly configuredKeys = new Set<string>();

  constructor(private readonly logger?: LoggerLike, configDir?: string, host?: HostProfile) {
    const dir = configDir ?? getConfigDir(host);
    this.configPath = path.join(dir, "smart-approve.json");
    this.allowListPath = path.join(dir, "smart-approve-allow.json");
    this.config = this.load();
    this.ompHost = !!(host?.pi || host?.zod);
    // OMP bounds tool_call handlers at 30s by default. Leave time for the
    // missing-verdict path to open a dialog or return a headless block.
    if ((host?.pi || host?.zod) && !this.wasConfigured("analysisTimeoutMs")) {
      this.config.analysisTimeoutMs = 25_000;
    }
  }

  /** True when the user explicitly wrote this key in smart-approve.json. */
  wasConfigured(key: keyof SmartApproveConfig): boolean {
    return this.configuredKeys.has(key);
  }

  private load(): SmartApproveConfig {
    let raw: Record<string, unknown>;
    try {
      raw = configObject(readJson(this.configPath));
    } catch {
      this.issues.push("smart-approve.json");
      raw = {};
    }
    for (const key of Object.keys(raw)) this.configuredKeys.add(key);
    const config = mergeConfig(raw, this.issues);
    if (this.issues.length) this.logger?.log(`invalid configuration: ${this.issues.join(", ")}`);
    return config;
  }

  invalidateReviews(): void {
    const previous = this.reviews;
    this.reviews = new AbortController();
    previous.abort();
  }

  /** Select an exact registered OMP model without probing credentials or persisting a default. */
  selectDefaultReviewer(ctx: ExtensionCtx): void {
    if (!this.ompHost || this.wasConfigured("model") || this.issues.length || !ctx.modelRegistry?.find) return;
    let next = "@tiny";
    try {
      const tiny = ctx.models?.resolve?.("@tiny");
      const provider = tiny?.provider ?? (ctx.models?.current ? ctx.models.current() : ctx.model)?.provider;
      if (provider === "openai-codex") {
        const model = ctx.modelRegistry.find(provider, "gpt-6.1-terra");
        if (model?.provider === provider && model.id === "gpt-6.1-terra" &&
            ctx.modelRegistry.hasConfiguredAuth?.(model) !== false) next = "openai-codex/gpt-6.1-terra";
      }
    } catch {
      // A host lookup failure must not prevent the tool gate from running.
      this.logger?.log("Default reviewer lookup failed; retaining role resolution");
    }
    if (this.config.model !== next) {
      this.config.model = next;
      this.invalidateReviews();
    }
  }

  /** A pending review must never switch providers or apply a stale verdict. */
  setReview(change: ReviewChange): boolean {
    if (this.issues.length || !this.persist(change)) return false;
    if ("model" in change) this.configuredKeys.add("model");
    const changed = "model" in change
      ? change.model !== this.config.model
      : change.llmAnalysis !== this.config.llmAnalysis;
    if (changed) {
      Object.assign(this.config, change);
      this.invalidateReviews();
    }
    return true;
  }

  /** No pending writes: a failed save must never leak into a later, unrelated command. */
  persist(change: { mode: ApprovalMode } | { enabled: boolean } | ReviewChange): boolean {
    try {
      updateJson(this.configPath, previous => ({ ...configObject(previous), ...change }));
      this.logger?.log(`config persisted: ${this.configPath}`);
      return true;
    } catch {
      this.logger?.log(`config persist failed: ${this.configPath}`);
      return false;
    }
  }
}
