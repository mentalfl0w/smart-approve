import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detectLang, getI18n } from "../i18n";
import type { AgentToolResult, ExtensionAPI, ExtensionCtx, HostToolInfo, ToolDefinition } from "../types";

interface TestCallEvent {
  toolName: string;
  input: Record<string, unknown>;
}

interface TestHookResult {
  block?: boolean;
  reason?: string;
  input?: Record<string, unknown>;
}

export type TestHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

type TestCommand = Parameters<ExtensionAPI["registerCommand"]>[1];

interface HostHarness {
  api: ExtensionAPI;
  registered: ToolDefinition[];
  handlers: Map<string, TestHandler[]>;
  commands: Map<string, TestCommand>;
  delegated: Record<string, unknown>[];
  notices: string[];
  initialize: (ctx: ExtensionCtx) => Promise<void>;
}

type OmpCallResult =
  | { kind: "ready"; input: Record<string, unknown> }
  | { kind: "blocked"; reason: string };

export function isTestCallEvent(value: unknown): value is TestCallEvent {
  return value !== null &&
    typeof value === "object" &&
    "toolName" in value &&
    typeof value.toolName === "string" &&
    "input" in value &&
    value.input !== null &&
    typeof value.input === "object" &&
    !Array.isArray(value.input);
}

function isTestHookResult(value: unknown): value is TestHookResult {
  if (value === null || typeof value !== "object") return false;
  if ("block" in value && value.block !== undefined && typeof value.block !== "boolean") return false;
  if ("reason" in value && value.reason !== undefined && typeof value.reason !== "string") return false;
  if (
    "input" in value &&
    value.input !== undefined &&
    (value.input === null || typeof value.input !== "object" || Array.isArray(value.input))
  ) {
    return false;
  }
  return true;
}

export function isBlocked(value: unknown): value is { block: true; reason: string } {
  return value !== null &&
    typeof value === "object" &&
    "block" in value &&
    value.block === true &&
    "reason" in value &&
    typeof value.reason === "string";
}

export function makeContext(
  delegated: Record<string, unknown>[],
  notices: string[],
  hasUI = false,
  sessionId: string | null = "test-session",
  cwd = "/work/project",
): ExtensionCtx {
  const resolvedSessionId = sessionId ?? undefined;
  const context = {
    hasUI,
    hasPendingMessages: () => false,
    cwd,
    signal: undefined,
    sessionManager: resolvedSessionId === undefined
      ? undefined
      : { getSessionId: () => resolvedSessionId },
    ui: {
      confirm: async () => false,
      select: async (_title: string, choices: string[]) => choices.find(label => label === getI18n(detectLang()).sessionAllow)!,
      setStatus: () => undefined,
      notify: (message: string) => notices.push(message),
    },
    invokeTool: async (params: Record<string, unknown>) => {
      delegated.push(params);
      const serviceName = params.name;
      return {
        content: [{ type: "text", text: "native result" }],
        details: typeof serviceName === "string"
          ? { service: { name: serviceName, state: "running" } }
          : { native: true },
      } as AgentToolResult;
    },
  };
  // This object is a structural stand-in for the runtime-created extension context.
  return context as unknown as ExtensionCtx;
}

export function makeHost(tools: HostToolInfo[], beforeHandlers: TestHandler[] = []): HostHarness {
  const registered: ToolDefinition[] = [];
  const handlers = new Map<string, TestHandler[]>([
    ["tool_call", [...beforeHandlers]],
    ["tool_result", []],
    ["session_start", []],
    ["session_shutdown", []],
  ]);
  const commands = new Map<string, TestCommand>();
  const delegated: Record<string, unknown>[] = [];
  const notices: string[] = [];
  let runtimeInitialized = false;
  const field = () => {
    const builder: { optional: () => unknown; describe: (text: string) => unknown } = {
      optional: () => builder,
      describe: (_text) => builder,
    };
    return builder;
  };
  const api = {
    on: (event: string, handler: TestHandler) => {
      const bucket = handlers.get(event) ?? [];
      bucket.push(handler);
      handlers.set(event, bucket);
    },
    registerCommand: (name: string, definition: TestCommand) => {
      commands.set(name, definition);
    },
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    registerTool: (tool: ToolDefinition) => registered.push(tool),
    getAllTools: () => {
      if (!runtimeInitialized) throw new Error("Extension runtime not initialized");
      return tools;
    },
    zod: {
      object: (value: unknown) => value,
      string: field,
      number: field,
      boolean: field,
      enum: (values: readonly string[]) => ({ values }),
    },
  } as unknown as ExtensionAPI;
  return {
    api,
    registered,
    handlers,
    commands,
    delegated,
    notices,
    initialize: async (ctx) => {
      runtimeInitialized = true;
      for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
    },
  };
}

export function builtin(name: string, parameters: unknown): HostToolInfo {
  return {
    name,
    description: `Native ${name} instructions`,
    parameters,
    sourceInfo: { source: "builtin" },
  };
}

export async function withTemporaryHome(run: (home: string) => Promise<void>): Promise<void> {
  const previous = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-host-test-"));
  process.env.HOME = home;
  fs.mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
  try {
    await run(home);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

export async function runOmpToolCallHandlers(
  handlers: TestHandler[],
  toolName: string,
  input: Record<string, unknown>,
  ctx: ExtensionCtx,
): Promise<OmpCallResult> {
  let effectiveInput = input;
  for (const handler of handlers) {
    const result = await handler({ toolName, input }, ctx);
    if (isTestHookResult(result) && result.block) {
      return { kind: "blocked", reason: result.reason ?? "blocked" };
    }
    if (isTestHookResult(result) && result.input !== undefined) effectiveInput = result.input;
  }
  return { kind: "ready", input: effectiveInput };
}

export async function runPiToolCallHandlers(
  handlers: TestHandler[],
  event: TestCallEvent,
  ctx: ExtensionCtx,
): Promise<unknown> {
  for (const handler of handlers) {
    const result = await handler(event, ctx);
    if (isBlocked(result)) return result;
  }
  return undefined;
}

/** Input events arrive before the host appends the corresponding user entry. */
export function testBranch() {
  const entries: { id: string; parentId: string | null; type: string; message: { role: string } }[] = [];
  const getLeafId = () => entries.at(-1)?.id ?? null;
  return {
    getLeafId,
    getEntry: (id: string) => entries.find(entry => entry.id === id),
    append(role = "user") {
      entries.push({ id: String(entries.length + 1), parentId: getLeafId(), type: "message", message: { role } });
    },
  };
}
