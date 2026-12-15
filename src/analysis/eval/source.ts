import { isPythonLanguage, scanPythonMagics } from "./magics";
import { scrub } from "./mask";

/** Preserve source offsets for file, bridge and process checks within one cell. */
export function prepareCell(source: string, language?: string) {
  const executable = scrub(source, false);
  const withStrings = scrub(source, true);
  const pythonScan = isPythonLanguage(language)
    ? scanPythonMagics(source, executable, withStrings)
    : undefined;
  const view = { text: withStrings, code: executable };
  const hostView = pythonScan ? { text: withStrings, code: pythonScan.maskedCode } : view;
  return { source, language, executable, withStrings, pythonScan, view, hostView };
}

export type PreparedCell = ReturnType<typeof prepareCell>;
