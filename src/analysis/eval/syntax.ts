import { readStringContents } from "@babel/helper-string-parser";
import type { SyntaxNode } from "@lezer/common";
import { parser as javascript } from "@lezer/javascript";
import { parser as python } from "@lezer/python";
import { isPythonLanguage } from "./magics";
import { readStaticString } from "./static-values";

const typescript = javascript.configure({ dialect: "ts" });
const JS_SPAWN = /^Bun\s*\.\s*spawn(?:Sync)?$/;
const PY_SPAWN = /^subprocess\s*\.\s*(?:run|Popen|call|check_call|check_output)$/;

type Range = Pick<SyntaxNode, "from" | "to">;
interface Literal extends Range { binding: string }
interface Launch extends Range { argv: string[] }

function invalidEscape(): never {
  throw new SyntaxError("Invalid string literal in process arguments");
}

// Decode JS escapes without evaluating the cell. Python accepts plain literals only.
function argument(node: SyntaxNode, source: string, js: boolean): string | undefined {
  if (node.name !== "String") return;
  const raw = source.slice(node.from, node.to);
  const simple = readStaticString(raw, 0);
  if (simple?.end === raw.length) return simple.value;
  if (!js || !/^['"]/.test(raw)) return;
  const result = readStringContents(raw[0] === "'" ? "single" : "double", raw, 1, 0, 1, {
    unterminated: invalidEscape, strictNumericEscape: invalidEscape,
    invalidEscapeSequence: invalidEscape, numericSeparatorInEscapeSequence: invalidEscape,
    unexpectedNumericSeparator: invalidEscape, invalidDigit: invalidEscape, invalidCodePoint: invalidEscape,
  });
  if (!result.firstInvalidLoc && result.pos === raw.length - 1) return result.str;
}

/** Both grammars represent single-argument calls and literal arrays alike. */
function literalVector(array: SyntaxNode, text: string, js: boolean): string[] | undefined {
  if (array.name !== "ArrayExpression") return;
  const words: string[] = [];
  let expectWord = true;
  for (let item = array.firstChild?.nextSibling; item && item.name !== "]"; item = item.nextSibling) {
    if (expectWord) {
      const word = argument(item, text, js);
      if (word === undefined) return;
      words.push(word);
    } else if (item.name !== ",") return;
    expectWord = !expectWord;
  }
  return words.length ? words : undefined;
}

/** Only top-level, single literal initializers are candidates for masking. */
function assignment(node: SyntaxNode, text: string, js: boolean): Literal | undefined {
  if (node.parent?.name !== "Script") return;
  const id = js ? node.firstChild?.nextSibling : node.firstChild;
  if (id?.name !== (js ? "VariableDefinition" : "VariableName")) return;
  let op = id.nextSibling;
  if (js && op?.name === "TypeAnnotation") op = op.nextSibling;
  if (!op || text.slice(op.from, op.to) !== "=") return;
  const value = op.nextSibling;
  if (value?.name !== "String" || (value.nextSibling && value.nextSibling.name !== ";")) return;
  if (!/^["']/.test(text[value.from])) return;
  return { binding: text.slice(id.from, id.to), from: value.from, to: value.to };
}

function mask(text: string, ranges: Range[]): string {
  if (!ranges.length) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const { from, to } of ranges.sort((a, b) => a.from - b.from)) {
    parts.push(text.slice(cursor, from), text.slice(from, to).replace(/[^\r\n]/g, " "));
    cursor = to;
  }
  return parts.join("") + text.slice(cursor);
}

/** Offset-preserving evidence for this cell only. Never resolve imports or execute code.
 * Unknown calls can consume a binding indirectly, so retain its initializer. */
export function processEvidence(source: string, language?: string) {
  const fallback = { text: source, legacy: source, launches: [] as string[][] };
  const js = language === "js";
  if ((!js && !isPythonLanguage(language)) || !source || source.length > 128_000) return fallback;

  const names = new Map<string, number>();
  const literals: Literal[] = [];
  const data: Range[] = [];
  const launches: Launch[] = [];
  let unknownCalls = false;
  let complete = true;

  try {
    (js ? typescript : python).parse(source).iterate({
      enter(ref) {
        if (ref.type.isError) complete = false;
        if (["VariableName", "VariableDefinition", "PropertyDefinition", "PropertyName"].includes(ref.name)) {
          const name = source.slice(ref.from, ref.to);
          if (name.includes("\\")) unknownCalls = true;
          names.set(name, (names.get(name) ?? 0) + 1);
        }
        if (ref.name === (js ? "VariableDeclaration" : "AssignStatement")) {
          const literal = assignment(ref.node, source, js);
          if (literal) literals.push(literal);
        }
        if (ref.name === "NewExpression" || ref.name === "TaggedTemplateExpression") unknownCalls = true;
        if (ref.name !== "CallExpression") return;
        const callee = ref.node.firstChild;
        const args = callee?.nextSibling;
        const arg = args?.firstChild?.nextSibling;
        if (callee && args?.name === "ArgList" && arg?.nextSibling?.name === ")") {
          const name = source.slice(callee.from, callee.to);
          if ((js ? JS_SPAWN : PY_SPAWN).test(name)) {
            const argv = literalVector(arg, source, js);
            if (argv) {
              launches.push({ from: ref.from, to: ref.to, argv });
              return;
            }
          }
          if (name === (js ? "console.log" : "print") && argument(arg, source, js) !== undefined) {
            data.push({ from: arg.from, to: arg.to });
            return;
          }
        }
        unknownCalls = true;
      },
    });
    if (!complete) return fallback;
    if (!unknownCalls) data.push(...literals.filter(item => names.get(item.binding) === 1));
    // Output-only arguments contain data. The launch itself still gets reviewed.
    const output = launches.filter(({ argv }) => argv[0] === "echo" || argv[0] === "printf");
    const text = mask(source, [...data, ...output]);
    return {
      text,
      legacy: launches.length ? mask(source, [...data, ...launches]) : text,
      launches: launches.map(item => item.argv),
    };
  } catch {
    return fallback;
  }
}
