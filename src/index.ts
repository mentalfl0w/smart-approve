/** Hosts retain native execution and permission checks for both Bash and Eval. */
import { Dispatch } from "./runtime/dispatch";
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
import { AutoDecisionPolicy, turnReadsEnabled } from "./approval/policy";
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
  private readonly evalGate: EvalToolGate;
  private readonly dispatch: Dispatch;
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
    const finalCheck = pi.supportsFinalToolCall === true;
    this.command = new ApprovalCommand(this.modeManager, this.configStore, this.lifetimes, t, this.rules, finalCheck);
    this.dispatch = new Dispatch(finalCheck, this.command, this.lifetimes);
    const omp = !!(pi.pi || pi.zod);
    const reviewer = (constraints: boolean) => new ModelInvoker(this.logger, this.configStore.config.analysisTimeoutMs,
      undefined, undefined, new NativeDecisionProtocol(constraints), omp);
    const shared = {
      rules: this.rules,
      isEnabled: (ctx: ExtensionCtx) => this.modeManager.enabled(sessionIdOf(ctx)),
      config: this.configStore.config,
      allowList: this.allowList,
      lifetimes: this.lifetimes,
      reviewSettingsSignal: () => this.configStore.reviewSignal,
      contextGatherer: this.context,
      modelInvoker: reviewer(false),
      constraintReviewer: reviewer(true),
      explicitConsentReview: this.configStore.config.consentReview,
      policy: new AutoDecisionPolicy(this.configStore.config),
      logger: this.logger,
      lang,
      t,
      protectedPathMatcher: pathMatcher,
      hostTools: () => this.pi.getAllTools?.() ?? [],
    };
    this.bashGate = new BashToolGate(shared);
    this.evalGate = new EvalToolGate(shared);
    this.files = new FileToolGate(shared, pathMatcher);
  }

  private covered(tool: string, ctx: ExtensionCtx) {
    return this.modeManager.enabled(sessionIdOf(ctx)) && (tool === "bash" ||
      (tool === "eval" && this.configStore.config.coverage.eval) ||
      ["write", "edit", "apply_patch", "ast_edit"].includes(tool));
  }

  private async beforeCall(event: ToolCallEvent, ctx: ExtensionCtx) {
    const { toolName, input } = event;
    if (!this.covered(toolName, ctx)) return;
    this.configStore.selectDefaultReviewer(ctx);
    const check = (gate: ToolGate, params: unknown) => this.dispatch.review(event, ctx,
      (signal, save) => gate.authorize(params, signal, ctx, toolName === "write" ? "proc" : "tool", save));
    if (toolName === "bash") return check(this.bashGate, input);
    if (toolName === "eval") return check(this.evalGate, input);
    if (toolName === "write" && this.procInputEnabled) {
      const call = serviceCall(event, ctx);
      if (call?.tool === "bash") return check(this.bashGate, call.params);
      if (call?.tool === "eval" && this.configStore.config.coverage.eval) return check(this.evalGate, call.params);
    }
    return this.dispatch.review(event, ctx, (signal, save) => this.files.prepare(event, ctx, signal, save));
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
    this.pi.on("input", (event, ctx) => this.lifetimes.input(ctx, event, turnReadsEnabled(this.configStore.config)));
    for (const event of ["session_tree", "session_compact"] as const) {
      this.pi.on(event, (_event, ctx) => this.lifetimes.invalidateTurn(sessionIdOf(ctx)));
    }
    this.pi.on("turn_end", (_event, ctx) => this.dispatch.clear(sessionIdOf(ctx), ctx.agent?.id));
    this.pi.on("tool_call", (event, ctx) => this.beforeCall(event, ctx));
    if (this.pi.supportsFinalToolCall === true) {
      this.pi.on("tool_approval_requested", (event, ctx) => {
        if (this.covered(event.toolName, ctx)) {
          this.dispatch.requested(event, ctx, this.configStore.config.relayManualApproval === true);
        }
      });
      this.pi.on("tool_approval_resolved", (event, ctx) => this.dispatch.resolved(event, ctx));
      this.pi.on("tool_call_final", (event, ctx) => {
        return this.dispatch.final(event, ctx, this.covered(event.toolName, ctx));
      });
    }
    this.pi.on("tool_result", async (event: ToolResultEvent, ctx: ExtensionCtx) => {
      this.dispatch.result(event, ctx);
      if (this.procInputEnabled) {
        if (event.toolName === "bash") this.bashGate.onResult(event, ctx);
        else onServiceResult(event, ctx);
      }
    });

    this.pi.on("session_start", async (_event, ctx: ExtensionCtx) => {
      this.configStore.selectDefaultReviewer(ctx);
      this.hostSessionId = sessionIdOf(ctx);
      this.lifetimes.linkTask(ctx);
      this.modeManager.start(this.hostSessionId);
      this.initializeHostTools(ctx);
      this.command.start(ctx);
    });

    this.pi.registerCommand("smart-approve", {
      description: "Manage approval mode, rules, suggestions, model and analysis settings",
      getArgumentCompletions: prefix => this.command.complete(prefix),
      handler: (args: unknown, ctx: ExtensionCtx) => {
        this.configStore.selectDefaultReviewer(ctx);
        return this.command.handle(args, ctx);
      },
    });

    for (const event of ["session_switch", "session_branch", "session_clear"] as const) {
      this.pi.on(event, (_event, ctx) => {
        this.endSession(this.hostSessionId);
        this.configStore.selectDefaultReviewer(ctx);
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
    this.dispatch.clear(id);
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
