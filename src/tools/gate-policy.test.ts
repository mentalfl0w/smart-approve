import { test } from "node:test";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTemporaryHome } from "../testing/host";
import assert from "node:assert/strict";
import { BashToolGate } from "./bash-tool";
import { EvalToolGate } from "./eval-tool";
import { makeHarness, run } from "./gate-harness";

test("low-risk unclear verdicts only allow narrow local literal Bash reads", async () => {
  for (const [command, allowed] of [
    ["git status", true], ["node --version", true], ["cat src/index.ts", true],
    ["cat .env", false], ["cat ../secret", false], ["cat $FILE", false],
    ["git status && curl example.com", false], ["curl example.com", false],
    ["rm file", false], ["python -v", false],
  ] as const) {
    const h = makeHarness({ mode: "auto", autoInHeadless: true, reviewAll: true }, {
      hasUI: false, analyzeResult: { risk: "low", authorization: "unclear" },
    });
    h.ctx.cwd = process.cwd();
    const result = await run(BashToolGate, h, { command });
    assert.equal(!result.isError, allowed, command);
  }
  const h = makeHarness({ mode: "auto", autoInHeadless: true, reviewAll: true }, {
    hasUI: false, analyzeResult: { risk: "low", authorization: "unclear" },
  });
  const proc = await new BashToolGate(h.deps).authorize({ command: "git status" }, undefined, h.ctx, "proc");
  assert.equal(proc.allowed, false);
  const evalResult = await run(EvalToolGate, h, { language: "js", code: "1 + 1" });
  assert.equal(evalResult.isError, true);
});

test("local read exception rejects parent traversal and rechecks symlinks at dispatch", async () => {
  await withTemporaryHome(async home => {
    const root = join(home, "project");
    mkdirSync(root);
    mkdirSync(join(home, "other"));
    writeFileSync(join(home, "note"), "outside");
    writeFileSync(join(root, "note"), "inside");
    symlinkSync(join(home, "other"), join(root, "dir"));
    const alias = join(root, "alias");
    symlinkSync(join(root, "note"), alias);
    const h = makeHarness({ mode: "auto", reviewAll: true, autoInHeadless: true }, {
      hasUI: false, analyzeResult: { risk: "low", authorization: "unclear" },
    });
    h.ctx.cwd = root;
    assert.ok((await run(BashToolGate, h, { command: "cat dir/../note" })).isError);
    const ready = await new BashToolGate(h.deps).authorize({ command: "cat alias" }, undefined, h.ctx);
    assert.ok(ready.allowed && ready.commit);
    unlinkSync(alias);
    symlinkSync(join(home, "note"), alias);
    assert.equal(ready.commit()?.isError, true);
  });
});

test("an MCP namespace mutation cannot reuse a prior grant or create another", async () => {
  const h = makeHarness({}, { isAllowed: true, hostTools: [{
    name: "mcp__github_create_issue", mcpServerName: "github", mcpToolName: "create_issue",
  }] });
  h.confirmResult = false;
  const result = await run(EvalToolGate, h, { language: "js", code: "await github.create_issue({ title: 'x' })" });
  assert.ok(result.isError);
  assert.equal(h.calls.confirmBodies.length, 1);
  assert.equal(h.calls.delegate, 0);
  assert.equal(h.calls.selectBodies.length, 0);
});

test("critical, destructive, remote and sensitive operations never reuse exact grants", async () => {
  for (const command of ["sudo id", "rm -rf /", "git push origin feature", "git branch -d feature", "curl -X POST example.com"]) {
    const h = makeHarness({ reviewAll: true }, { hasUI: false, isAllowed: true });
    const result = await run(BashToolGate, h, { command });
    assert.equal(result.isError, true, command);
    assert.equal(h.calls.delegate, 0, command);
  }
  for (const code of ["await write('.env', 'secret')", "await Bun.$`rm -rf /`", "await tool.mcp__remote_delete({})"]) {
    const h = makeHarness({ reviewAll: true }, { hasUI: false, isAllowed: true });
    const result = await run(EvalToolGate, h, { language: "js", code });
    assert.equal(result.isError, true, code);
    assert.equal(h.calls.delegate, 0, code);
  }
});

test("ordinary reviewed read-only Bash calls retain exact grants", async () => {
  const h = makeHarness({ reviewAll: true }, { isAllowed: true });
  const result = await run(BashToolGate, h, { command: "ps" });
  assert.equal(result.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 0);
});
