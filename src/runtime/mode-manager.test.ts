/**
 * ModeManager + ConfigStore runtime mutation/persistence round-trip,
 * using an injected temp config dir (never touches the user's real config).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigStore } from "./config";
import { ModeManager, type CoverageSummary } from "./mode-manager";
import type { LoggerLike } from "./logger";

const silentLogger: LoggerLike = { log: () => undefined };

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-test-"));
}

function makeManager(
  dir: string,
  coverage: CoverageSummary = { bash: true, eval: true, procInput: "false", protectedPaths: true },
) {
  const store = new ConfigStore(silentLogger, dir);
  return { store, manager: new ModeManager(store, silentLogger, coverage) };
}

test("default mode is interactive; toggle switches to auto and persists", () => {
  const dir = tempDir();
  const { store, manager } = makeManager(dir);
  assert.equal(store.config.mode, "interactive");

  const next = manager.setMode().mode;
  assert.equal(next, "auto");
  assert.equal(store.config.mode, "auto");

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "smart-approve.json"), "utf-8"));
  assert.equal(onDisk.mode, "auto");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("persist preserves other user-authored keys", () => {
  const dir = tempDir();
  fs.writeFileSync(
    path.join(dir, "smart-approve.json"),
    JSON.stringify({ llmAnalysis: false, model: "@smol", customKey: "keep-me" }),
    "utf-8",
  );
  const { store, manager } = makeManager(dir);

  assert.equal(store.config.llmAnalysis, false);
  manager.setMode("auto");

  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "smart-approve.json"), "utf-8"));
  assert.equal(onDisk.mode, "auto");
  assert.equal(onDisk.llmAnalysis, false);
  assert.equal(onDisk.model, "@smol");
  assert.equal(onDisk.customKey, "keep-me");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("set to the current mode is a no-op that still persists cleanly", () => {
  const dir = tempDir();
  const { manager } = makeManager(dir);
  assert.equal(manager.setMode("interactive").mode, "interactive");
  assert.equal(manager.setMode().mode, "auto");
  assert.equal(manager.setMode().mode, "interactive");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("status reports enabled protection surfaces without legacy Hub coverage", () => {
  const dir = tempDir();
  const { manager } = makeManager(dir, { bash: true, eval: false, procInput: "false", protectedPaths: true });
  const status = manager.status();
  assert.match(status, /mode: interactive/);
  assert.match(status, /reviewAll: false/);
  assert.match(status, /coverage: bash=true eval=false proc-input=false protected-paths=direct-tools/);
  assert.match(status, /eval-scope: current cell only/);
  assert.doesNotMatch(status, /autoFallback/);
  assert.match(status, /model: @tiny/);
  assert.match(status, /contextMaxChars: full \(model capacity permitting\)/);
  assert.match(status, /shareProtectedContent: false/);
  assert.ok(status.includes(path.join(dir, "smart-approve.json")));
  assert.match(status, /autoInHeadless: false \(valid model verdicts only/);
  assert.doesNotMatch(status, /hub=/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("status distinguishes shell-only proc input when Eval coverage is disabled", () => {
  const dir = tempDir();
  const { manager } = makeManager(dir, { bash: true, eval: false, procInput: "shell-only", protectedPaths: true });
  assert.match(manager.status(), /proc-input=shell-only/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("wasConfigured tracks only keys present in the user's config file", () => {
  const configuredDir = tempDir();
  fs.writeFileSync(
    path.join(configuredDir, "smart-approve.json"),
    JSON.stringify({ autoFallback: "regex", mode: "auto" }),
    "utf-8",
  );
  const { store: configured, manager } = makeManager(configuredDir);
  assert.match(manager.status(), /autoFallback: regex .*ignored/);
  assert.equal(configured.wasConfigured("autoFallback"), true);
  assert.equal(configured.wasConfigured("mode"), true);
  assert.equal(configured.wasConfigured("autoInHeadless"), false);
  fs.rmSync(configuredDir, { recursive: true, force: true });

  const defaultDir = tempDir();
  const defaults = new ConfigStore(silentLogger, defaultDir);
  assert.equal(defaults.wasConfigured("autoFallback"), false);
  fs.rmSync(defaultDir, { recursive: true, force: true });
});

test("legacy coverage.hub config is ignored without breaking configuration", () => {
  const dir = tempDir();
  fs.writeFileSync(
    path.join(dir, "smart-approve.json"),
    JSON.stringify({ coverage: { eval: false, hub: true } }),
    "utf-8",
  );
  const store = new ConfigStore(silentLogger, dir);
  assert.deepEqual(store.config.coverage, { eval: false });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("changing the startup default preserves other live sessions", () => {
  const dir = tempDir();
  try {
    const { manager } = makeManager(dir);
    manager.start("first");
    manager.start("second");
    assert.equal(manager.setEnabled("first", false, true), true);
    assert.equal(manager.enabled("second"), true);
    manager.start("third");
    assert.equal(manager.enabled("third"), false);
    assert.equal(manager.setEnabled("first", true, true), true);
    assert.equal(manager.enabled("third"), false);
    manager.start(undefined);
    manager.setEnabled(undefined, false, false);
    assert.equal(manager.enabled(), false);
    manager.end(undefined);
    manager.start(undefined);
    assert.equal(manager.enabled(), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
