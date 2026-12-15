import {
  StaticStringView,
  skipStaticWhitespace,
  readStaticString,
  readStaticIdentifier,
  escapeStaticRegExp,
} from "./static-values";

/** MCP capability inventory supplied by the host for one Eval analysis. */
export interface EvalHostToolContext {
  /** Registered MCP tool names callable as `tool.<name>`. */
  mcpToolNames?: ReadonlySet<string>;
  /** MCP server names exposed as Eval namespace globals. */
  mcpServerNames?: ReadonlySet<string>;
}

interface HostToolCallScan {
  /** A statically identified MCP call (`tool.mcp__x` or `server.method`). */
  mcp: boolean;
  /** A host tool or bridge was dispatched through an unresolved name. */
  dynamic: boolean;
}

/** Prelude methods on the kernel-local `tool` helper, not session tools. */
const TOOL_HELPER_METHODS: Record<string, true> = {
  defined: true,
  undefine: true,
};

/** Direct kernels for host dispatch.  `__omp_call_tool__` is the JS bridge
 *  the prelude itself uses; `_bridge_call` is its Python counterpart. */
const HOST_BRIDGE_CALL = /\b(?:__omp_call_tool__|_bridge_call)\s*\(/g;

const TOOL_TOKEN = /(?:\b(?:globalThis|global|self)\s*\.\s*)?\btool\b/g;

/** Parse `.<name>`, `?.<name>`, `["<name>"]`, or a dynamic subscript after
 *  the `tool` token.  Offsets stay aligned between the code and string views. */
function readToolMember(
  view: StaticStringView,
  cursor: number,
): { name?: string; dynamic: boolean } | undefined {
  cursor = skipStaticWhitespace(view.code, cursor);
  const optional = view.code.startsWith("?.", cursor);
  if (optional) cursor = skipStaticWhitespace(view.code, cursor + 2);
  if (view.code[cursor] === ".") {
    cursor = skipStaticWhitespace(view.code, cursor + 1);
    const identifier = readStaticIdentifier(view.code, cursor);
    return identifier ? { name: identifier.name, dynamic: false } : undefined;
  }
  if (view.code[cursor] === "[") {
    const inner = skipStaticWhitespace(view.text, cursor + 1);
    const literal = readStaticString(view.text, inner);
    if (!literal) return { dynamic: true };
    const closing = skipStaticWhitespace(view.text, literal.end);
    if (view.text[closing] !== "]") return { dynamic: true };
    return { name: literal.value, dynamic: false };
  }
  if (optional) {
    const identifier = readStaticIdentifier(view.code, cursor);
    return identifier ? { name: identifier.name, dynamic: false } : undefined;
  }
  return undefined;
}

/** Recognize MCP reachable through `tool.<name>` and host-tool dispatch with a
 *  name the analyzer cannot resolve.  Non-MCP session tools keep their own
 *  approval gates; only unresolved dispatch is raised here because no gate can
 *  attribute it to a concrete tool. */
export function scanToolBridgeCalls(
  view: StaticStringView,
  context?: EvalHostToolContext,
): HostToolCallScan {
  let mcp = false;
  let dynamic = false;

  TOOL_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOOL_TOKEN.exec(view.code)) !== null) {
    // Do not treat `other.tool` as the kernel prelude.
    if (match.index > 0 && /[\w$.]/.test(view.code[match.index - 1])) continue;
    const member = readToolMember(view, match.index + match[0].length);
    if (!member) continue;
    if (member.dynamic) {
      dynamic = true;
      continue;
    }
    const name = member.name;
    if (!name) continue;
    // `tool.write` file/host targets are extracted separately so their
    // protected-path checks keep their existing semantics.
    if (name === "write") continue;
    if (TOOL_HELPER_METHODS[name]) continue;
    if (name.startsWith("mcp__") || context?.mcpToolNames?.has(name) === true) {
      mcp = true;
      continue;
    }
    // Other concrete session tools are left to their own gates.
  }

  HOST_BRIDGE_CALL.lastIndex = 0;
  if (HOST_BRIDGE_CALL.test(view.code)) dynamic = true;

  return { mcp, dynamic };
}

/** Recognize MCP namespace calls such as `github.create_issue(...)` that OMP
 *  exposes when `mcp.evalNamespaces` binds MCP servers to Eval globals. */
export function scanMcpNamespaceCalls(
  view: StaticStringView,
  context?: EvalHostToolContext,
): HostToolCallScan {
  let mcp = false;
  let dynamic = false;
  const servers = [...(context?.mcpServerNames ?? [])].filter((name) =>
    /^[A-Za-z_$][\w$]*$/.test(name),
  );
  if (servers.length === 0) return { mcp, dynamic };

  const alternation = servers
    .sort((a, b) => b.length - a.length)
    .map(escapeStaticRegExp)
    .join("|");
  const token = new RegExp(
    `(?:\\b(?:globalThis|global|self)\\s*\\.\\s*)?\\b(?:${alternation})\\b`,
    "g",
  );
  token.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(view.code)) !== null) {
    // A namespace is a global, never a property of another object.
    if (match.index > 0 && /[\w$.]/.test(view.code[match.index - 1])) continue;
    const member = readToolMember(view, match.index + match[0].length);
    if (!member) continue;
    if (member.dynamic) {
      dynamic = true;
      continue;
    }
    if (member.name) mcp = true;
  }
  return { mcp, dynamic };
}
