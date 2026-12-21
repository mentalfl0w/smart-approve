/**
 * Smart Approve extension entry point.
 *
 * OMP Bash/Eval use same-name native wrappers. Pi keeps native tools and gates
 * them through tool_call; protected paths and tracked proc stdin use the same
 * pre-execution hook on both hosts.
 */

import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCtx,
  HostToolInfo,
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
import { AutoDecisionPolicy } from "./approval/policy";
import { ModeManager, type CoverageSummary } from "./runtime/mode-manager";
import { BashToolGate } from "./tools/bash-tool";
import { EvalToolGate } from "./tools/eval-tool";
import { FileToolGate } from "./tools/file-tool";
import { onServiceResult, serviceCall } from "./tools/proc-events";
import { forgetSessionServices } from "./tools/proc-input-guard";
import type { ToolGate } from "./tools/gate";

function findNativeTool(tools: HostToolInfo[] | undefined, name: string): HostToolInfo | undefined {
  return tools?.find((tool) => tool.name === name && tool.sourceInfo?.source === "builtin");
}

/**
 * Smart Approve extension orchestrator.
 *
 * Thin by design: each concern lives in its own class; this class only
 * constructs the collaborators and routes the two interception surfaces
 * (shadowed tools + tool_call events) through them.
 */
class SmartApprove {
  private readonly logger: Logger;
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
  private readonly eventGate = { bash: false, eval: false };
  private procInputEnabled = false;
  private hostSessionId: string | undefined;
  private toolsInitialized = false;

  constructor(private readonly pi: ExtensionAPI) {
    const dir = getConfigDir(pi);
    this.logger = new Logger(path.join(dir, "logs"));
    this.configStore = new ConfigStore(this.logger, dir, pi);
    this.allowList = new AllowList(this.configStore.allowListPath);
    this.rules = new SemanticRules(dir);
    const pathMatcher = new ProtectedPathMatcher(this.configStore.config.protectedPaths);
    this.coverage = { bash: false, eval: false, procInput: "false", protectedPaths: false };
    this.modeManager = new ModeManager(this.configStore, this.logger, this.coverage);
    const lang = detectLang();
    const t = getI18n(lang);
    this.command = new ApprovalCommand(this.modeManager, this.configStore, this.lifetimes, t, this.rules);
    const shared = {
      rules: this.rules,
      isEnabled: (ctx: ExtensionCtx) => this.modeManager.enabled(sessionIdOf(ctx)),
      config: this.configStore.config,
      allowList: this.allowList,
      lifetimes: this.lifetimes,
      reviewSettingsSignal: () => this.configStore.reviewSignal,
      contextGatherer: new SessionContextGatherer(this.logger),
      modelInvoker: new ModelInvoker(this.logger, this.configStore.config.analysisTimeoutMs),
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

  private async beforeCall(event: ToolCallEvent, ctx: ExtensionCtx) {
    const { toolName, input } = event;
    const check = async (gate: ToolGate, params: unknown) => {
      const result = await gate.authorize(params, ctx.signal, ctx, event.toolName === "write" ? "proc" : "tool");
      if (result.allowed) {
        const stopped = result.commit?.();
        if (stopped) return { block: true, reason: stopped.content[0]?.text || "Blocked by Smart Approve" };
      } else {
        return { block: true, reason: result.result.content[0]?.text || "Blocked by Smart Approve" };
      }
    };
    if (toolName === "bash" && this.eventGate.bash) return check(this.bashGate, input);
    if (toolName === "eval" && this.eventGate.eval) return check(this.evalGate, input);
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
      if (event.message?.role === "user") this.lifetimes.delivered(sessionIdOf(ctx), event.message);
    });
    this.pi.on("input", (event, ctx) => this.lifetimes.input(ctx, event));
    for (const event of ["session_tree", "session_compact"] as const) {
      this.pi.on(event, (_event, ctx) => this.lifetimes.invalidateTurn(sessionIdOf(ctx)));
    }
    this.pi.on("tool_call", (event, ctx) => this.beforeCall(event, ctx));
    this.pi.on("tool_result", async (event: ToolResultEvent, ctx: ExtensionCtx) => {
      if (this.procInputEnabled) onServiceResult(event, ctx);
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
    const nativeBash = findNativeTool(toolInventory, "bash");
    const nativeEval = findNativeTool(toolInventory, "eval");
    const nativeWrite = findNativeTool(toolInventory, "write");
    const sessionId = sessionIdOf(ctx);
    this.hostSessionId = sessionId;

    if (!toolInventory) {
      this.bashGate.register(this.pi);
      this.coverage.bash = true;
      if (this.configStore.config.coverage.eval) {
        this.evalGate.register(this.pi);
        this.coverage.eval = true;
      }
    } else if (nativeBash && nativeEval) {
      this.bashGate.register(this.pi, nativeBash);
      this.coverage.bash = true;
      if (this.configStore.config.coverage.eval) {
        this.evalGate.register(this.pi, nativeEval);
        this.coverage.eval = true;
      }
      // Proc stdin tracking needs both a public proc:// write target and a
      // stable session id for ownership/cleanup.
      this.procInputEnabled = nativeWrite !== undefined && sessionId !== undefined;
      this.coverage.procInput = this.procInputEnabled
        ? this.coverage.eval ? "tracked" : "shell-only"
        : "false";
    } else {
      this.eventGate.bash = toolInventory.some((tool) => tool.name === "bash");
      this.eventGate.eval =
        this.configStore.config.coverage.eval && toolInventory.some((tool) => tool.name === "eval");
      this.coverage.bash = this.eventGate.bash;
      this.coverage.eval = this.eventGate.eval;
      // Fallback hosts may still expose the public write tool and a stable
      // session id even when the native Bash/Eval wrappers are incomplete.
      this.procInputEnabled = nativeWrite !== undefined && sessionId !== undefined;
      this.coverage.procInput = this.procInputEnabled
        ? this.coverage.eval ? "tracked" : "shell-only"
        : "false";
    }

    this.coverage.protectedPaths =
      !toolInventory ||
      this.coverage.eval ||
      toolInventory.some((tool) => ["write", "edit", "apply_patch", "ast_edit"].includes(tool.name));
  }
}

// Extension host expects a default export: (pi) => void, registering hooks.
export default function smartApprove(pi: ExtensionAPI): void {
  new SmartApprove(pi).register();
}
