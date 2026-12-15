import * as os from "node:os";
import * as path from "node:path";
import { resolveFilesystemPathCandidates } from "../paths";

const SENSITIVE_DIRS = [
  "/etc", "/usr", "/var", "/bin", "/sbin", "/boot", "/Library", "/System", "/private",
];
const TEMPORARY_DIRS = [
  "/tmp",
  "/private/tmp",
  "/var/tmp",
  "/private/var/tmp",
  "/var/folders",
  "/private/var/folders",
];

function isWithinDirectory(candidate: string, directory: string): boolean {
  return candidate === directory ||
    candidate.startsWith(directory === path.sep ? path.sep : `${directory}${path.sep}`);
}

/** Shell text that rm would expand instead of treating as a literal path. */
const SHELL_EXPANSION = /[*?[\]{}$`]/;

/** Working directory after a literal `cd`; undefined when it cannot be known. */
export function workingDirectoryAfterCd(args: string[], current: string | undefined): string | undefined {
  const positionals = args.filter((arg) => arg !== "--" && !arg.startsWith("-"));
  if (positionals.length !== 1) return undefined;
  const target = positionals[0];
  if (SHELL_EXPANSION.test(target)) return undefined;
  if (current === undefined && !path.isAbsolute(target) && !target.startsWith("~")) {
    return undefined;
  }
  return resolveFilesystemPathCandidates(target, current ?? path.sep)[0];
}

/** Regenerable cache roots that are as disposable as the system temp dirs. */
const USER_CACHE_SUBDIRS = [
  ".cache",
  "Library/Caches",
  ".npm/_cacache",
  ".bun/install/cache",
];

function ephemeralDirectories(): string[] {
  const home = process.env.HOME || os.homedir();
  return [...TEMPORARY_DIRS, ...USER_CACHE_SUBDIRS.map((sub) => path.join(home, sub))];
}

export function deletesOnlyEphemeralSubdirectories(
  targets: string[],
  cwd: string | undefined,
): boolean {
  if (targets.length === 0) return false;
  const ephemeralCandidates = ephemeralDirectories().flatMap((directory) =>
    resolveFilesystemPathCandidates(directory, directory),
  );
  return targets.every((target) => {
    if (SHELL_EXPANSION.test(target)) return false;
    // A relative target with an unverifiable cwd cannot be vouched for.
    if (cwd === undefined && !path.isAbsolute(target) && !target.startsWith("~")) return false;
    const candidates = resolveFilesystemPathCandidates(target, cwd ?? path.sep);
    if (candidates.length === 0) return false;
    return candidates.every((candidate) =>
      ephemeralCandidates.some((directory) =>
        candidate !== directory && isWithinDirectory(candidate, directory),
      ),
    );
  });
}

/**
 * True when every recursive-delete target is a strict descendant of the
 * session root. Broad roots cannot grant a workspace exemption.
 */
export function deletesOnlyWithinSession(
  targets: string[],
  cwd: string | undefined,
  sessionRoot: string,
): boolean {
  if (targets.length === 0 || !sessionRoot) return false;
  const rootCandidates = resolveFilesystemPathCandidates(sessionRoot, sessionRoot);
  if (rootCandidates.length === 0 || !isSafeSessionRoot(rootCandidates)) return false;
  return targets.every((target) => {
    if (SHELL_EXPANSION.test(target)) return false;
    if (cwd === undefined && !path.isAbsolute(target) && !target.startsWith("~")) return false;
    const candidates = resolveFilesystemPathCandidates(target, cwd ?? path.sep);
    if (candidates.length === 0) return false;
    return candidates.every((candidate) =>
      rootCandidates.some(
        (root) => candidate !== root && isWithinDirectory(candidate, root),
      ),
    );
  });
}

export function targetsHomeRoot(target: string): boolean {
  const home = process.env.HOME || os.homedir();
  const trimmed = target.replace(/\/+$/, "");
  return (
    trimmed === "~" ||
    trimmed === "$HOME" ||
    trimmed === home ||
    target === "~/*" ||
    target === "$HOME/*" ||
    target === `${home}/*`
  );
}
const SYSTEM_PATH_ROOTS = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/boot",
  "/dev",
  "/proc",
  "/sys",
  "/var",
  "/root",
  "/Library",
  "/System",
  "/Applications",
  "/private",
];
const USER_DIRECTORY_ROOTS = ["/home", "/Users"];

export function targetsSystemPath(target: string, cwd: string | undefined): boolean {
  const homeExpansion = target === "~" || target.startsWith("~/");
  if (cwd === undefined && !path.isAbsolute(target) && !homeExpansion) return true;
  const candidates = resolveFilesystemPathCandidates(target, cwd ?? path.sep);
  const home = process.env.HOME || os.homedir();
  const homeCandidates = resolveFilesystemPathCandidates(home, home);
  return candidates.some((candidate) =>
    candidate === path.sep ||
    USER_DIRECTORY_ROOTS.some((root) =>
      candidate === root ||
      (isWithinDirectory(candidate, root) &&
        !homeCandidates.some((homePath) => isWithinDirectory(candidate, homePath))),
    ) ||
    SYSTEM_PATH_ROOTS.some((root) =>
      candidate === root || isWithinDirectory(candidate, root),
    ),
  );
}

function isSafeSessionRoot(rootCandidates: string[]): boolean {
  const home = process.env.HOME || os.homedir();
  const homeCandidates = resolveFilesystemPathCandidates(home, home);
  return rootCandidates.every((root) => {
    if (
      root === path.sep ||
      homeCandidates.some((candidate) =>
        candidate === root || isWithinDirectory(candidate, root),
      )
    ) {
      return false;
    }
    const insideHome = homeCandidates.some((candidate) => isWithinDirectory(root, candidate));
    if (insideHome) return true;
    return ![...SYSTEM_PATH_ROOTS, ...USER_DIRECTORY_ROOTS].some((protectedRoot) =>
      root === protectedRoot ||
      isWithinDirectory(root, protectedRoot) ||
      isWithinDirectory(protectedRoot, root),
    );
  });
}


/**
 * True when `cwd` is inside a sensitive system location and outside the
 * session root.  Lexical and canonical candidates are compared for both the
 * working directory and every sensitive directory, so a symlinked
 * `~/.ssh` / `~/.gnupg` is still recognized after canonicalization.
 * Relative `cwd` values resolve against `baseCwd` (defaulting to
 * `sessionCwd`); URLs are not local.  Shared with the Eval gate for its cwd
 * checks.
 */
export function isSensitiveWorkingDirectory(
  cwd: string,
  sessionCwd: string,
  baseCwd = sessionCwd,
): boolean {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(cwd)) return false;
  const candidates = resolveFilesystemPathCandidates(cwd, baseCwd);
  if (candidates.length === 0) return false;

  const home = process.env.HOME || os.homedir();
  const sensitiveSystemCandidates = SENSITIVE_DIRS.flatMap((directory) =>
    resolveFilesystemPathCandidates(directory, directory),
  );
  const sensitiveHomeCandidates = [path.join(home, ".ssh"), path.join(home, ".gnupg")]
    .flatMap((directory) => resolveFilesystemPathCandidates(directory, directory));
  const temporaryCandidates = TEMPORARY_DIRS.flatMap((directory) =>
    resolveFilesystemPathCandidates(directory, directory),
  );

  const sensitive = candidates.some((candidate) =>
    sensitiveHomeCandidates.some((directory) => isWithinDirectory(candidate, directory)) ||
    (
      sensitiveSystemCandidates.some((directory) => isWithinDirectory(candidate, directory)) &&
      !temporaryCandidates.some((directory) => isWithinDirectory(candidate, directory))
    ),
  );
  if (!sensitive) return false;

  const sessionCandidates = resolveFilesystemPathCandidates(sessionCwd, sessionCwd);
  return !candidates.some((candidate) =>
    sessionCandidates.some(
      (directory) =>
        candidate === directory ||
        candidate.startsWith(directory === path.sep ? path.sep : `${directory}${path.sep}`),
    ),
  );
}
