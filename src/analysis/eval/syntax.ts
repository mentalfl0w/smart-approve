import { isPythonLanguage } from "./magics";
import type { Node } from "@babel/types";
import type { SyntaxNode } from "@lezer/common";
import { parse } from "@babel/parser";
import { parser as python } from "@lezer/python";

interface Range { start: number; end: number }
interface Literal extends Range { binding: string }
interface Evidence {
  literals: Literal[];
  launches: string[][];
  unknownCalls: boolean;
  names: Map<string, number>;
}

function count(e: Evidence, name: string): void {
  e.names.set(name, (e.names.get(name) ?? 0) + 1);
}

/** Record only complete argument vectors. Unknown calls may consume a
 * binding indirectly, so they disable removal of unrelated literals. */
function jsArgv(node: Node): string[] | undefined {
  if (node.type !== "CallExpression" || node.arguments.length !== 1) return;
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || callee.computed ||
      callee.object.type !== "Identifier" || callee.object.name !== "Bun" ||
      callee.property.type !== "Identifier" || !["spawn", "spawnSync"].includes(callee.property.name)) return;
  const arg = node.arguments[0];
  if (arg.type !== "ArrayExpression" || !arg.elements.length) return;
  const words: string[] = [];
  for (const item of arg.elements) {
    if (item?.type !== "StringLiteral") return;
    words.push(item.value);
  }
  return words;
}

function pythonArgv(node: SyntaxNode, text: string): string[] | undefined {
  const callee = node.firstChild;
  const args = callee?.nextSibling;
  if (!callee || args?.name !== "ArgList" ||
      !/^subprocess\s*\.\s*(?:run|Popen|call|check_call|check_output)$/.test(text.slice(callee.from, callee.to))) return;
  const array = args.firstChild?.nextSibling;
  if (array?.name !== "ArrayExpression" || array.nextSibling?.name !== ")") return;
  const words: string[] = [];
  for (let item = array.firstChild; item; item = item.nextSibling) {
    if (["[", "]", ","].includes(item.name)) continue;
    if (item.name !== "String") return;
    const literal = /^(["'])([^"'\\\n]*)\1$/.exec(text.slice(item.from, item.to));
    if (!literal) return;
    words.push(literal[2]);
  }
  return words.length ? words : undefined;
}

function recordCall(e: Evidence, argv?: string[]): void {
  if (argv) e.launches.push(argv);
  else e.unknownCalls = true;
}

/** TypeScript parsing follows OMP's JS cell grammar. No evaluation or import resolution. */
function javascriptEvidence(text: string, e: Evidence): boolean {
  const file = parse(text, {
    sourceType: "module", plugins: ["typescript"], allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true, allowImportExportEverywhere: true,
    allowNewTargetOutsideFunction: true, allowSuperOutsideMethod: true, allowUndeclaredExports: true,
  });
  for (const stmt of file.program.body) {
    if (stmt.type !== "VariableDeclaration") continue;
    for (const declaration of stmt.declarations) {
      const { init, id } = declaration;
      if (id.type === "Identifier" && init?.type === "StringLiteral") {
        e.literals.push({ binding: id.name, start: init.start!, end: init.end! });
      }
    }
  }
  // Walk iteratively so source nesting cannot overflow an extension's call stack.
  const stack: unknown[] = [file.program];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const element of node) stack.push(element);
      continue;
    }
    if (!("type" in node)) continue;
    const ast = node as Node;
    if (ast.type === "Identifier") count(e, ast.name);
    if (ast.type === "CallExpression" || ast.type === "OptionalCallExpression" ||
        ast.type === "NewExpression" || ast.type === "TaggedTemplateExpression") {
      recordCall(e, jsArgv(ast));
    }
    for (const value of Object.values(node)) if (typeof value === "object") stack.push(value);
  }
  return true;
}

function pythonEvidence(text: string, e: Evidence): boolean {
  let complete = true;
  python.parse(text).iterate({
    enter(ref) {
      if (ref.type.isError) complete = false;
      if (ref.name === "VariableName") count(e, text.slice(ref.from, ref.to));
      if (ref.name === "CallExpression") recordCall(e, pythonArgv(ref.node, text));
      if (ref.name !== "AssignStatement" || ref.node.parent?.name !== "Script") return;
      const id = ref.node.firstChild;
      const op = id?.nextSibling;
      const value = op?.nextSibling;
      if (id?.name === "VariableName" && op?.name === "AssignOp" &&
          value?.name === "String" && !value.nextSibling && /^["']/.test(text[value.from])) {
        e.literals.push({ binding: text.slice(id.from, id.to), start: value.from, end: value.to });
      }
    },
  });
  return complete;
}

/** Scope launch evidence to the current cell. Only hide standalone data literals
 * with no other reference to the binding. Never discard an argument or an
 * interpolation. Ambiguous syntax keeps the original conservative scan. */
export function processEvidence(text: string, language?: string) {
  const fallback = { text, launches: [] as string[][] };
  if ((!isPythonLanguage(language) && language !== "js") || !text || text.length > 128_000) return fallback;
  const e: Evidence = { literals: [], launches: [], unknownCalls: false, names: new Map() };
  try {
    const complete = language === "js" ? javascriptEvidence(text, e) : pythonEvidence(text, e);
    if (!complete) return fallback;
    if (e.unknownCalls || !e.literals.length) return { text, launches: e.launches };
    const out: string[] = [];
    let cursor = 0;
    for (const { start, end, binding } of e.literals) {
      if (e.names.get(binding) !== 1) continue;
      out.push(text.slice(cursor, start), text.slice(start, end).replace(/[^\r\n]/g, " "));
      cursor = end;
    }
    out.push(text.slice(cursor));
    return { text: out.join(""), launches: e.launches };
  } catch {
    return fallback;
  }
}
