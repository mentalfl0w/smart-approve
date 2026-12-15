import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Run through npm so subprocesses use the same npm CLI on every platform.
function npm(...args) {
  execFileSync(process.execPath, [process.env.npm_execpath, ...args, "--offline"], {
    stdio: "inherit",
  });
}

const dir = mkdtempSync(join(tmpdir(), "smart-approve-pack-"));
try {
  npm("pack", "--pack-destination", dir);
  const archives = readdirSync(dir).filter(name => name.endsWith(".tgz"));
  assert.equal(archives.length, 1);
  const [filename] = archives;
  npm("install", "--prefix", dir, "--no-audit", "--no-fund", "--ignore-scripts", join(dir, filename));
  const root = join(dir, "node_modules", "smart-approve");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const host of ["omp", "pi"]) {
    assert.deepEqual(manifest[host].extensions, ["./dist/index.js"]);
    const entry = join(root, manifest[host].extensions[0]);
    assert.equal(typeof (await import(pathToFileURL(entry).href)).default, "function");
  }
  console.log(`Verified ${filename} (${statSync(join(dir, filename)).size} bytes) for OMP and Pi`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
