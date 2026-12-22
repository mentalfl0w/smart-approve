import { prepareCell, type PreparedCell } from "./source";
import { readQuotedArgument, findArgumentComma, skipStaticWhitespace } from "./static-values";
import {
  hasUntrustedToolBinding,
  findTaskGroupProcCancelCalls,
  isToolWriteCallAt,
  readToolWriteObjectPath,
} from "./tool-writes";

export interface EvalWriteTargets {
  paths: string[];
  dynamic: boolean;
  cwdPaths: string[];
  cwdDynamic: boolean;
  /** `xd://` host-tool invocations; these are not filesystem paths. */
  hostToolTargets?: string[];
}
const EVAL_WRITE_CALLS: Array<{ pattern: RegExp; mode: "write" | "open" }> = [
  { pattern: /\b(?:globalThis\.)?write\s*\(/g, mode: "write" },
  { pattern: /\b(?:[A-Za-z_$][\w$]*\.)*writeFile(?:Sync)?\s*\(/g, mode: "write" },
  { pattern: /\bopen\s*\(/g, mode: "open" },
];

const EVAL_CHDIR_CALL = /\b(?:(?:process|os|Dir)\.)?chdir\s*\(/g;
/** Virtual destinations that are neither files nor host-tool calls. */
const NON_FILE_TOOL_WRITE_SCHEMES: Record<string, true> = {
  agent: true,
  out: true,
};
/** `xd://` writes invoke host tools; they are not messages or file targets. */
const HOST_TOOL_WRITE_SCHEMES: Record<string, true> = {
  xd: true,
};
/** Static file-write and host-tool targets from Eval helpers, Python magics, and common file APIs. */
export function extractEvalWriteTargets(code: string, language?: string): EvalWriteTargets {
  return writeTargetsFor(prepareCell(code, language));
}

export function writeTargetsFor(cell: PreparedCell): EvalWriteTargets {
  const { source, executable, pythonScan, view } = cell;
  const paths = new Set<string>();
  const hostToolTargets = new Set<string>();
  const cwdOperations: Array<{ offset: number; target: string }> = [];
  let cwdDynamic = false;
  let dynamic = false;
  const scanText = pythonScan ? pythonScan.maskedCode : executable;
  let toolBindingUntrusted: boolean | undefined;
  let staticProcCancelCalls: Set<number> | undefined;

  for (const call of EVAL_WRITE_CALLS) {
    call.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = call.pattern.exec(scanText)) !== null) {
      const open = match.index + match[0].lastIndexOf("(");
      if (
        call.mode === "write" &&
        isToolWriteCallAt(scanText, match.index) &&
        view.text[skipStaticWhitespace(view.text, open + 1)] === "{" &&
        !(toolBindingUntrusted ??= hasUntrustedToolBinding(executable))
      ) {
        // Only a tool.write object can be a Task Group cancellation.
        if (!pythonScan) {
          staticProcCancelCalls ??= findTaskGroupProcCancelCalls(view);
          if (staticProcCancelCalls.has(open)) continue;
        }
        const target = readToolWriteObjectPath(view, open);
        if (!target || !target.value) {
          dynamic = true;
          continue;
        }
        const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(target.value)?.[1]?.toLowerCase();
        if (scheme) {
          if (HOST_TOOL_WRITE_SCHEMES[scheme] === true) hostToolTargets.add(target.value);
          else if (NON_FILE_TOOL_WRITE_SCHEMES[scheme] !== true) dynamic = true;
          continue;
        }
        paths.add(target.value);
        continue;
      }

      const first = readQuotedArgument(source, open + 1);
      if (call.mode === "open") {
        const comma = findArgumentComma(source, open + 1);
        if (comma < 0) continue;
        const mode = readQuotedArgument(source, comma + 1);
        if (mode && !/[wax+]/.test(mode.value)) continue;
        if (!mode) {
          dynamic = true;
          continue;
        }
      }
      if (first) paths.add(first.value);
      else dynamic = true;
    }
  }

  EVAL_CHDIR_CALL.lastIndex = 0;
  let chdir: RegExpExecArray | null;
  while ((chdir = EVAL_CHDIR_CALL.exec(scanText)) !== null) {
    const open = chdir.index + chdir[0].lastIndexOf("(");
    const target = readQuotedArgument(source, open + 1);
    if (target) cwdOperations.push({ offset: chdir.index, target: target.value });
    else cwdDynamic = true;
  }

  if (pythonScan) {
    for (const target of pythonScan.writePaths) paths.add(target);
    if (pythonScan.writeDynamic) dynamic = true;
    cwdOperations.push(...pythonScan.cwdOperations);
  }

  cwdOperations.sort((a, b) => a.offset - b.offset);
  return {
    paths: [...paths],
    dynamic,
    cwdPaths: cwdOperations.map((operation) => operation.target),
    cwdDynamic,
    ...(hostToolTargets.size > 0 ? { hostToolTargets: [...hostToolTargets] } : {}),
  };
}
