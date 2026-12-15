import * as path from "node:path";
import { makeLabel } from "../../i18n";
import type { DangerAnalysis } from "../../types";
import { resolveFilesystemPathCandidates } from "../paths";
import { inspectWrite, type PathMatcher } from "../write-scope";
import { isUnresolvedCwd } from "../shell/cwd";
import { isSensitiveWorkingDirectory } from "../shell/shell-paths";
import type { EvalWriteTargets } from "./write-targets";

/** Combine process and host-tool findings with the cell's file targets.
 * Each relative write may resolve under an earlier literal cwd in this cell. */
export function reviewCellWrites(
  analysis: DangerAnalysis,
  writeTargets: EvalWriteTargets,
  cwd: string,
  sessionCwd: string,
  matcher?: PathMatcher,
): DangerAnalysis {
  const unresolvedCwd = isUnresolvedCwd(cwd);
  const hostToolTargets = writeTargets.hostToolTargets ?? [];
  const writeCwds = unresolvedCwd ? [sessionCwd] : [cwd];
  let currentCwd: string | undefined = unresolvedCwd ? undefined : cwd;
  let sensitiveCwd = false;
  let unresolvedCwdOperation = false;

  for (const target of writeTargets.cwdPaths) {
    if (
      currentCwd === undefined &&
      !path.isAbsolute(target) &&
      !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(target)
    ) {
      unresolvedCwdOperation = true;
      continue;
    }
    const baseCwd = currentCwd ?? sessionCwd;
    const candidates = resolveFilesystemPathCandidates(target, baseCwd);
    const resolvedCwd = candidates[candidates.length - 1] ?? path.resolve(baseCwd, target);
    if (isSensitiveWorkingDirectory(resolvedCwd, sessionCwd)) sensitiveCwd = true;
    writeCwds.push(...candidates);
    currentCwd = resolvedCwd;
  }

  const relativeTarget = (target: string): boolean =>
    !path.isAbsolute(target) && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(target);
  const relativeWriteAfterDynamicCwd =
    writeTargets.cwdDynamic && writeTargets.paths.some(relativeTarget);
  const dynamicWrite =
    writeTargets.dynamic ||
    relativeWriteAfterDynamicCwd ||
    (unresolvedCwd && writeTargets.paths.some(relativeTarget));
  const dynamicCwdWithSpawn =
    (writeTargets.cwdDynamic || unresolvedCwd) &&
    analysis.behaviors.includes("eval-process-spawn");
  const bases = [...new Set(writeCwds)];
  const writes = writeTargets.paths.flatMap(target =>
    (relativeTarget(target) ? bases : [sessionCwd]).map(base => inspectWrite(target, base, matcher)),
  );
  const systemWrite = writes.some(write => write.system);
  const behaviors = new Set(analysis.behaviors);
  const labels = [...analysis.labels];
  const add = (id: string, en: string, zh: string) => {
    if (behaviors.has(id)) return;
    behaviors.add(id);
    labels.push(makeLabel(en, zh));
  };

  if (sensitiveCwd) {
    add("eval-sensitive-working-directory", "Eval code changes to a sensitive working directory",
      "Eval 代码切换到敏感工作目录");
  }
  if (hostToolTargets.length) {
    add("eval-host-tool-invocation", "Invokes a host tool from Eval code", "Eval 代码调用宿主工具");
  }
  if (writes.some(write => write.protected)) {
    add("eval-protected-file-write", "Writes a protected file from Eval code", "Eval 代码写入受保护文件");
  }
  if (dynamicWrite) {
    add("eval-dynamic-file-write", "Eval writes to a path or working directory that cannot be resolved statically",
      "Eval 写入路径或工作目录无法静态确定");
  }
  if (dynamicCwdWithSpawn || unresolvedCwdOperation) {
    add("eval-unresolved-working-directory", "Eval uses a working directory that cannot be resolved statically",
      "Eval 使用了无法静态确定的工作目录");
  }
  if (systemWrite) {
    add("eval-system-file-write", "Eval writes a system-sensitive file", "Eval 代码写入系统敏感文件");
  }

  return {
    behaviors: [...behaviors], labels, writes,
    requiresUserApproval: analysis.requiresUserApproval || sensitiveCwd || systemWrite,
    memoryEligible: analysis.memoryEligible !== false && !unresolvedCwd &&
      !writeTargets.cwdDynamic && !dynamicWrite && !unresolvedCwdOperation,
  };
}
