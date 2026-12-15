import {
  StaticStringView,
  StaticStringResolution,
  skipStaticWhitespace,
  readStaticString,
  readStaticIdentifier,
  hasShadowingBinding,
  resolveStaticExpression,
  resolveStaticConst,
} from "./static-values";

// ── Task Group static proc cancellation ──────────────────────────────
//
// Task Group cancels a Pool through the ordinary public write tool:
//   const result = await tool.write({ path: "proc://" + TG_GROUP + "/kill" });
// That path is dynamic by construction, so the generic write collector would
// otherwise require confirmation on every Pool cancel.  Recognize only the
// exact compiled shape: a `tool.write` call whose object contains only `path`,
// whose expression is a concatenation of literals and same-source string
// consts, whose `TG_PROTOCOL` is the Task Group wire protocol, and whose
// `TG_GROUP` is a newGroupId() value explicitly spliced into the target.

/** Tool-description marker Task Group may inspect on the registered Eval tool. */
export const TASK_GROUP_PROC_CANCEL_MARKER = "omp-task-group-pool-proc-cancel:v1";

/** Wire protocol embedded in every compiled Task Group eval program. */
const TASK_GROUP_PROTOCOL = "omp-task-group/eval-result-v1";

/** `newGroupId()` output: `tg` followed only by lowercase base-36 characters. */
const TASK_GROUP_ID = /^tg[a-z0-9]+$/;

const TASK_GROUP_PROC_WRITE = /\btool\s*\.\s*write\s*\(/g;
export function hasUntrustedToolBinding(code: string): boolean {
  return (
    /\bwith\s*\(/.test(code) ||
    /\b(?:eval|Function)\s*\(/.test(code) ||
    hasShadowingBinding("tool", code) ||
    /\btool\s*=(?!=)/.test(code) ||
    /\btool\s*(?:\.\s*write|\[\s*["']write["']\s*\])\s*(?:=(?!=)|\+=|-=|\*=|\/=)/.test(code) ||
    /\b(?:Object\.assign|Object\.defineProperty|Reflect\.set)\s*\(\s*tool\b/.test(code)
  );
}

/**
 * Match `tool.write({ path: <static concat> })` at `open` and verify the
 * Task Group fingerprint.  The object must contain only `path`; the target
 * must resolve to `proc://<TG_GROUP>/kill`; TG_GROUP must be an explicit
 * operand whose unique static const matches a Task Group id, and TG_PROTOCOL
 * must be the exact Task Group wire protocol.
 */
function isTaskGroupProcCancelAt(view: StaticStringView, open: number): boolean {
  let cursor = skipStaticWhitespace(view.text, open + 1);
  if (view.text[cursor] !== "{") return false;
  cursor = skipStaticWhitespace(view.text, cursor + 1);

  const key = readStaticIdentifier(view.text, cursor);
  if (!key || key.name !== "path") return false;
  cursor = skipStaticWhitespace(view.text, key.end);
  if (view.text[cursor] !== ":") return false;

  const target = resolveStaticExpression(view, cursor + 1, [], 0);
  if (!target) return false;
  cursor = skipStaticWhitespace(view.text, target.end);
  if (view.text[cursor] === ",") cursor = skipStaticWhitespace(view.text, cursor + 1);
  if (view.text[cursor] !== "}") return false;
  cursor = skipStaticWhitespace(view.text, cursor + 1);
  if (view.text[cursor] !== ")") return false;

  if (!target.identifiers.has("TG_GROUP")) return false;
  const protocol = resolveStaticConst("TG_PROTOCOL", view, [], 0);
  if (!protocol || protocol.value !== TASK_GROUP_PROTOCOL) return false;
  const group = resolveStaticConst("TG_GROUP", view, [], 0);
  if (!group || !TASK_GROUP_ID.test(group.value)) return false;
  return target.value === `proc://${group.value}/kill`;
}

/** Offsets of recognized Task Group pool-cancel `tool.write` calls. */
export function findTaskGroupProcCancelCalls(
  view: StaticStringView,
  toolBindingUntrusted: boolean,
): Set<number> {
  const offsets = new Set<number>();
  if (toolBindingUntrusted) return offsets;


  const candidates: number[] = [];
  TASK_GROUP_PROC_WRITE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TASK_GROUP_PROC_WRITE.exec(view.code)) !== null) {
    const start = match.index;
    if (start > 0 && /[\w$.]/.test(view.code[start - 1])) continue;
    candidates.push(start + match[0].lastIndexOf("("));
  }
  if (candidates.length === 0) return offsets;

  for (const open of candidates) {
    if (isTaskGroupProcCancelAt(view, open)) offsets.add(open);
  }
  return offsets;
}

export function isToolWriteCallAt(text: string, index: number): boolean {
  let cursor = index;
  while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor--;
  if (text[cursor - 1] !== ".") return false;
  cursor--;
  while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor--;
  const start = cursor - 4;
  return (
    start >= 0 &&
    text[start] === "t" &&
    text[start + 1] === "o" &&
    text[start + 2] === "o" &&
    text[start + 3] === "l" &&
    (start === 0 || !/[\w$.]/.test(text[start - 1]))
  );
}

/** Skip a quoted literal; returns the offset after its closing quote. */
function skipQuotedLiteral(text: string, start: number): number | undefined {
  const quote = text[start];
  let cursor = start + 1;
  while (cursor < text.length) {
    const character = text[cursor];
    if (character === "\\") {
      cursor += 2;
      continue;
    }
    if (character === quote) return cursor + 1;
    if (character === "\n" || character === "\r") return undefined;
    cursor++;
  }
  return undefined;
}

/** Skip a template literal, including nested `${...}` expressions. */
function skipTemplateLiteral(text: string, start: number): number | undefined {
  let cursor = start + 1;
  while (cursor < text.length) {
    const character = text[cursor];
    if (character === "\\") {
      cursor += 2;
      continue;
    }
    if (character === "`") return cursor + 1;
    if (character === "$" && text[cursor + 1] === "{") {
      const expressionEnd = skipInitializerExpression(text, cursor + 2);
      if (expressionEnd === undefined || text[expressionEnd] !== "}") return undefined;
      cursor = expressionEnd + 1;
      continue;
    }
    cursor++;
  }
  return undefined;
}

/**
 * Skip an arbitrary initializer expression until its top-level `,` or `}`.
 * Only the object's structure matters here; the value itself (for example
 * `JSON.stringify({...})`) is irrelevant to the static write target.
 * Bracket pairs and string/template literals must balance.  A top-level `/`
 * is rejected because regex literals can contain `,`/`}` and would otherwise
 * let a value smuggle extra object properties past this parser.
 */
function skipInitializerExpression(text: string, start: number): number | undefined {
  const stack: Array<"(" | "[" | "{"> = [];
  let cursor = start;
  while (cursor < text.length) {
    const character = text[cursor];
    if (character === "'" || character === "\"") {
      const end = skipQuotedLiteral(text, cursor);
      if (end === undefined) return undefined;
      cursor = end;
      continue;
    }
    if (character === "`") {
      const end = skipTemplateLiteral(text, cursor);
      if (end === undefined) return undefined;
      cursor = end;
      continue;
    }
    if (character === "/") return undefined;
    if (character === "(" || character === "[" || character === "{") {
      stack.push(character);
      cursor++;
      continue;
    }
    if (character === ")" || character === "]" || character === "}") {
      if (stack.length === 0) return character === "}" ? cursor : undefined;
      const open = stack.pop();
      if (
        (character === ")" && open !== "(") ||
        (character === "]" && open !== "[") ||
        (character === "}" && open !== "{")
      ) {
        return undefined;
      }
      cursor++;
      continue;
    }
    if (character === "," && stack.length === 0) return cursor;
    cursor++;
  }
  return undefined;
}

/** Read a static path from the supported `tool.write` object shape. */
export function readToolWriteObjectPath(
  view: StaticStringView,
  open: number,
): StaticStringResolution | undefined {
  let cursor = skipStaticWhitespace(view.text, open + 1);
  if (view.text[cursor] !== "{") return undefined;
  cursor = skipStaticWhitespace(view.text, cursor + 1);

  const finishObject = (
    close: number,
    target: StaticStringResolution | undefined,
  ): StaticStringResolution | undefined => {
    if (!target) return undefined;
    // Require the call to end immediately after the object.  This keeps an
    // ambiguous value from closing the object early and hiding later
    // properties (for example a second `path`).
    const next = skipStaticWhitespace(view.text, close + 1);
    return view.text[next] === ")" ? target : undefined;
  };

  let pathTarget: StaticStringResolution | undefined;
  let contentSeen = false;
  while (cursor < view.text.length) {
    cursor = skipStaticWhitespace(view.text, cursor);
    if (view.text[cursor] === "}") return finishObject(cursor, pathTarget);

    const identifier = readStaticIdentifier(view.text, cursor);
    const literal = identifier ? undefined : readStaticString(view.text, cursor);
    const property = identifier?.name ?? literal?.value;
    const propertyEnd = identifier?.end ?? literal?.end;
    if ((property !== "path" && property !== "content") || propertyEnd === undefined) {
      return undefined;
    }
    cursor = skipStaticWhitespace(view.text, propertyEnd);
    if (view.text[cursor] !== ":") return undefined;

    const valueStart = cursor + 1;
    if (property === "path") {
      if (pathTarget) return undefined;
      pathTarget = resolveStaticExpression(view, valueStart, [], 0);
      if (!pathTarget) return undefined;
      cursor = pathTarget.end;
    } else {
      if (contentSeen) return undefined;
      contentSeen = true;
      const contentStart = skipStaticWhitespace(view.text, valueStart);
      const contentEnd = skipInitializerExpression(view.text, contentStart);
      if (contentEnd === undefined) return undefined;
      cursor = contentEnd;
    }

    cursor = skipStaticWhitespace(view.text, cursor);
    if (view.text[cursor] === ",") {
      cursor++;
      continue;
    }
    if (view.text[cursor] === "}") return finishObject(cursor, pathTarget);
    return undefined;
  }
  return undefined;
}
