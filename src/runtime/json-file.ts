import * as fs from "node:fs";
import { dirname } from "node:path";

/** Only a missing file counts as an empty store. Never overwrite unreadable JSON. */
export function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Validate a snapshot under the same exclusive lock without replacing it. */
export const CHECK_ONLY = Symbol("check only");

/** The staging file doubles as an exclusive writer lock. Read after acquiring it
 *  so two host sessions cannot silently replace each other's updates. */
export function updateJson(file: string, update: (previous: unknown) => unknown): void {
  fs.mkdirSync(dirname(file), { recursive: true });
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  const target = existing?.isSymbolicLink() ? fs.realpathSync(file) : file;
  if (existing) {
    if (!fs.statSync(target).isFile()) throw new Error("Expected a regular file");
    fs.accessSync(target, fs.constants.W_OK);
  }
  const staging = `${target}.lock`;
  const fd = fs.openSync(staging, "wx", 0o600);
  let committed = false;
  try {
    try {
      const next = update(readJson(target));
      if (next === CHECK_ONLY) return;
      fs.writeFileSync(fd, JSON.stringify(next, null, 2), "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(staging, target);
    committed = true;
  } finally {
    if (!committed) fs.rmSync(staging, { force: true });
  }
}
