import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UNRESOLVED_CWD } from "../analysis/shell/cwd";
import { EvalToolGate } from "./eval-tool";
import { makeHarness, run, reasonOf } from "./gate-harness";

test("eval: safe code delegates directly", async () => {
  const h = makeHarness();
  const r = await run(EvalToolGate, h, { language: "js", code: "const x = 1 + 1" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 0);
});

test("eval: reviewAll routes unflagged safe code through the model in auto mode", async () => {
  const h = makeHarness({ mode: "auto", reviewAll: true });
  const r = await run(EvalToolGate, h, { language: "js", code: "const x = 1 + 1" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
});

const TASK_GROUP_CANCEL_SOURCE = `
const TG_GROUP = "tgm9x2k4abc";
const TG_PROTOCOL = "omp-task-group/eval-result-v1";
async function tgCancelPool(pool) {
  const result = await tool.write({ path: "proc://" + TG_GROUP + "/kill" });
  const proc = result && result.details && result.details.proc;
  const outcomes = proc && Array.isArray(proc.cancelled) ? proc.cancelled : [];
  const target = outcomes.find((item) => tgPoolIsRecord(item) && item.id === TG_GROUP);
  return { outcomes, target };
}
`;

test("eval: exact Task Group pool-cancel write delegates without review", async () => {
  const h = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const r = await run(EvalToolGate, h, { language: "js", code: TASK_GROUP_CANCEL_SOURCE });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.calls.delegate, 1);
});

test("eval: Task Group-looking extra properties go through the model", async () => {
  const code = `
const TG_GROUP = "tgabc";
const TG_PROTOCOL = "omp-task-group/eval-result-v1";
await tool.write({ path: "proc://" + TG_GROUP + "/kill", content: "extra" });
`;
  const allowed = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const allowedResult = await run(EvalToolGate, allowed, { language: "js", code });
  assert.equal(allowedResult.content[0].text, "native-run");
  assert.equal(allowed.calls.analyze, 1);
  assert.equal(allowed.calls.delegate, 1);

  const noVerdict = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blocked = await run(EvalToolGate, noVerdict, { language: "js", code });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-verdict");
  assert.equal(noVerdict.calls.analyze, 1);
  assert.equal(noVerdict.calls.delegate, 0);
});

test("eval: object write to a protected path goes through the model", async () => {
  const code = 'await tool.write({ path: ".env" })';
  const allowed = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const allowedResult = await run(EvalToolGate, allowed, { language: "js", code });
  assert.equal(allowedResult.content[0].text, "native-run");
  assert.equal(allowed.calls.analyze, 1);
  assert.equal(allowed.calls.delegate, 1);

  const noVerdict = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blocked = await run(EvalToolGate, noVerdict, { language: "js", code });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-verdict");
  assert.equal(noVerdict.calls.analyze, 1);
  assert.equal(noVerdict.calls.delegate, 0);
});

test("eval: auto mode delegates object tool.write virtual targets without a confirmation dialog", async () => {
  const h = makeHarness({ mode: "auto" });
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: 'await tool.write({ "path": "agent://Main", "content": "message" })',
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.selectChoices, null);
});

test("eval: auto mode sends object tool.write host-tool invocations to AI review", async () => {
  const code =
    "await tool.write({path:'xd://mcp__ssh_manager_ssh_execute'," +
    "content:JSON.stringify({server:'raspberrypicm4',command:'uname -a'})})";
  const allowed = makeHarness({ mode: "auto" });
  const ok = await run(EvalToolGate, allowed, { language: "js", code });
  assert.equal(ok.content[0].text, "native-run");
  assert.equal(allowed.calls.analyze, 1);
  assert.equal(allowed.calls.delegate, 1);
  assert.equal(allowed.selectChoices, null);

  const blocked = makeHarness(
    { mode: "auto" },
    { analyzeResult: { risk: "high", authorization: "in_scope" } },
  );
  blocked.confirmResult = false;
  const denied = await run(EvalToolGate, blocked, { language: "js", code });
  assert.equal(denied.isError, true);
  assert.equal(blocked.calls.analyze, 1);
  assert.equal(blocked.calls.delegate, 0);
  assert.equal(blocked.calls.selectBodies.length, 0);
  assert.equal(blocked.calls.confirmBodies.length, 1);
  assert.ok(blocked.calls.confirmBodies[0].includes(blocked.deps.t.review.high));
});

test("eval: direct MCP calls are reviewed by the model in auto mode", async () => {
  const code =
    "await tool.mcp__ssh_manager_ssh_execute(" +
    "{server:'raspberrypicm4',command:'uname -a'})";
  const allowed = makeHarness({ mode: "auto" });
  const ok = await run(EvalToolGate, allowed, { language: "js", code });
  assert.equal(ok.content[0].text, "native-run");
  assert.equal(allowed.calls.analyze, 1);
  assert.equal(allowed.calls.delegate, 1);
  assert.equal(allowed.selectChoices, null);

  const blocked = makeHarness(
    { mode: "auto" },
    { analyzeResult: { risk: "high", authorization: "in_scope" } },
  );
  blocked.confirmResult = false;
  const denied = await run(EvalToolGate, blocked, { language: "js", code });
  assert.equal(denied.isError, true);
  assert.equal(blocked.calls.analyze, 1);
  assert.equal(blocked.calls.delegate, 0);
  assert.equal(blocked.calls.selectBodies.length, 0);
  assert.equal(blocked.calls.confirmBodies.length, 1);
  assert.ok(blocked.calls.confirmBodies[0].includes(blocked.deps.t.review.high));
});

test("eval: direct MCP calls cannot be auto-allowed without a model verdict", async () => {
  const h = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const r = await run(EvalToolGate, h, {
    language: "py",
    code: "await tool.mcp__ssh_manager_ssh_execute({'server':'x','command':'id'})",
  });
  assert.equal(r.isError, true);
  assert.equal(reasonOf(r), "no-verdict");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 0);
});

test("eval: MCP namespace calls use the live host tool inventory", async () => {
  const h = makeHarness(
    { mode: "auto" },
    {
      hostTools: [{
        name: "mcp__github_create_issue",
        mcpServerName: "github",
        mcpToolName: "create_issue",
      }],
    },
  );
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: "await github.create_issue({ title: 'x' })",
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
});

test("eval: dynamic host-tool dispatch goes through the model", async () => {
  const code = "await tool[name]({})";
  const allowed = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const allowedResult = await run(EvalToolGate, allowed, { language: "js", code });
  assert.equal(allowedResult.content[0].text, "native-run");
  assert.equal(allowed.calls.analyze, 1);
  assert.equal(allowed.calls.delegate, 1);

  const noVerdict = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blocked = await run(EvalToolGate, noVerdict, { language: "js", code });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-verdict");
  assert.equal(noVerdict.calls.analyze, 1);
  assert.equal(noVerdict.calls.delegate, 0);
});

test("eval: dynamic host-tool dispatch ignores remembered decisions and offers no memory", async () => {
  // `name` is retained across cells, so the same source text can dispatch a
  // different host tool.  A remembered approval must not cover that.
  const h = makeHarness({}, { isAllowed: true });
  const r = await run(EvalToolGate, h, { language: "js", code: "await tool[name]({})" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  // Not keyed for memory: a plain confirm, never a remember select.
  assert.equal(h.selectChoices, null);
  assert.equal(h.calls.confirmBodies.length, 1);
  assert.equal(h.calls.session.length, 0);
  assert.equal(h.calls.permanent.length, 0);
});

test("eval: xd host-tool writes cannot be auto-allowed without a model verdict", async () => {
  const h = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: "await tool.write({path:'xd://mcp__x',content:'{}'})",
  });
  assert.equal(r.isError, true);
  assert.equal(reasonOf(r), "no-verdict");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 0);
});

test("eval: template-interpolated content cannot hide a system write", async () => {
  const h = makeHarness({ mode: "auto" });
  h.selectResult = "Allow for this session";
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: "await tool.write({path:'notes.md',content:`${write('/etc/passwd','x')}`})",
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.match(h.calls.confirmBodies[0], /Eval writes a system-sensitive file/);
  assert.equal(h.selectChoices, null);
});

test("eval: template-interpolated content cannot hide a protected write", async () => {
  const code = "const hidden = `${write('.env', secret)}`;\n" +
    "await tool.write({path:'notes.md',content:hidden})";

  const auto = makeHarness({ mode: "auto" });
  const automatic = await run(EvalToolGate, auto, { language: "js", code });
  assert.equal(automatic.content[0].text, "native-run");
  assert.equal(auto.calls.delegate, 1);
  assert.equal(auto.calls.analyze, 1);
  assert.equal(auto.selectChoices, null);

  const interactive = makeHarness();
  interactive.selectResult = "Allow for this session";
  const reviewed = await run(EvalToolGate, interactive, { language: "js", code });
  assert.equal(reviewed.content[0].text, "native-run");
  assert.equal(interactive.calls.analyze, 1);
  assert.equal(interactive.selectChoices, null);
  assert.match(interactive.calls.confirmBodies[0], /Writes a protected file/);

  const noUI = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blocked = await run(EvalToolGate, noUI, {
    language: "js",
    code: "await tool.write({path:'notes.md',content:`${write(target, secret)}`})",
  });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-verdict");
  assert.equal(noUI.calls.analyze, 1);
  assert.equal(noUI.calls.delegate, 0);
});

test("eval: object tool.write file targets still apply protected-path checks", async () => {
  const code = 'await tool.write({ "path": ".env", "content": "secret" })';
  const h = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const r = await run(EvalToolGate, h, { language: "js", code });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);

  const noVerdict = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blocked = await run(EvalToolGate, noVerdict, { language: "js", code });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-verdict");
  assert.match(blocked.content[0].text, /protected file/i);
  assert.equal(noVerdict.calls.analyze, 1);
  assert.equal(noVerdict.calls.delegate, 0);
});

test("eval: direct protected write helper is auto-decided by a valid model verdict", async () => {
  const h = makeHarness({ mode: "auto" });
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: 'await write(".env", "secret")',
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.selectChoices, null);
});

test("eval protected writes ignore a remembered approval", async () => {
  const h = makeHarness({ mode: "auto" }, { isAllowed: true });
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: 'await write(".env", "secret")',
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.selectChoices, null);
});

test("eval computed file-write targets go through the model in auto mode", async () => {
  const code = "await Bun.write(target, content)";
  const h = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const r = await run(EvalToolGate, h, { language: "js", code });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);

  const noVerdict = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blocked = await run(EvalToolGate, noVerdict, { language: "js", code });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-verdict");
  assert.equal(noVerdict.calls.analyze, 1);
  assert.equal(noVerdict.calls.delegate, 0);
});

test("eval: dynamic write targets ignore remembered decisions and offer no memory", async () => {
  // `target` is retained across cells, so the same source text can write to a
  // different path.  A remembered approval of the code shape must not cover it.
  const h = makeHarness({}, { isAllowed: true });
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: "await Bun.write(target, content)",
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.selectChoices, null);
  assert.equal(h.calls.confirmBodies.length, 1);
  assert.equal(h.calls.session.length, 0);
  assert.equal(h.calls.permanent.length, 0);
});

test("eval: abort while the confirm dialog is open neither executes nor remembers", async () => {
  const h = makeHarness({}, { isAllowed: true });
  const controller = new AbortController();
  h.ctx.ui.confirm = async () => {
    controller.abort();
    return true;
  };
  const r = await run(
    EvalToolGate,
    h,
    { language: "js", code: "await Bun.write(target, content)" },
    controller.signal,
  );
  assert.equal(r.content[0].text, "(aborted)");
  assert.deepEqual(r.details, { aborted: true });
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 0);
  assert.equal(h.calls.session.length, 0);
  assert.equal(h.calls.permanent.length, 0);
});

test("eval reviews sensitive system-file writes without subprocess intent", async () => {
  const h = makeHarness();
  h.selectResult = "Allow for this session";
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: 'await write("/etc/sudoers.d/agent", "secret")',
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.match(h.calls.confirmBodies[0], /always requires your decision/);
});

test("eval blocks system-sensitive positional tool.write targets without a UI", async () => {
  const h = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: 'await tool.write("/etc/passwd", "secret")',
  });
  assert.equal(r.isError, true);
  assert.equal(reasonOf(r), "no-ui");
  assert.match(r.content[0].text, /Review required/);
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.calls.delegate, 0);
});

test("eval reviews symlink aliases of system-sensitive files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-eval-link-"));
  try {
    const alias = path.join(dir, "passwd");
    fs.symlinkSync("/etc/passwd", alias);
    const h = makeHarness();
    h.selectResult = "Allow for this session";
    const r = await run(EvalToolGate, h, {
      language: "js",
      code: `await write(${JSON.stringify(alias)}, "secret")`,
    });
    assert.equal(r.content[0].text, "native-run");
    assert.equal(h.calls.analyze, 1);
    assert.equal(h.calls.delegate, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("eval reviews relative writes after changing into a sensitive directory", async () => {
  const h = makeHarness();
  h.selectResult = "Allow for this session";
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: 'process.chdir("/etc"); await write("passwd", "secret")',
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.match(h.calls.confirmBodies[0], /Changes into a sensitive system directory/);
});

test("eval: relative writes after a dynamic directory change go through the model", async () => {
  const code = "process.chdir(target); await write('output.txt', content)";
  const interactive = makeHarness();
  const allowed = await run(EvalToolGate, interactive, { language: "js", code });
  assert.equal(allowed.content[0].text, "native-run");
  assert.equal(interactive.calls.analyze, 1);
  assert.equal(interactive.calls.delegate, 1);
  // Runtime-dependent cwd: no memory option is offered.
  assert.equal(interactive.selectChoices, null);
  assert.equal(interactive.calls.session.length, 0);

  const noVerdict = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blocked = await run(EvalToolGate, noVerdict, { language: "js", code });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-verdict");
  assert.equal(noVerdict.calls.analyze, 1);
  assert.equal(noVerdict.calls.delegate, 0);
});
test("eval gates Python shell magics and writefile targets", async () => {
  const shell = makeHarness();
  shell.selectResult = "Allow for this session";
  const reviewedShell = await run(EvalToolGate, shell, {
    language: "py",
    code: "!ssh host",
  });
  assert.equal(reviewedShell.content[0].text, "native-run");
  assert.equal(shell.calls.analyze, 1);
  assert.equal(shell.calls.delegate, 1);
  assert.match(shell.calls.selectBodies[0], /Reference to a subprocess API or shell command/);

  const protectedWrite = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const allowedWrite = await run(EvalToolGate, protectedWrite, {
    language: "py",
    code: "%%writefile .env\nsecret",
  });
  assert.equal(allowedWrite.content[0].text, "native-run");
  assert.equal(protectedWrite.calls.analyze, 1);
  assert.equal(protectedWrite.calls.delegate, 1);

  const noVerdict = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blockedWrite = await run(EvalToolGate, noVerdict, {
    language: "py",
    code: "%%writefile .env\nsecret",
  });
  assert.equal(blockedWrite.isError, true);
  assert.equal(reasonOf(blockedWrite), "no-verdict");
  assert.equal(noVerdict.calls.analyze, 1);
  assert.equal(noVerdict.calls.delegate, 0);

  const systemWrite = makeHarness();
  systemWrite.selectResult = "Allow for this session";
  const reviewedSystemWrite = await run(EvalToolGate, systemWrite, {
    language: "py",
    code: "%%writefile /etc/passwd\nsecret",
  });
  assert.equal(reviewedSystemWrite.content[0].text, "native-run");
  assert.equal(systemWrite.calls.analyze, 1);
  assert.equal(systemWrite.calls.delegate, 1);
  assert.match(systemWrite.calls.confirmBodies[0], /Eval writes a system-sensitive file/);

  const sensitiveCwd = makeHarness();
  sensitiveCwd.selectResult = "Allow for this session";
  const reviewedCwd = await run(EvalToolGate, sensitiveCwd, {
    language: "py",
    code: "%cd /etc",
  });
  assert.equal(reviewedCwd.content[0].text, "native-run");
  assert.equal(sensitiveCwd.calls.analyze, 1);
  assert.equal(sensitiveCwd.calls.delegate, 1);
  assert.match(sensitiveCwd.calls.confirmBodies[0], /Changes into a sensitive system directory/);
});

test("eval external Python source and unresolved proc cwd go through the model", async () => {
  const externalSource = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const allowedSource = await run(EvalToolGate, externalSource, {
    language: "py",
    code: "%run script.py",
  });
  assert.equal(allowedSource.content[0].text, "native-run");
  assert.equal(externalSource.calls.analyze, 1);
  assert.equal(externalSource.calls.delegate, 1);

  const sourceNoVerdict = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blockedSource = await run(EvalToolGate, sourceNoVerdict, {
    language: "py",
    code: "%run script.py",
  });
  assert.equal(blockedSource.isError, true);
  assert.equal(reasonOf(blockedSource), "no-verdict");
  assert.equal(sourceNoVerdict.calls.analyze, 1);
  assert.equal(sourceNoVerdict.calls.delegate, 0);

  const unknownCwdWrite = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blockedWrite = await run(EvalToolGate, unknownCwdWrite, {
    language: "py",
    code: "open('credentials', 'w')",
    cwd: UNRESOLVED_CWD,
  });
  assert.equal(blockedWrite.isError, true);
  assert.equal(reasonOf(blockedWrite), "no-verdict");
  assert.equal(unknownCwdWrite.calls.analyze, 1);
  assert.equal(unknownCwdWrite.calls.delegate, 0);

  const unknownCwdSpawn = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const blockedSpawn = await run(EvalToolGate, unknownCwdSpawn, {
    language: "js",
    code: "Bun.spawn(['ls'])",
    cwd: UNRESOLVED_CWD,
  });
  assert.equal(blockedSpawn.isError, true);
  assert.equal(reasonOf(blockedSpawn), "no-verdict");
  assert.equal(unknownCwdSpawn.calls.analyze, 1);
  assert.equal(unknownCwdSpawn.calls.delegate, 0);
});


test("eval: subprocess + dangerous payload requires a user decision", async () => {
  const h = makeHarness();
  h.selectResult = "Allow for this session";
  const r = await run(EvalToolGate, h, { language: "js", code: 'await Bun.$`rm -rf /`' });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.selectChoices, null);
  assert.match(h.calls.confirmBodies[0], /always requires your decision/);

  const headless = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const blocked = await run(EvalToolGate, headless, {
    language: "js",
    code: 'await Bun.$`rm -rf /`',
  });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-ui");
  assert.equal(headless.calls.delegate, 0);
});

test("eval: subprocess code offers once and session access", async () => {
  const h = makeHarness();
  h.selectResult = "Allow for this session";
  const r = await run(EvalToolGate, h, {
    language: "py",
    code: "import subprocess\nsubprocess.run(['ls'])",
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.ok(h.selectChoices, "select was not used");
  assert.equal(h.selectChoices[0].length, 3);
});

test("eval: auto mode AI-allow delegates subprocess code", async () => {
  const h = makeHarness({ mode: "auto" });
  const r = await run(EvalToolGate, h, { language: "js", code: "Bun.spawn(['ls'])" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 1);
});
