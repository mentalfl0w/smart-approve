import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AllowList } from "./allowlist";

test("exact source and cwd scope, separate sessions and versioned persistent Bash grants", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-grants-"));
  try {
    const file = join(dir, "allow.json");
    writeFileSync(file, JSON.stringify([
      { tool: "bash", key: "echo ok", cwd: dir },
      { tool: "write", key: join(dir, "doc"), cwd: dir },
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
    grants.rememberPermanent("bash", "echo 'a  b'", dir);
    const reopened = new AllowList(file);
    assert.equal(reopened.isAllowed("bash", "echo 'a  b'", dir), true);
    assert.equal(reopened.isAllowed("bash", "echo 'a b'", dir), false);
    assert.equal(reopened.isAllowed("bash", "echo 'a  b'", join(dir, "other")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
