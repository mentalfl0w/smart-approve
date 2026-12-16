import { parse, type Command } from "unbash";

/** Only trust a complete single command. Keep pipelines, control flow,
 * substitutions and malformed fragments on the conservative scanner. */
export function simpleCommand(text: string): Command | undefined {
  if (text.length > 128_000) return;
  try {
    const script = parse(text);
    if (script.errors?.length || script.commands.length !== 1) return;
    const statement = script.commands[0];
    if (statement.background || statement.command.type !== "Command") return;
    return statement.command;
  } catch {
    return;
  }
}

/** Quoted here-documents are data only for a standalone reader. A shell
 * interpreter, a pipeline or an expandable delimiter still needs review. */
export function executableSource(source: string): string {
  if (!source.includes("<<")) return source;
  const node = simpleCommand(source);
  if (node?.name?.text !== "cat" || node.prefix.length || node.suffix.length !== 1) return source;
  const input = node.suffix[0];
  if (input.type !== "HereDoc" || !input.delimiter?.quoted || !input.closing) return source;
  return source.slice(0, input.body.pos) + source.slice(input.closing.end);
}

/** Return word boundaries from the syntax tree without expanding variables.
 * Preserve quoting so downstream wrapper rules can inspect the source tokens. */
export function shellWords(text: string, omitRedirects = false): string[] | undefined {
  const node = simpleCommand(text);
  if (!node?.name || (!omitRedirects && (node.prefix.length || node.redirects.length))) return;
  const words = [node.name.text];
  for (const arg of node.suffix) {
    if (omitRedirects && arg.type === "Redirect") continue;
    if (arg.type !== "Word") return;
    words.push(arg.text);
  }
  return words;
}
