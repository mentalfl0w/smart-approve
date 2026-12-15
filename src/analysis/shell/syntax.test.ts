import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeCommand } from "./analyze";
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
