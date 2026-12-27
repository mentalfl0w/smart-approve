/** Hosts retain native execution and permission checks for both Bash and Eval. */
import { isDeepStrictEqual } from "node:util";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCtx,
  ToolCallEvent,
  ToolResultEvent,
} from "./types";
import { Logger } from "./runtime/logger";
import { detectLang, getI18n } from "./i18n";
import { ProtectedPathMatcher } from "./analysis/paths";
import { ApprovalCommand } from "./runtime/command";
import { SessionLifetimes, sessionIdOf } from "./runtime/session";
import { ConfigStore, getConfigDir } from "./runtime/config";
import { AllowList } from "./approval/allowlist";
import { SemanticRules } from "./approval/semantic";
import { SessionContextGatherer } from "./models/context";
import { ModelInvoker } from "./models/reviewer";
import { NativeDecisionProtocol } from "./models/native-decision-protocol";
import { AutoDecisionPolicy } from "./approval/policy";
import { ModeManager, type CoverageSummary } from "./runtime/mode-manager";
import { BashToolGate } from "./tools/bash-tool";
import { EvalToolGate } from "./tools/eval-tool";
import { FileToolGate } from "./tools/file-tool";
import { onServiceResult, serviceCall } from "./tools/proc-events";
import { forgetSessionServices } from "./tools/proc-input-guard";
import type { ToolGate } from "./tools/gate";

class SmartApprove {
  private readonly logger: Logger;
  private readonly context: SessionContextGatherer;
  private readonly command: ApprovalCommand;
  private readonly configStore: ConfigStore;
  private readonly lifetimes = new SessionLifetimes((id, keep) => this.rules.expireWorkflows(id, keep));
  private readonly rules: SemanticRules;
  private readonly allowList: AllowList;
  private readonly files: FileToolGate;
  private readonly coverage: CoverageSummary;
  private readonly modeManager: ModeManager;
  private readonly bashGate: BashToolGate;
  private readonly consentBashGate?: BashToolGate;
  private readonly consentEvalGate?: EvalToolGate;
  private readonly evalGate: EvalToolGate;
  private readonly pending = new Map<string, (input: unknown) => void>();
  private procInputEnabled = false;
  private hostSessionId: string | undefined;
  private toolsInitialized = false;

  constructor(private readonly pi: ExtensionAPI) {
    const dir = getConfigDir(pi);
    this.logger = new Logger(path.join(dir, "logs"));
    this.context = new SessionContextGatherer(this.logger);
    this.configStore = new ConfigStore(this.logger, dir, pi);
    this.allowList = new AllowList(this.configStore.allowListPath);
    this.rules = new SemanticRules(dir);
    const pathMatcher = new ProtectedPathMatcher(this.configStore.config.protectedPaths);
    this.coverage = { bash: false, eval: false, procInput: "false", protectedPaths: false };
    this.modeManager = new ModeManager(this.configStore, this.logger, this.coverage);
    const lang = detectLang();
    const t = getI18n(lang);
    this.command = new ApprovalCommand(this.modeManager, this.configStore, this.lifetimes, t, this.rules);
    const constraintReviewer = new ModelInvoker(this.logger, this.configStore.config.analysisTimeoutMs,
      undefined, undefined, new NativeDecisionProtocol(true));
    const shared = {
      rules: this.rules,
      isEnabled: (ctx: ExtensionCtx) => this.modeManager.enabled(sessionIdOf(ctx)),
      config: this.configStore.config,
      allowList: this.allowList,
      lifetimes: this.lifetimes,
      reviewSettingsSignal: () => this.configStore.reviewSignal,
      contextGatherer: this.context,
      modelInvoker: new ModelInvoker(this.logger, this.configStore.config.analysisTimeoutMs),
      constraintReviewer,
      policy: new AutoDecisionPolicy(this.configStore.config),
      logger: this.logger,
      lang,
      t,
      protectedPathMatcher: pathMatcher,
      hostTools: () => this.pi.getAllTools?.() ?? [],
    };
    this.bashGate = new BashToolGate(shared);
    if (shared.config.consentReview) {
      const consent = {
        ...shared,
        explicitConsentReview: true,
        modelInvoker: constraintReviewer,
      };
      this.consentBashGate = new BashToolGate(consent);
      this.consentEvalGate = new EvalToolGate(consent);
    }
    this.evalGate = new EvalToolGate(shared);
    this.files = new FileToolGate(shared, pathMatcher);
  }

  private async beforeCall(event: ToolCallEvent, ctx: ExtensionCtx) {
    const { toolName, input } = event;
    const check = async (gate: ToolGate, params: unknown) => {
      const id = event.toolCallId;
      const key = id && JSON.stringify([sessionIdOf(ctx), toolName, id]);
      if (key) this.pending.delete(key);
      const original = structuredClone(input);
      const invalidated = new AbortController();
      const defer = (save: () => void) => {
        if (key) this.pending.set(key, actual => { if (isDeepStrictEqual(original, actual)) save(); });
      };
      const result = await gate.authorize(params, invalidated.signal, ctx, toolName === "write" ? "proc" : "tool",
        !key && (gate === this.consentBashGate || gate === this.consentEvalGate) ? undefined : defer);
      if (result.allowed) {
        if (ctx.signal?.aborted || event.toolCallId !== id || event.toolName !== toolName || !isDeepStrictEqual(original, event.input)) {
          invalidated.abort(); // Release any queued reviewer without publishing the decision.
          return { block: true, reason: "Smart Approve review cancelled or input changed" };
        }
        const stopped = result.commit?.();
        if (stopped) return { block: true, reason: stopped.content[0]?.text || "Blocked by Smart Approve" };
      } else {
        return { block: true, reason: result.result.content[0]?.text || "Blocked by Smart Approve" };
      }
    };
    if (toolName === "bash") return check(this.consentBashGate ?? this.bashGate, input);
    if (toolName === "eval" && this.configStore.config.coverage.eval) return check(this.consentEvalGate ?? this.evalGate, input);
    if (toolName === "write" && this.procInputEnabled) {
      const call = serviceCall(event, ctx);
      if (call?.tool === "bash") return check(this.bashGate, call.params);
      if (call?.tool === "eval" && this.configStore.config.coverage.eval) {
        return check(this.evalGate, call.params);
      }
    }
    if (["write", "edit", "apply_patch", "ast_edit"].includes(toolName) &&
        this.modeManager.enabled(sessionIdOf(ctx))) {
      return this.files.authorize(event, ctx);
    }
  }

  register(): void {
    this.pi.on("message_start", (event, ctx) => {
      if (event.message?.role !== "user") return;
      const id = sessionIdOf(ctx);
      this.lifetimes.delivered(id, event.message);
      const config = this.configStore.config;
      if (id && config.consentReview && config.mode === "auto" && config.llmAnalysis && this.modeManager.enabled(id)) {
        this.context.delivered(event.message, this.lifetimes.signal(id), config.contextMaxChars);
      }
    });
    this.pi.on("input", (event, ctx) => this.lifetimes.input(ctx, event));
    for (const event of ["session_tree", "session_compact"] as const) {
      this.pi.on(event, (_event, ctx) => this.lifetimes.invalidateTurn(sessionIdOf(ctx)));
    }
    this.pi.on("turn_end", () => this.pending.clear());
    this.pi.on("tool_call", (event, ctx) => this.beforeCall(event, ctx));
    this.pi.on("tool_result", async (event: ToolResultEvent, ctx: ExtensionCtx) => {
      const key = event.toolCallId && JSON.stringify([sessionIdOf(ctx), event.toolName, event.toolCallId]);
      if (key) {
        const save = this.pending.get(key);
        this.pending.delete(key);
        if (event.isError === false) save?.(event.input);
      }
      if (this.procInputEnabled) {
        if (event.toolName === "bash") this.bashGate.onResult(event, ctx);
        else onServiceResult(event, ctx);
      }
    });

    this.pi.on("session_start", async (_event, ctx: ExtensionCtx) => {
      this.hostSessionId = sessionIdOf(ctx);
      this.lifetimes.linkTask(ctx);
      this.modeManager.start(this.hostSessionId);
      this.initializeHostTools(ctx);
      this.command.start(ctx);
    });

    this.pi.registerCommand("smart-approve", {
      description: "Manage approval mode, rules, suggestions, model and analysis settings",
      getArgumentCompletions: prefix => this.command.complete(prefix),
      handler: (args: unknown, ctx: ExtensionCtx) => this.command.handle(args, ctx),
    });

    for (const event of ["session_switch", "session_branch", "session_clear"] as const) {
      this.pi.on(event, (_event, ctx) => {
        this.endSession(this.hostSessionId);
        this.hostSessionId = sessionIdOf(ctx);
        this.lifetimes.linkTask(ctx);
        this.modeManager.start(this.hostSessionId);
        ctx.ui.setStatus("smart-approve", undefined);
        this.command.updateStatus(ctx);
      });
    }

    this.pi.on("session_shutdown", (_event, ctx) => {
      const id = sessionIdOf(ctx) ?? this.hostSessionId;
      this.endSession(id);
      if (this.hostSessionId === id) this.hostSessionId = undefined;
    });
  }

  private endSession(id?: string): void {
    this.pending.clear();
    this.lifetimes.end(id);
    this.modeManager.end(id);
    this.allowList.endSession(id);
    this.rules.endSession(id);
    forgetSessionServices(id);
  }

  /** Runtime actions such as getAllTools() are unavailable during factory loading. */
  private initializeHostTools(ctx: ExtensionCtx): void {
    if (this.toolsInitialized) return;
    this.toolsInitialized = true;

    const toolInventory = this.pi.getAllTools?.();
    const has = (name: string) => !toolInventory || toolInventory.some(tool => tool.name === name);
    this.coverage.bash = has("bash");
    this.coverage.eval = this.configStore.config.coverage.eval && has("eval");
    this.procInputEnabled = !!toolInventory?.some(tool => tool.name === "write" && tool.sourceInfo?.source === "builtin")
      && sessionIdOf(ctx) !== undefined;
    this.coverage.procInput = this.procInputEnabled ? this.coverage.eval ? "tracked" : "shell-only" : "false";

    this.coverage.protectedPaths = this.coverage.eval || ["write", "edit", "apply_patch", "ast_edit"].some(has);
  }
}

// Extension host expects a default export: (pi) => void, registering hooks.
export default function smartApprove(pi: ExtensionAPI): void {
  new SmartApprove(pi).register();
}
