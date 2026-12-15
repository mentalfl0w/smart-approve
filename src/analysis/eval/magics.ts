/** OMP magic syntax belongs to Python cells only. */
export function isPythonLanguage(language?: string): boolean {
  return typeof language === "string" && /^py(?:thon)?\d*(?:\.\d+)*$/i.test(language.trim());
}

interface PythonMagicScan {
  codeText: string;
  maskedCode: string;
  commands: string[];
  spawnIntent: boolean;
  writePaths: string[];
  writeDynamic: boolean;
  cwdOperations: Array<{ offset: number; target: string }>;
  externalSource: boolean;
}

function stripPythonMagicTarget(value: string): string {
  let target = value.trim();
  target = target.replace(/^(?:-a|--append)\s+/, "");
  if (target.length >= 2) {
    const quote = target[0];
    if ((quote === "\"" || quote === "'") && target[target.length - 1] === quote) {
      target = target.slice(1, -1);
    }
  }
  return target;
}

/** OMP's Python runner folds backslash continuations before executing magics. */
function foldShellContinuations(value: string): string {
  return value.replace(/\\\r?\n/g, " ");
}

/**
 * Scan OMP Python-cell magics.  Detection uses the comment/string-scrubbed
 * view so text inside literals is not mistaken for a magic; arguments and
 * shell bodies come from the raw source.  `%%writefile` bodies are content,
 * not code, so they are excluded from shell checks.
 */
export function scanPythonMagics(
  source: string,
  executable: string,
  withStrings: string,
): PythonMagicScan {
  const scan: PythonMagicScan = {
    codeText: "",
    maskedCode: "",
    commands: [],
    spawnIntent: false,
    writePaths: [],
    writeDynamic: false,
    cwdOperations: [],
    externalSource: false,
  };
  const sourceLines = source.split("\n");
  const executableLines = executable.split("\n");
  const readableLines = withStrings.split("\n");
  const maskedLines = [...executableLines];
  const codeLines: string[] = [];
  const lineOffsets: number[] = [];
  let runningOffset = 0;
  for (const line of sourceLines) {
    lineOffsets.push(runningOffset);
    runningOffset += line.length + 1;
  }
  const maskLine = (index: number): void => {
    maskedLines[index] = " ".repeat(executableLines[index]?.length ?? 0);
  };

  for (let index = 0; index < executableLines.length; index++) {
    const line = executableLines[index];
    const original = sourceLines[index] ?? "";
    const readable = readableLines[index] ?? "";

    if (/^\s*%%bash\b/.test(line)) {
      scan.spawnIntent = true;
      const script = foldShellContinuations(
        sourceLines.slice(index + 1).join("\n"),
      ).trim();
      if (script) scan.commands.push(script);
      for (let cursor = index; cursor < executableLines.length; cursor++) maskLine(cursor);
      break;
    }

    const writefile = /^\s*%%writefile\b/.exec(line);
    if (writefile) {
      const target = stripPythonMagicTarget(readable.slice(writefile[0].length));
      if (target) scan.writePaths.push(target);
      else scan.writeDynamic = true;
      for (let cursor = index; cursor < executableLines.length; cursor++) maskLine(cursor);
      break;
    }

    if (/^\s*%(?:run|load)\b/.test(line)) {
      scan.externalSource = true;
      maskLine(index);
      continue;
    }

    const cd = /^\s*%cd\b/.exec(line);
    if (cd) {
      const target = stripPythonMagicTarget(readable.slice(cd[0].length));
      scan.cwdOperations.push({ offset: lineOffsets[index] ?? 0, target: target || "~" });
      maskLine(index);
      continue;
    }

    if (/^\s*%(?:pip|bun)\b/.test(line)) {
      maskLine(index);
      continue;
    }

    const assignment = /^\s*[A-Za-z_]\w*\s*=\s*!(?!=)/.exec(line);
    const escape = assignment ?? /^\s*!(?!=)/.exec(line);
    if (escape) {
      const bang = escape[0].lastIndexOf("!");
      let commandLine = index;
      let command = original.slice(escape.index + bang + 1).trim();
      while (
        command.replace(/\r$/, "").endsWith("\\") &&
        commandLine + 1 < sourceLines.length
      ) {
        command = command.replace(/\r$/, "");
        commandLine++;
        maskLine(commandLine);
        const nextLine = sourceLines[commandLine] ?? "";
        command = `${command.slice(0, -1)} ${nextLine.replace(/\r$/, "")}`;
      }
      command = foldShellContinuations(command).trim();
      if (command) {
        scan.spawnIntent = true;
        scan.commands.push(command);
      }
      maskLine(index);
      index = commandLine;
      continue;
    }

    codeLines.push(readableLines[index] ?? "");
  }

  scan.codeText = codeLines.join("\n");
  scan.maskedCode = maskedLines.join("\n");
  return scan;
}
