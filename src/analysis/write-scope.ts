import { resolveFilesystemPathCandidates, type ProtectedPathMatcher } from "./paths";

export type PathMatcher = Pick<ProtectedPathMatcher, "isProtected">;

export interface WriteTarget {
  input: string;
  cwd: string;
  paths: string[];
  system: boolean;
  protected: boolean;
}

function systemSensitive(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, "/");
  return (
    /^(?:\/private)?\/etc\/(?:passwd|shadow|sudoers|hosts)(?:$|[./])/i.test(normalized) ||
    /^\/dev\/(?:sd[a-z]\d*|nvme\d+(?:n\d+)?(?:p\d+)?|disk\d+(?:s\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|mapper\/[^/]+|md\d+|sg\d+|st\d+|nst\d+)$/i.test(normalized)
  );
}

/** Keep the requested and resolved paths together from analysis through approval. */
export function inspectWrite(input: string, cwd: string, matcher?: PathMatcher): WriteTarget {
  const paths = resolveFilesystemPathCandidates(input, cwd);
  const system = paths.some(systemSensitive);
  return {
    input, cwd, paths, system,
    protected: !system && !!matcher?.isProtected(input, cwd, paths),
  };
}

/** Ordinary paths retain the historical absolute key. An alias also binds its destination. */
export function fileGrantKey(paths: string[]): string {
  return paths.length === 1 ? paths[0] : JSON.stringify(paths);
}

export function describePath({ input, paths }: WriteTarget): string {
  return paths.length > 1 ? `${input} → ${paths.at(-1)}` : input;
}

export function unchangedWrites(writes: readonly WriteTarget[]): boolean {
  return writes.every(({ input, cwd, paths }) =>
    fileGrantKey(resolveFilesystemPathCandidates(input, cwd)) === fileGrantKey(paths),
  );
}
