interface QuotedArgument {
  value: string;
  end: number;
}

export function readQuotedArgument(source: string, start: number): QuotedArgument | undefined {
  let index = start;
  while (/\s/.test(source[index] ?? "")) index++;
  const quote = source[index];
  if (quote !== "'" && quote !== "\"") return undefined;
  const valueStart = ++index;
  while (index < source.length && source[index] !== quote) {
    if (source[index] === "\\") return undefined;
    index++;
  }
  if (index >= source.length) return undefined;
  return { value: source.slice(valueStart, index), end: index + 1 };
}

export function findArgumentComma(source: string, start: number): number {
  let quote: string | undefined;
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const ch = source[index];
    if (ch === "\\") {
      index++;
      continue;
    }
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return -1;
      depth--;
    } else if (ch === "," && depth === 0) {
      return index;
    }
  }
  return -1;
}
const STATIC_IDENTIFIER = /[A-Za-z_$][\w$]*/y;
const MAX_STATIC_EXPRESSION_DEPTH = 32;

export interface StaticStringView {
  /** Comments removed, string literals preserved: expression parsing input. */
  text: string;
  /** Comments and string literals removed: declaration syntax discovery. */
  code: string;
}

export interface StaticStringResolution {
  value: string;
  identifiers: Set<string>;
  end: number;
}

export function skipStaticWhitespace(text: string, index: number): number {
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}

/** Read a single- or double-quoted literal without escapes (generated shape). */
export function readStaticString(
  text: string,
  start: number,
): { value: string; end: number } | undefined {
  const quote = text[start];
  if (quote !== "'" && quote !== "\"") return undefined;
  let index = start + 1;
  let value = "";
  while (index < text.length) {
    const character = text[index];
    if (character === "\\" || character === "\n" || character === "\r") return undefined;
    if (character === quote) return { value, end: index + 1 };
    value += character;
    index++;
  }
  return undefined;
}

export function readStaticIdentifier(
  text: string,
  start: number,
): { name: string; end: number } | undefined {
  STATIC_IDENTIFIER.lastIndex = start;
  const match = STATIC_IDENTIFIER.exec(text);
  if (!match) return undefined;
  return { name: match[0], end: start + match[0].length };
}

export function escapeStaticRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Return the initializer start only for a unique, never-reassigned `const`.
 * A second declaration, a `let`/`var` binding, or any assignment makes the
 * value non-static for this recognition.
 */
export function hasShadowingBinding(name: string, code: string): boolean {
  const escaped = escapeStaticRegExp(name);
  const bindings = [
    new RegExp(`\\b(?:let|var)\\s+${escaped}\\b`),
    new RegExp(`\\b(?:function|class)\\s+${escaped}\\b`),
    new RegExp(`\\bfunction(?:\\s+[A-Za-z_$][\\w$]*)?\\s*\\([^)]*\\b${escaped}\\b[^)]*\\)`),
    new RegExp(`\\b(?:async\\s+)?function\\s*\\*\\s*(?:[A-Za-z_$][\\w$]*)?\\s*\\([^)]*\\b${escaped}\\b[^)]*\\)`),
    new RegExp(`\\([^)]*\\b${escaped}\\b[^)]*\\)\\s*=>`),
    new RegExp(`\\b${escaped}\\s*=>`),
    new RegExp(`\\bcatch\\s*\\([^)]*\\b${escaped}\\b[^)]*\\)`),
    new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)\\s+${escaped}\\b`),
    new RegExp(`\\b(?:const|let|var)\\s*[\\[{][^;]*\\b${escaped}\\b`),
    new RegExp(`\\bimport\\s*\\{[^}]*\\b${escaped}\\b`),
    new RegExp(`\\bimport\\s+${escaped}\\b`),
  ];
  if (bindings.some((pattern) => pattern.test(code))) return true;

  const methodParameters =
    /(?:^|[;{},\n])\s*(?:(?:static|public|private|protected|override)\s+)*(?:async\s+)?(?:(?:get|set)\s+)?\*?\s*([A-Za-z_$][\w$]*|\[[^\]\n]+\])\s*\(([^)]*)\)\s*(?::[^{}]+)?\{/gm;
  const controlWords = new Set(["if", "for", "while", "switch", "catch", "with"]);
  let method: RegExpExecArray | null;
  while ((method = methodParameters.exec(code)) !== null) {
    if (
      !controlWords.has(method[1] ?? "") &&
      new RegExp(`\\b${escaped}\\b`).test(method[2] ?? "")
    ) {
      return true;
    }
  }
  return false;
}

function findStaticConst(name: string, view: StaticStringView): { start: number } | undefined {
  const escaped = escapeStaticRegExp(name);
  const declarations = [...view.code.matchAll(new RegExp(`\\bconst\\s+${escaped}\\s*=`, "g"))];
  if (declarations.length !== 1 || hasShadowingBinding(name, view.code)) return undefined;
  const declaration = declarations[0];
  // Compiled Task Group constants live in the prelude. Refuse nested/local
  // declarations so the call cannot resolve to a different runtime binding.
  if (/[{}]/.test(view.code.slice(0, declaration.index))) return undefined;
  const assignments = [...view.code.matchAll(new RegExp(`\\b${escaped}\\s*=(?!=)`, "g"))];
  if (assignments.length !== 1) return undefined;
  return { start: declaration.index + declaration[0].length };
}

export function resolveStaticExpression(
  view: StaticStringView,
  index: number,
  stack: string[],
  depth: number,
): StaticStringResolution | undefined {
  if (depth > MAX_STATIC_EXPRESSION_DEPTH) return undefined;
  let cursor = skipStaticWhitespace(view.text, index);
  let value = "";
  const identifiers = new Set<string>();
  let expectAtom = true;

  while (true) {
    cursor = skipStaticWhitespace(view.text, cursor);
    if (expectAtom) {
      const atom = readStaticAtom(view, cursor, stack, depth);
      if (!atom) return undefined;
      value += atom.value;
      for (const identifier of atom.identifiers) identifiers.add(identifier);
      cursor = atom.end;
      expectAtom = false;
      continue;
    }
    if (view.text[cursor] === "+") {
      cursor++;
      expectAtom = true;
      continue;
    }
    break;
  }

  if (expectAtom) return undefined;
  return { value, identifiers, end: cursor };
}

function readStaticAtom(
  view: StaticStringView,
  index: number,
  stack: string[],
  depth: number,
): StaticStringResolution | undefined {
  const literal = readStaticString(view.text, index);
  if (literal) {
    return { value: literal.value, identifiers: new Set(), end: literal.end };
  }

  if (view.text[index] === "(") {
    const inner = resolveStaticExpression(view, index + 1, stack, depth + 1);
    if (!inner) return undefined;
    const end = skipStaticWhitespace(view.text, inner.end);
    if (view.text[end] !== ")") return undefined;
    return { value: inner.value, identifiers: inner.identifiers, end: end + 1 };
  }

  const identifier = readStaticIdentifier(view.text, index);
  if (!identifier) return undefined;
  const resolved = resolveStaticConst(identifier.name, view, stack, depth + 1);
  if (!resolved) return undefined;
  const identifiers = new Set(resolved.identifiers);
  identifiers.add(identifier.name);
  return { value: resolved.value, identifiers, end: identifier.end };
}

export function resolveStaticConst(
  name: string,
  view: StaticStringView,
  stack: string[],
  depth: number,
): StaticStringResolution | undefined {
  if (stack.includes(name) || depth > MAX_STATIC_EXPRESSION_DEPTH) return undefined;
  const declaration = findStaticConst(name, view);
  if (!declaration) return undefined;
  const expression = resolveStaticExpression(view, declaration.start, [...stack, name], depth + 1);
  if (!expression) return undefined;
  const end = skipStaticWhitespace(view.text, expression.end);
  if (view.text[end] !== ";") return undefined;
  return { value: expression.value, identifiers: expression.identifiers, end: end + 1 };
}

/** Dynamic, shadowed, or runtime-generated `tool` bindings are untrusted. */
