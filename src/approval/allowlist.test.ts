import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, lstatSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AllowList } from "./allowlist";
import { fileGrantKey } from "../analysis/write-scope";
import { resolveFilesystemPathCandidates } from "../analysis/paths";

test("exact source and cwd scope, separate sessions and versioned persistent Bash grants", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-grants-"));
  try {
    const file = join(dir, "allow.json");
    writeFileSync(file, JSON.stringify([
      { tool: "bash", key: "echo ok", cwd: dir },
      { tool: "write", version: 2, key: fileGrantKey(resolveFilesystemPathCandidates("doc", dir)), cwd: dir },
    ]));
    const grants = new AllowList(file);
    assert.equal(grants.isAllowed("bash", "echo ok", dir), false);
    assert.equal(grants.isAllowed("write", "doc", dir), true);
    for (const tool of ["bash", "eval"]) {
      grants.rememberSession(tool, "print 'a  b'", dir, "one");
      assert.equal(grants.isAllowed(tool, "print 'a b'", dir, "one"), false);
      assert.equal(grants.isAllowed(tool, "print 'a  b'", dir, "two"), false);
      assert.equal(grants.isAllowed(tool, "print 'a  b'", dir, "one"), true);
      grants.endSession("one");
      assert.equal(grants.isAllowed(tool, "print 'a  b'", dir, "one"), false);
    }
    grants.rememberPermanent("bash", ["echo 'a  b'"], dir);
    const reopened = new AllowList(file);
    assert.equal(reopened.isAllowed("bash", "echo 'a  b'", dir), true);
    assert.equal(reopened.isAllowed("bash", "echo 'a b'", dir), false);
    assert.equal(reopened.isAllowed("bash", "echo 'a  b'", join(dir, "other")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two live hosts share grants without restoring edited or deleted entries", t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json");
  const first = new AllowList(file);
  const second = new AllowList(file);
  assert.ok(first.rememberPermanent("write", ["a", "b", "a"], dir));
  assert.deepEqual(second.unapproved("write", ["a", "b", "c"], dir), ["c"]);
  assert.ok(second.rememberPermanent("write", ["c"], dir));
  const { permanent } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(permanent.length, 3);
  writeFileSync(file, JSON.stringify({ permanent: permanent.slice(1), extra: 1 }));
  assert.deepEqual(first.unapproved("write", ["a", "b", "c"], dir), ["a"]);
  assert.ok(first.rememberPermanent("write", ["d"], dir));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).extra, 1);
  rmSync(file);
  assert.equal(first.isAllowed("write", "b", dir), false);
  assert.ok(second.rememberPermanent("write", ["e"], dir));
  assert.deepEqual(first.unapproved("write", ["a", "b", "c", "d", "e"], dir), ["a", "b", "c", "d"]);
});

test("invalid memory never grants access or gets silently replaced", t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json");
  const grants = new AllowList(file);
  const entry = { tool: "write", key: join(dir, "a"), cwd: dir };
  for (const content of ["{", "null", "{}", JSON.stringify([null, entry]), JSON.stringify([{ ...entry, version: 3 }])]) {
    writeFileSync(file, content);
    assert.equal(grants.isAllowed("write", "a", dir), false);
    assert.equal(grants.rememberPermanent("write", ["a", "b"], dir), false);
    assert.equal(readFileSync(file, "utf8"), content);
    assert.equal(existsSync(file + ".lock"), false);
  }
  rmSync(file);
  assert.equal(grants.rememberPermanent("eval", ["example"], dir), false);
  assert.equal(existsSync(file), false);
});

test("linked stores preserve the link and respect another writer's lock", t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-locked-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json");
  const target = join(dir, "target.json");
  writeFileSync(target, "[]");
  symlinkSync("target.json", file);
  const grants = new AllowList(file);
  writeFileSync(target + ".lock", "busy");
  assert.equal(grants.rememberPermanent("write", ["a", "b"], dir), false);
  assert.equal(readFileSync(target + ".lock", "utf8"), "busy");
  assert.equal(readFileSync(target, "utf8"), "[]");
  rmSync(target + ".lock");
  assert.deepEqual(grants.unapproved("write", ["a", "b"], dir), ["a", "b"]);
  assert.ok(grants.rememberPermanent("write", ["c"], dir));
  assert.ok(lstatSync(file).isSymbolicLink());
  assert.deepEqual(new AllowList(target).unapproved("write", ["a", "b", "c"], dir), ["a", "b"]);
});

test("same-size external edits invalidate the index even with an unchanged modification time", t => {
  const dir = mkdtempSync(join(tmpdir(), "sa-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json");
  const grants = new AllowList(file);
  const timestamp = new Date("2026-01-01T00:00:00Z");
  for (const name of ["one", "two", "one"]) {
    writeFileSync(file, JSON.stringify([{ tool: "write", version: 2, cwd: dir, key: fileGrantKey(resolveFilesystemPathCandidates(name, dir)) }]));
    utimesSync(file, timestamp, timestamp);
    const missing = name === "one" ? "two" : "one";
    assert.deepEqual(grants.unapproved("write", ["one", "two"], dir), [missing]);
    assert.equal(grants.isAllowed("edit", name, dir), false);
    assert.equal(grants.isAllowed("write", join(dir, name), join(dir, "other")), false);
  }
  writeFileSync(file, "[null]");
  assert.equal(grants.isAllowed("write", "one", dir), false);
});
