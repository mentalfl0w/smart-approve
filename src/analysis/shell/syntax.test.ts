import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveEffectiveCwd } from "./cwd";
import { analyzeBashOperation, analyzeCommand } from "./analyze";
import { executableSource, shellWords } from "./syntax";

test("only a standalone cat with a complete quoted here-document hides its body", () => {
  const doc = "cat <<'DOC'\ngit reset --hard\nDOC";
  assert.deepEqual(analyzeCommand(doc).behaviors, []);
  assert.ok(!executableSource(doc).includes("reset"));
  for (const source of [
    doc.replace("cat", "bash"), doc.replace("'DOC'", "DOC"),
    doc.replace("'DOC'", "'DOC' | bash"), doc.slice(0, -3),
    doc + "\ngit reset --hard",
  ]) {
    assert.equal(executableSource(source), source);
  }
});

test("shell word boundaries preserve quoted whitespace and reject compound commands", () => {
  assert.deepEqual(shellWords("printf '%s' 'a  b'"), ["printf", "'%s'", "'a  b'"]);
  assert.equal(shellWords("pwd | cat"), undefined);
  assert.equal(shellWords("pwd && pwd"), undefined);
});

test("relative cd uses the launch directory once, including explicit cwd overrides", () => {
  assert.equal(resolveEffectiveCwd("cd logs && pwd", "app", "/work"), "/work/app/logs");
  const result = analyzeBashOperation("cd build && rm -rf ..", "/work/project", "/work/project");
  assert.ok(result.behaviors.includes("recursive-force-delete"));
  assert.equal(result.requiresUserApproval, true);
});

test("an alternate branch after cd cannot use a remembered directory grant", () => {
  const result = analyzeBashOperation("cd /tmp || pwd", "/work/project", "/work/project");
  assert.equal(result.memoryEligible, false);
  assert.ok(result.behaviors.includes("bash-unresolved-working-directory"));
});

test("an earlier sensitive cd remains visible before a dynamic operand", () => {
  const result = analyzeBashOperation("cd ../../etc && cd $DEST", "/work/project", "/work/project");
  assert.ok(result.behaviors.includes("sensitive-working-directory"));
  assert.equal(result.memoryEligible, false);
});
