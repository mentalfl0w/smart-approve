// ── Comment / string scrubbing ───────────────────────────────────────

interface ScrubRegion {
  text: string;
  end: number;
}

/**
 * True for a Python f-string prefix ending immediately before `quoteIndex`.
 * f-string replacement fields are executable, unlike plain string values.
 */
function hasFStringPrefix(code: string, quoteIndex: number): boolean {
  let start = quoteIndex;
  while (start > 0 && /[A-Za-z]/.test(code[start - 1])) start--;
  if (start === quoteIndex) return false;
  if (start > 0 && /[\w$]/.test(code[start - 1])) return false;
  return /^[rRbBuU]*[fF][rRbBuU]*$/.test(code.slice(start, quoteIndex));
}

/**
 * Scrub one region of `code`, preserving its width and newlines.  Comments
 * and (unless `keepStrings`) string literals become spaces.
 *
 * Template-literal interpolations (`${...}`) and Python f-string replacement
 * fields (`{...}`) are kept executable: they run in the cell, so blanking
 * them would hide write/spawn/chdir calls from the analyzers.  When
 * `stopAtBrace` is set, the scan stops after the `}` that closes such an
 * interpolation and returns it.
 *
 * An unescaped `/` inside an interpolation may start a regex literal whose
 * braces and quotes are not tracked here.  In that case the remaining source
 * is copied verbatim so executable code can never be blanked as template
 * text; the extra text is a conservative over-approximation.
 */
function scrubRegion(
  code: string,
  start: number,
  keepStrings: boolean,
  stopAtBrace: boolean,
): ScrubRegion {
  const out: string[] = [];
  const n = code.length;
  let braceDepth = 0;
  let i = start;

  while (i < n) {
    const c = code[i];
    const next = code[i + 1];

    if (c === "/" && next === "/") {
      while (i < n && code[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (c === "/" && next === "*") {
      out.push("  ");
      i += 2;
      while (i < n) {
        if (code[i] === "*" && code[i + 1] === "/") {
          out.push("  ");
          i += 2;
          break;
        }
        out.push(code[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    if (!keepStrings && stopAtBrace && c === "/") {
      out.push(code.slice(i));
      return { text: out.join(""), end: n };
    }
    if (c === "#" && !/[\w]/.test(code[i - 1] ?? "") && code[i - 1] !== ".") {
      while (i < n && code[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      const fString = !keepStrings && hasFStringPrefix(code, i);
      out.push(keepStrings ? c : " ");
      i++;
      while (i < n) {
        if (code[i] === "\\") {
          if (keepStrings) {
            out.push(code[i], code[i + 1] ?? " ");
          } else {
            out.push("  ");
          }
          i += 2;
          continue;
        }
        if (code[i] === c) {
          out.push(keepStrings ? c : " ");
          i++;
          break;
        }
        if (fString && code[i] === "{") {
          out.push("{");
          i++;
          const inner = scrubRegion(code, i, false, true);
          out.push(inner.text);
          i = inner.end;
          continue;
        }
        if (keepStrings) {
          out.push(code[i]);
        } else {
          out.push(code[i] === "\n" ? "\n" : " ");
        }
        i++;
      }
      continue;
    }
    if (c === "`") {
      if (keepStrings) {
        out.push(c);
        i++;
        while (i < n) {
          if (code[i] === "\\") {
            out.push(code[i], code[i + 1] ?? " ");
            i += 2;
            continue;
          }
          if (code[i] === "`") {
            out.push("`");
            i++;
            break;
          }
          out.push(code[i]);
          i++;
        }
      } else {
        out.push(" ");
        i++;
        while (i < n) {
          if (code[i] === "\\") {
            out.push("  ");
            i += 2;
            continue;
          }
          if (code[i] === "`") {
            out.push(" ");
            i++;
            break;
          }
          if (code[i] === "$" && code[i + 1] === "{") {
            out.push("$", "{");
            i += 2;
            const inner = scrubRegion(code, i, false, true);
            out.push(inner.text);
            i = inner.end;
            continue;
          }
          out.push(code[i] === "\n" ? "\n" : " ");
          i++;
        }
      }
      continue;
    }
    if (!keepStrings && stopAtBrace) {
      if (c === "{") {
        braceDepth++;
        out.push(c);
        i++;
        continue;
      }
      if (c === "}") {
        if (braceDepth === 0) {
          out.push("}");
          i++;
          return { text: out.join(""), end: i };
        }
        braceDepth--;
        out.push(c);
        i++;
        continue;
      }
    }
    out.push(c);
    i++;
  }
  return { text: out.join(""), end: i };
}

/**
 * Return `code` with comments (and, unless `keepStrings`, string literals)
 * replaced by spaces.  Newlines are preserved so patterns can never span
 * unrelated lines, and replaced characters keep their width so token
 * boundaries stay intact.  Template/f-string interpolation code stays
 * visible because it is executed by the cell.
 *
 * `#` is only treated as a comment start when it is not preceded by a word
 * character or `.`, which keeps JS private-field syntax (`this.#x`) intact.
 */
export function scrub(code: string, keepStrings: boolean): string {
  return scrubRegion(code, 0, keepStrings, false).text;
}
