import { FileToolGate as FileGate } from "./file-tool";
import type { ToolCallEvent } from "../types";
import { cancelledResult } from "../approval/flow";
import type { ExtensionCtx, AgentToolResult, HostToolInfo, RiskAnalysis } from "../types";
import type { GrantSubject } from "../approval/allowlist";
import { getI18n } from "../i18n";
import type { Lang } from "../i18n";
import { AutoDecisionPolicy } from "../approval/policy";
import type { SmartApproveConfig } from "../runtime/config";
import type { GateDeps, ToolGate } from "./gate";

function makeConfig(overrides: Partial<SmartApproveConfig> = {}): SmartApproveConfig {
  return {
    enabled: true,
    mode: "interactive",
    reviewAll: false,
    autoBlockRisk: "high",
    autoAskOnDeny: false,
    autoFallback: "regex",
    autoInHeadless: false,
    coverage: { eval: true },
    protectedPaths: [],
    llmAnalysis: true,
    shareProtectedContent: false,
    rememberDecisions: true,
    contextMaxChars: 3000,
    analysisTimeoutMs: 30_000,
    model: "@tiny",
    ...overrides,
  };
}

interface Calls {
  delegate: number;
  analyze: number;
  notify: string[];
  session: string[];
  permanent: string[];
  confirmBodies: string[];
  selectBodies: string[];
}

interface Harness {
  dispatch: (input: Record<string, unknown>) => Promise<AgentToolResult>;
  deps: GateDeps;
  ctx: ExtensionCtx;
  calls: Calls;
  confirmResult: boolean;
  selectResult: string | number | undefined;
  selectChoices: string[][] | null;
  selectTitle: string | null;
}

interface HarnessOptions {
  hasUI?: boolean;
  isAllowed?: boolean;
  analyzeResult?: RiskAnalysis | null;
  analyzeThrows?: boolean;
  hostTools?: readonly HostToolInfo[];
}

export function makeHarness(
  configOverrides: Partial<SmartApproveConfig> = {},
  opts: HarnessOptions = {},
): Harness {
  const config = makeConfig(configOverrides);
  const calls: Calls = {
    delegate: 0,
    analyze: 0,
    notify: [],
    session: [],
    permanent: [],
    confirmBodies: [],
    selectBodies: [],
  };
  const remembered = new Set<string>();
  const keyOf = (tool: string, key: GrantSubject, cwd: string): string => {
    const value = typeof key === "string" ? key : JSON.stringify(key.paths);
    return `${tool}:${value}:${cwd}`;
  };
  const harness: Harness = {
    deps: {
      config,
      allowList: {
        unapproved: (tool, keys, cwd) =>
          keys.filter(key => !opts.isAllowed && !remembered.has(keyOf(tool, key, cwd))),
        rememberSession: (tool: string, key: GrantSubject, cwd: string) => {
          remembered.add(keyOf(tool, key, cwd));
          calls.session.push(keyOf(tool, key, cwd));
        },
        rememberPermanent: (tool, keys, cwd) => {
          for (const key of keys) {
            remembered.add(keyOf(tool, key, cwd));
            calls.permanent.push(keyOf(tool, key, cwd));
          }
          return true;
        },
      },
      contextGatherer: {
        gather: () => [],
      },
      modelInvoker: {
        analyze: async (): Promise<RiskAnalysis | null> => {
          calls.analyze += 1;
          if (opts.analyzeThrows) throw new Error("model unavailable");
          return opts.analyzeResult === undefined
            ? { risk: "low", authorization: "in_scope" }
            : opts.analyzeResult;
        },
      },
      policy: new AutoDecisionPolicy(config),
      logger: { log: () => undefined },
      lang: "en" as Lang,
      t: getI18n("en"),
      protectedPathMatcher: {
        isProtected: (filePath: string) => filePath === ".env" || filePath.endsWith("/.env"),
      },
      hostTools: opts.hostTools ? () => opts.hostTools! : undefined,
    },
    ctx: {
      hasUI: opts.hasUI ?? true,
      cwd: "/work/project",
      ui: {
        confirm: async (title: string, body: string) => {
          calls.confirmBodies.push(title + "\n\n" + body);
          return harness.confirmResult;
        },
        select: async (title: string, choices: string[]) => {
          harness.selectChoices = [choices];
          harness.selectTitle = title;
          calls.selectBodies.push(title);
          return harness.selectResult;
        },
        setStatus: () => undefined,
        notify: (msg: string) => {
          calls.notify.push(msg);
        },
      },
    },
    dispatch: async () => {
      calls.delegate += 1;
      return { content: [{ type: "text", text: "native-run" }] };
    },
    calls,
    confirmResult: true,
    selectResult: undefined,
    selectChoices: null,
    selectTitle: null,
  };
  return harness;
}

export async function run(
  gate: new (deps: GateDeps) => ToolGate,
  h: Harness,
  params: unknown,
  signal?: AbortSignal,
): Promise<AgentToolResult> {
  const input = params as Record<string, unknown>;
  const result = await new gate(h.deps).authorize(input, signal, h.ctx);
  if (!result.allowed) return result.result;
  if (signal?.aborted || h.ctx.signal?.aborted) return cancelledResult();
  const stopped = result.commit?.();
  if (stopped) return stopped;
  return h.dispatch(input);
}

export function reasonOf(r: AgentToolResult): unknown {
  if (r.details && typeof r.details === "object" && "reason" in r.details) {
    return r.details.reason;
  }
  return undefined;
}

// Gate unit tests simulate immediate dispatch. Host tests exercise delayed results.
export class FileToolGate extends FileGate {
  async authorize(event: ToolCallEvent, ctx: ExtensionCtx) {
    const decision = await this.prepare(event, ctx);
    const stopped = decision.allowed ? decision.commit?.() : decision.result;
    if (stopped) return { block: true, reason: stopped.content[0].text };
  }
}
