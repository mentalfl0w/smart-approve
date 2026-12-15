import { readQuotedArgument, StaticStringView, skipStaticWhitespace } from "./static-values";

// ── Spawn-intent patterns ────────────────────────────────────────────

/** Import of the Node child_process module (require, static ESM, or dynamic ESM). */
export const CHILD_PROCESS_IMPORT =
  /(?:require\(\s*["'](?:node:)?child_process["']\s*\)|(?:from\s+|import\s*\()\s*["'](?:node:)?child_process["'])/;

/** Python multiprocessing import, used to recognize bare `Process(...)`. */
export const MULTIPROCESSING_IMPORT =
  /(?:from\s+multiprocessing\s+import\s+[^;\n]*\bProcess\b|import\s+multiprocessing\b)/;

/** Bun.$ template-tag / call shell execution (needs string content). */
export const BUN_DOLLAR = /Bun\.\$\s*(?:`|\()/;

/** OMP magic cells that hand the cell to a package manager. */
export const PACKAGE_MANAGER_MAGIC = /(?:^|\n)\s*%(?:pip\s+install|bun\s+add)\b/;

/** Full package-manager directive lines, stripped before shell-command
 *  checks so a package specifier like `curl` is not read as an executable. */
export const MAGIC_DIRECTIVE = /^[ \t]*%(?:pip|bun)\b[^\n]*$/gm;

/**
 * Unambiguous spawn APIs, common Python process APIs, and OMP package-manager
 * magic cells, matched on comment+string-scrubbed code.  execSync / execFile /
 * spawnSync exist only in node:child_process, so no import context is required
 * for them.
 */
export const SPAWN_PATTERNS: RegExp[] = [
  PACKAGE_MANAGER_MAGIC,
  /Bun\.spawn(?:Sync)?\b/,
  /Bun\.shell\b/,
  /(?:^|[^\w$])execSync\s*\(/,
  /(?:^|[^\w$])execFile(?:Sync)?\s*\(/,
  /(?:^|[^\w$])spawnSync\s*\(/,
  /subprocess\.(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput)\b/,
  /asyncio\.create_subprocess_(?:exec|shell)\s*\(/,
  /os\.(?:system|popen)\s*\(/,
  /os\.(?:exec|spawn)[a-z]*\s*\(/,
  /os\.(?:fork|forkpty)\s*\(/,
  /(?:^|[^\w$])os\.posix_spawnp?\s*\(/,
  /(?:^|[^\w$])multiprocessing\.Process\s*\(/,
  /(?:^|[^\w$])Popen\s*\(/,
  /shell\s*=\s*True\b/,
  /(?:^|[^\w.])import\s+subprocess\b/,
  /from\s+subprocess\s+import\b/,
  /(?:__import__|importlib\.import_module)\s*\(\s*["']subprocess["']/,
];

/** exec / spawn / fork — only dangerous within a child_process context. */
export const BARE_EXEC_FAMILY = /(?:^|[^\w$])(?:exec|spawn|fork)\s*\(/;

// ── Dangerous-payload patterns ───────────────────────────────────────
//
// These match on comment-scrubbed code with strings kept: the payloads
// live inside the command strings/templates that spawn APIs receive.

/** rm -rf on /, ~ or $HOME (recursive delete of root/home). */
const RM_RF_ROOT =
  /(?:^|[^\w$])rm\s+-(?:rf|fr)\s+(?:\/(?=$|[\s;&|`"')])|~(?:\/|$|[\s;&|`"')])|\$HOME\b|\$\{HOME\})/;

/** Classic fork bomb `:(){ :|:& };:` (also tolerant of spaces). */
const FORK_BOMB = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;

/** Infinite `while true; do ... &` background loop. */
const WHILE_TRUE_FORK = /while\s+true\s*;\s*do[\s\S]{0,100}?&(?:\s|$)/;

/** curl/wget fetched script piped straight into sh/bash. */
const CURL_PIPE_SHELL =
  /(?:^|[^\w$])(?:curl|wget)\b[^|\n]{0,200}?\|\s*(?:sudo\s+)?(?:sh|bash)\b/;

/** dd writing to a raw /dev device (excluding harmless /dev/null). */
const DD_BLOCK_DEVICE =
  /(?:^|[^\w$])dd\b[^;\n]{0,100}?of=\/dev(?!\/?null)(?![A-Za-z0-9_])/;

/** mkfs / mkfs.* filesystem formatting. */
const MKFS = /(?:^|[^\w$])mkfs(?:\.[a-z0-9]+)?\b/;

/** Shell redirection into a system-sensitive /etc file. */
const SENSITIVE_FILE_WRITE = /(?:>>|>)\s*\/etc\/(?:passwd|shadow|sudoers|hosts)\b/;

/** Shell redirection into a raw block device (matches the Bash device list). */
const BLOCK_DEVICE_WRITE =
  /(?:>>|>)\s*\/dev\/(?:sd[a-z]\d*|nvme\d|disk\d|hd[a-z]|vd[a-z]|xvd[a-z]|mmcblk|mapper\/|md\d|sg\d|st\d|nst\d)/;

/** Python open(..., "w"/"a") on a system-sensitive /etc file. */
const SENSITIVE_OPEN_WRITE =
  /open\(\s*["']\/etc\/(?:passwd|shadow|sudoers|hosts)["']\s*,\s*["'][wa]/;

/** Shutdown / reboot family. */
const SHUTDOWN_CMD = /(?:^|[^\w$])(?:shutdown|reboot|halt|poweroff)\b/;

export function hasDangerousPayload(code: string): boolean {
  return (
    RM_RF_ROOT.test(code) ||
    FORK_BOMB.test(code) ||
    WHILE_TRUE_FORK.test(code) ||
    CURL_PIPE_SHELL.test(code) ||
    DD_BLOCK_DEVICE.test(code) ||
    MKFS.test(code) ||
    SENSITIVE_FILE_WRITE.test(code) ||
    BLOCK_DEVICE_WRITE.test(code) ||
    SENSITIVE_OPEN_WRITE.test(code) ||
    SHUTDOWN_CMD.test(code)
  );
}

/**
 * Legacy dangerous arguments, matched across the joined argument stream.
 * The payload may appear in any argument, not only in the command head.
 */
export const DANGEROUS_ARGUMENT_PATTERNS: RegExp[] = [
  /\b(?:chmod|chown)\b/i,
  /\bdd\b[^;\n]{0,100}?\bof=/i,
  /\/etc\/(?:shadow|sudoers)\b/i,
];

function quotedArrayArgs(body: string): string[] {
  return [...body.matchAll(/["'`]([^"'`]*)["'`]/g)].map((match) => match[1]);
}

/** Split a shell command on separators while respecting quotes and escapes. */
export function splitShellSegments(command: string): string[] {
  const result: string[] = [];
  let start = 0;
  let quote: string | undefined;
  let escaped = false;

  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "(" || ch === ")") {
      const segment = command.slice(start, index).trim();
      if (segment) result.push(segment);
      start = index + 1;
      if ((ch === "|" || ch === "&") && command[index + 1] === ch) index++;
    }
  }

  const tail = command.slice(start).trim();
  if (tail) result.push(tail);
  return result;
}

/**
 * Literal command text for recognized spawn APIs.  Shell-string calls yield
 * their command; argv calls yield their string elements in order, so the
 * first token is the executable the host actually launches.  Non-literal
 * arguments yield no head and therefore no launch review trigger.
 */
export function extractSpawnCommandText(code: string, childProcessImport: boolean): string[] {
  const commands = new Set<string>();
  const addArgs = (body: string): void => {
    const args = quotedArrayArgs(body);
    if (args.length > 0) commands.add(args.join(" "));
  };

  for (const match of code.matchAll(/Bun\.\$\s*`([^`]*)`/g)) commands.add(match[1]);
  for (const match of code.matchAll(/Bun\.\$\s*\(\s*(["'])([\s\S]*?)\1/g)) commands.add(match[2]);

  const shellApis = childProcessImport ? "execSync|exec" : "execSync";
  const shellPattern = new RegExp(
    `(?:subprocess\\.(?:run|call|check_call|check_output|getoutput|getstatusoutput)|os\\.(?:system|popen)|asyncio\\.create_subprocess_(?:exec|shell)|${shellApis}|Popen)\\s*\\(\\s*(["'])([\\s\\S]*?)\\1`,
    "g",
  );
  for (const match of code.matchAll(shellPattern)) commands.add(match[2]);

  for (const match of code.matchAll(
    /(?:Bun\.spawn(?:Sync)?|Bun\.shell|subprocess\.(?:run|call|check_call|check_output|Popen)|asyncio\.create_subprocess_(?:exec|shell)|execFile(?:Sync)?|spawn(?:Sync)?)\s*\(\s*\[([^\]]*)\]/g,
  )) {
    addArgs(match[1]);
  }

  for (const match of code.matchAll(
    /(?:execFile(?:Sync)?|spawn(?:Sync)?)\s*\(\s*(["'])([\s\S]*?)\1\s*(?:,\s*\[([^\]]*)\])?/g,
  )) {
    commands.add([match[2], ...quotedArrayArgs(match[3] ?? "")].join(" "));
  }

  for (const match of code.matchAll(
    /(?:^|[^\w$])os\.exec(?:vpe|vp|ve|v)\s*\(\s*(["'])([\s\S]*?)\1\s*(?:,\s*\[([^\]]*)\])?/g,
  )) {
    commands.add([match[2], ...quotedArrayArgs(match[3] ?? "")].join(" "));
  }

  for (const match of code.matchAll(
    /(?:^|[^\w$])os\.exec(?:lpe|lp|le|l)\s*\(\s*(["'])([\s\S]*?)\1([^)]*)/g,
  )) {
    commands.add([match[2], ...quotedArrayArgs(match[3] ?? "")].join(" "));
  }

  for (const match of code.matchAll(
    /(?:^|[^\w$])os\.spawn(?:vpe|vp|ve|v)\s*\(\s*[^,]+,\s*(["'])([\s\S]*?)\1\s*(?:,\s*\[([^\]]*)\])?/g,
  )) {
    commands.add([match[2], ...quotedArrayArgs(match[3] ?? "")].join(" "));
  }

  for (const match of code.matchAll(
    /(?:^|[^\w$])os\.spawn(?:lpe|lp|le|l)\s*\(\s*[^,]+,\s*(["'])([\s\S]*?)\1([^)]*)/g,
  )) {
    commands.add([match[2], ...quotedArrayArgs(match[3] ?? "")].join(" "));
  }

  for (const match of code.matchAll(
    /(?:^|[^\w$])(?:os\.)?posix_spawnp?\s*\(\s*(["'])([\s\S]*?)\1\s*(?:,\s*\[([^\]]*)\])?/g,
  )) {
    commands.add([match[2], ...quotedArrayArgs(match[3] ?? "")].join(" "));
  }

  return [...commands];
}

/** OMP exposes sh() in both kernels and tagged sh templates in JS.
 * Keep the original offsets when inspecting arguments after masking strings. */
export function shellHelpers(view: StaticStringView): { commands: string[]; dynamic: boolean } {
  const commands: string[] = [];
  let dynamic = false;
  for (const match of view.code.matchAll(/\bsh\b/g)) {
    const open = skipStaticWhitespace(view.text, match.index + 2);
    const tag = view.text[open] === "`";
    if (!tag && view.text[open] !== "(") continue;
    const start = tag ? open : skipStaticWhitespace(view.text, open + 1);
    if (view.text[start] === "`") {
      const end = view.text.indexOf("`", start + 1);
      const body = view.text.slice(start + 1, end);
      if (end < 0 || body.includes("${") || body.includes("\\")) dynamic = true;
      else commands.push(body);
    } else {
      const literal = readQuotedArgument(view.text, start);
      if (literal && /[),]/.test(view.text[skipStaticWhitespace(view.text, literal.end)] ?? "")) {
        commands.push(literal.value);
      } else dynamic = true;
    }
  }
  return { commands, dynamic };
}
