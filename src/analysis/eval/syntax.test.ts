import { test } from "node:test";
import assert from "node:assert/strict";
import { EvalCodeBehaviorAnalyzer } from "./analyze";
import { processEvidence } from "./syntax";

const analyzer = new EvalCodeBehaviorAnalyzer();

test("quoted module and shell examples do not start a process", () => {
  for (const source of ["const text = \"require('child_process')\";", "const text = 'Bun.$(demo)'"]) {
    assert.deepEqual(analyzer.analyze(source, "js").behaviors, []);
  }
});

test("standalone data does not change the risk of a known argument vector", () => {
  for (const [lang, source] of [
    ["js", "const title = 'shutdown'; Bun.spawn(['pwd'])"],
    ["py", "title='shutdown'\nsubprocess.run(['pwd'])"],
  ]) {
    assert.deepEqual(processEvidence(source, lang).launches, [["pwd"]]);
    const result = analyzer.analyze(source, lang);
    assert.deepEqual(result.behaviors, ["eval-process-spawn"]);
    assert.equal(result.requiresUserApproval, false);
  }
});

test("computed arguments, unknown calls and incomplete syntax retain evidence", () => {
  for (const [lang, source] of [
    ["js", "const cmd='shutdown'; Bun.spawn([cmd])"],
    ["js", "const title='shutdown'; runDynamic()"],
    ["py", "title='shutdown'\nsubprocess.run([title])"],
    ["py", "title='shutdown'\nif ("],
    ["py", "title=f'{value}'"],
    ["js", "const title='shutdown'; function ("],
    ["unsupported", "title='shutdown'"],
  ]) {
    assert.equal(processEvidence(source, lang).text, source);
  }
});

test("literal vectors reuse the shell rules and the actual session root", () => {
  for (const [lang, source] of [
    ["js", "Bun.spawn(['rm', '-rf', './dist'])"],
    ["python", "subprocess.run(['rm', '-rf', './dist'])"],
  ]) {
    assert.equal(analyzer.analyze(source, lang, "/work/project", "/work").requiresUserApproval, false);
    assert.equal(analyzer.analyze(source, lang, "/opt/project", "/work").requiresUserApproval, true);
  }
});
