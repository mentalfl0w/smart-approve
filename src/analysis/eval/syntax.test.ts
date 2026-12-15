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

test("Eval shell helpers preserve operators and share the Bash cd option parser", () => {
  const result = analyzer.analyze("!cd -P /etc && pwd", "py", "/work/project", "/work/project");
  assert.ok(result.behaviors.includes("eval-sensitive-working-directory"));
  assert.equal(result.requiresUserApproval, true);
  const chained = analyzer.analyze("!cd /tmp || rm -rf build", "py", "/work/project", "/work/project");
  assert.equal(chained.memoryEligible, false);
  assert.equal(chained.requiresUserApproval, true);
});

test("a failed cd in one shell escape cannot change the base of the next escape", () => {
  const result = analyzer.analyze("!cd missing\n!cd ../../etc", "py", "/work/project", "/work/project");
  assert.equal(result.requiresUserApproval, true);
  assert.equal(result.memoryEligible, false);
});

test("literal documentation in console output stays data alongside real launches", () => {
  for (const [language, source] of [
    ["js", "console.log(\"require('child_process')\")"],
    ["js", "console.log('Bun.$(example)')"],
    ["py", "print(\"__import__('subprocess')\")"],
  ]) {
    assert.deepEqual(analyzer.analyze(source, language).behaviors, [], source);
  }
  for (const [language, source] of [
    ["js", "const label: string = 'shutdown'; Bun.spawn(['pwd'])"],
    ["py", "print('shutdown')\nsubprocess.run(['pwd'])"],
    ["js", "Bun.spawn(['echo', 'shutdown'])"],
    ["py", "subprocess.run(['printf', 'shutdown'])"],
  ]) {
    const result = analyzer.analyze(source, language);
    assert.deepEqual(result.behaviors, ["eval-process-spawn"], source);
    assert.equal(result.requiresUserApproval, false, source);
  }
});

test("a literal vector is analyzed once and never split on punctuation in an argument", () => {
  const source = "Bun.spawn(['printf', 'hello; world']); await sh('pwd')";
  const evidence = processEvidence(source, "js");
  assert.deepEqual(evidence.launches, [["printf", "hello; world"]]);
  assert.ok(!evidence.legacy.includes("Bun.spawn"));
  assert.ok(evidence.legacy.includes("await sh('pwd')"));
  assert.equal(evidence.legacy.length, source.length);
  assert.deepEqual(processEvidence(String.raw`Bun.spawn(["\x70wd", "a\u0020b"])`, "js").launches, [["pwd", "a b"]]);
});

test("incomplete vectors and unknown calls keep the fallback evidence", () => {
  for (const [lang, source] of [
    ["js", "Bun.spawn(['pwd',, 'arg'])"],
    ["js", "Bun.spawn(['pwd', ...args])"],
    ["js", "Bun.spawn(['pwd'], options)"],
    ["py", "subprocess.run(['pwd', f'{value}'])"],
    ["py", "subprocess.run(['pwd'], shell=True)"],
  ]) {
    assert.equal(processEvidence(source, lang).legacy, source);
    assert.ok(analyzer.analyze(source, lang).behaviors.includes("eval-process-spawn"));
  }
});

test("one output call cannot conceal a separate command requiring confirmation", () => {
  for (const [lang, source] of [
    ["js", "Bun.spawn(['echo', 'sample']); Bun.spawn(['sudo', 'id'])"],
    ["py", "print('data')\nsubprocess.run(['sudo', 'id'])"],
    ["js", "console.log(Bun.spawn(['sudo', 'id']))"],
  ]) {
    assert.equal(analyzer.analyze(source, lang).requiresUserApproval, true, source);
  }
});
