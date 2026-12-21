import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigStore } from "../runtime/config";
import { BashToolGate } from "./bash-tool";
import { makeHarness, run } from "./gate-harness";

test("bash: safe command delegates with zero analysis", async () => {
  const h = makeHarness();
  const r = await run(BashToolGate, h, { command: "ls -la" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 0);
});

test("bash: the wrapper delegates the reviewed command and service options after a pending dialog", async () => {
  const h = makeHarness({ reviewAll: true, llmAnalysis: false });
  const opened = Promise.withResolvers<string>();
  const answer = Promise.withResolvers<string>();
  h.ctx.ui.select = async prompt => { opened.resolve(prompt); return answer.promise; };
  const delegated: unknown[] = [];
  h.ctx.invokeTool = async input => { delegated.push(input); return { content: [] }; };
  const original = {
    command: "printf first", timeout: 5, name: "display", async: true, pty: true, notify: "first",
    ready: { log: "first", timeout: 1 },
  };
  const params = { ...original, ready: { ...original.ready } };
  const pending = run(BashToolGate, h, params);
  assert.match(await opened.promise, /printf first/);
  params.command = "printf second";
  params.timeout = 8;
  params.ready.log = "second";
  answer.resolve(h.deps.t.onceAllow);
  await pending;
  assert.deepEqual(delegated, [original]);
});

test("bash: even a no-review delegation keeps the input captured at entry", async () => {
  const h = makeHarness();
  const delegated: unknown[] = [];
  h.ctx.invokeTool = async input => { delegated.push(input); return { content: [] }; };
  const params = { command: "printf first", timeout: 0 };
  const pending = run(BashToolGate, h, params);
  params.command = "printf second";
  await pending;
  assert.equal(h.calls.analyze, 0);
  assert.deepEqual(delegated, [{ command: "printf first", timeout: 0 }]);
});

test("bash: reviewAll routes an unflagged command through the model in auto mode", async () => {
  const h = makeHarness({ mode: "auto", reviewAll: true });
  const r = await run(BashToolGate, h, { command: "ls -la" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.selectBodies.length, 0);
  assert.equal(h.calls.confirmBodies.length, 0);
});

test("bash: reviewAll interactive review labels an unflagged command without danger", async () => {
  const h = makeHarness({ reviewAll: true });
  h.selectResult = "Allow once";
  const r = await run(BashToolGate, h, { command: "ls -la" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.selectBodies.length, 1);
  assert.match(h.calls.selectBodies[0], /Review operation/);
  assert.match(h.calls.selectBodies[0], /No static risk behavior detected/);
  assert.doesNotMatch(h.calls.selectBodies[0], /High-risk operation/);
});

test("bash: reviewAll with llmAnalysis disabled enters review without the model", async () => {
  const h = makeHarness({ mode: "auto", reviewAll: true, llmAnalysis: false });
  h.selectResult = "Allow once";
  const r = await run(BashToolGate, h, { command: "ls -la" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.selectBodies.length, 1);
  assert.match(h.calls.selectBodies[0], /analysis is disabled/);
});

test("bash: reviewAll keeps critical operations manual", async () => {
  const h = makeHarness(
    { mode: "auto", reviewAll: true },
    { analyzeResult: { risk: "low", recommend: "allow" } },
  );
  h.selectResult = "Deny";
  const r = await run(BashToolGate, h, { command: "sudo id" });
  assert.equal(r.isError, true);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 0);
  assert.equal(h.calls.selectBodies.length, 1);
  assert.match(h.calls.selectBodies[0], /This critical operation always requires your decision/);
});

test("bash: empty command returns (no command) without delegating", async () => {
  const h = makeHarness();
  const r = await run(BashToolGate, h, { command: "   " });
  assert.equal(r.content[0].text, "(no command)");
  assert.equal(h.calls.delegate, 0);
});

test("bash: tilde cwd expands before sensitive-directory analysis", async () => {
  const h = makeHarness();
  const r = await run(BashToolGate, h, { command: "ls", cwd: "~/.ssh" });
  assert.equal(r.isError, true);
  assert.equal(h.calls.delegate, 0);

  const viaCd = makeHarness();
  // Missing directories use the non-rememberable confirm dialog. Deny both UI paths.
  viaCd.confirmResult = false;
  const cdResult = await run(BashToolGate, viaCd, { command: "cd ~/.ssh && ls" });
  assert.equal(cdResult.isError, true);
  assert.match([...viaCd.calls.confirmBodies, ...viaCd.calls.selectBodies].join(" "), /sensitive directory/);
  assert.equal(viaCd.calls.delegate, 0);
});

test("bash: $HOME and ${HOME} cwd forms expand before analysis", async () => {
  for (const cwd of ["$HOME/.ssh", "${HOME}/.ssh"]) {
    const h = makeHarness();
    const r = await run(BashToolGate, h, { command: "ls", cwd });
    assert.equal(r.isError, true, `cwd ${cwd}`);
    assert.equal(h.calls.delegate, 0);
  }

  const viaCd = makeHarness();
  // Missing directories use the non-rememberable confirm dialog. Deny both UI paths.
  viaCd.confirmResult = false;
  const quoted = await run(BashToolGate, viaCd, { command: 'cd "$HOME/.ssh" && ls' });
  assert.equal(quoted.isError, true);
  assert.match([...viaCd.calls.confirmBodies, ...viaCd.calls.selectBodies].join(" "), /sensitive directory/);
  assert.equal(viaCd.calls.delegate, 0);
});

test("bash: only the first leading cd target determines the effective cwd", async () => {
  const h = makeHarness();
  const r = await run(BashToolGate, h, { command: "cd /etc && echo safe && touch marker" });
  assert.equal(r.isError, true);
  assert.equal(h.calls.delegate, 0);

  const inside = makeHarness();
  const allowed = await run(BashToolGate, inside, {
    command: "cd / && echo safe && touch marker",
  });
  assert.equal(allowed.content[0].text, "native-run");
  assert.equal(inside.calls.delegate, 1);

  const commented = makeHarness();
  const commentedResult = await run(BashToolGate, commented, {
    command: "# change directory\ncd /etc && echo safe",
  });
  assert.equal(commentedResult.isError, true);
  assert.equal(commented.calls.delegate, 0);
});

test("bash: literal cd segments entering sensitive directories require confirmation", async () => {
  for (const command of [
    "cd /etc; touch marker",
    "cd /tmp && cd /etc && touch marker",
    "cd -P /etc && touch marker",
    "cd -LP /etc && touch marker",
    "cd -- /etc && touch marker",
  ]) {
    const h = makeHarness();
    h.selectResult = "Allow for this session";
    const r = await run(BashToolGate, h, { command });
    assert.equal(r.content[0].text, "native-run", command);
    assert.equal(h.calls.analyze, 1, command);
    assert.equal(h.calls.delegate, 1, command);
    assert.match(h.selectTitle ?? "", /sensitive directory/, command);
  }

  // A literal, non-sensitive cd followed by `;` should not demand confirmation.
  const safe = makeHarness();
  const safeResult = await run(BashToolGate, safe, {
    command: "cd /; touch marker",
  });
  assert.equal(safeResult.content[0].text, "native-run");
  assert.equal(safe.calls.delegate, 1);
});

test("bash: escaped HOME is unresolved, while single-quoted HOME stays literal", async () => {
  const literalHomeDir = fs.mkdtempSync(path.join(os.homedir(), ".smart-approve-literal-home-"));
  const literalTarget = path.join(literalHomeDir, "$HOME");
  fs.mkdirSync(literalTarget);
  try {
    const literalHome = makeHarness();
    const literal = await run(BashToolGate, literalHome, {
      command: `cd '${literalTarget}' && echo safe`,
    });
    assert.equal(literal.content[0].text, "native-run");
    assert.equal(literalHome.calls.delegate, 1);
  } finally {
    fs.rmSync(literalHomeDir, { recursive: true, force: true });
  }

  const escapedHome = makeHarness({}, { hasUI: false, isAllowed: true });
  const denied = await run(BashToolGate, escapedHome, {
    command: "cd \\$HOME/.ssh && echo safe",
  });
  assert.equal(denied.isError, true);
  assert.deepEqual(denied.details, { blocked: true, reason: "no-ui" });
  assert.equal(escapedHome.calls.delegate, 0);
});

test("bash: symlinked cwd aliases are canonicalized before sensitivity analysis", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-cwd-link-"));
  const alias = path.join(dir, "etc-link");
  fs.symlinkSync("/etc", alias, "dir");
  try {
    const h = makeHarness();
    const r = await run(BashToolGate, h, { command: "ls", cwd: alias });
    assert.equal(r.isError, true);
    assert.equal(h.calls.delegate, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bash: unresolved dynamic cwd is model-reviewed but never remembered", async () => {
  const command = 'cd "$WORKING_DIR" && echo safe';
  const interactive = makeHarness();
  const confirmed = await run(BashToolGate, interactive, { command });
  // Success delegates and returns the native result, whose isError is optional.
  assert.notEqual(confirmed.isError, true, confirmed.content[0].text);
  assert.equal(interactive.calls.analyze, 1);
  assert.equal(interactive.calls.delegate, 1);
  // Unresolved cwd is not a stable memory key: no select, no remembered approval.
  assert.equal(interactive.selectChoices, null);
  assert.equal(interactive.calls.session.length, 0);
  assert.match(interactive.calls.confirmBodies[0], /cannot be resolved without running the shell/);
  assert.match(interactive.calls.confirmBodies[0], /Model advice for your review/);

  const deniedHarness = makeHarness();
  deniedHarness.confirmResult = false;
  const denied = await run(BashToolGate, deniedHarness, { command });
  assert.equal(denied.isError, true);
  assert.equal(deniedHarness.calls.delegate, 0);

  // Remembered approvals must not turn an unresolved cwd into a safe path.
  const headless = makeHarness({}, { hasUI: false, isAllowed: true });
  const blocked = await run(BashToolGate, headless, { command });
  assert.equal(blocked.isError, true);
  assert.deepEqual(blocked.details, { blocked: true, reason: "no-ui" });
  assert.equal(headless.calls.analyze, 0);
  assert.equal(headless.calls.delegate, 0);

  const dynamicParam = makeHarness({}, { hasUI: false });
  const deniedParam = await run(BashToolGate, dynamicParam, { command: "ls", cwd: "$WORKING_DIR" });
  assert.equal(deniedParam.isError, true);
  assert.deepEqual(deniedParam.details, { blocked: true, reason: "no-ui" });
  assert.equal(dynamicParam.calls.delegate, 0);
});

test("bash: critical behaviors ask the user even in auto mode", async () => {
  const h = makeHarness({ mode: "auto" });
  h.selectResult = "Allow for this session";
  const r = await run(BashToolGate, h, { command: "rm -rf /" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 1);
  assert.notEqual(h.selectChoices, null);
  assert.match(h.selectTitle ?? "", /Recursive force delete/);
  assert.match(h.calls.selectBodies[0], /always requires your decision/);

  // Recursive deletes confined to temporary subdirectories are safe.
  const temp = makeHarness({ mode: "auto" });
  const tempResult = await run(BashToolGate, temp, { command: "rm -rf /tmp/build" });
  assert.equal(tempResult.content[0].text, "native-run");
  assert.equal(temp.calls.analyze, 0);
  assert.equal(temp.calls.delegate, 1);
  assert.equal(temp.selectChoices, null);

  const tempCd = makeHarness({ mode: "auto" });
  const tempCdResult = await run(BashToolGate, tempCd, { command: "cd /tmp && rm -rf build" });
  assert.equal(tempCdResult.content[0].text, "native-run");
  assert.equal(tempCd.calls.analyze, 0);
  assert.equal(tempCd.calls.delegate, 1);
  assert.equal(tempCd.selectChoices, null);

  // A model veto is advisory too: the user can still allow, and a deny
  // verdict never turns into an automatic block.
  const veto = makeHarness(
    { mode: "auto" },
    { analyzeResult: { risk: "high", recommend: "deny" } },
  );
  veto.selectResult = "Allow for this session";
  const vetoResult = await run(BashToolGate, veto, { command: "rm -rf /opt/build" });
  assert.equal(vetoResult.content[0].text, "native-run");
  assert.equal(veto.calls.analyze, 1);
  assert.equal(veto.calls.delegate, 1);
  assert.match(veto.calls.selectBodies[0], /Risk: high/);

  // A headless auto session cannot present the question, so it must block
  // even when autoInHeadless would accept a model verdict.
  const headless = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const blocked = await run(BashToolGate, headless, { command: "rm -rf /" });
  assert.equal(blocked.isError, true);
  assert.deepEqual(blocked.details, { blocked: true, reason: "no-ui" });
  assert.equal(headless.calls.analyze, 0);
  assert.equal(headless.calls.delegate, 0);

  // A remembered human decision is still honored without a dialog.
  const remembered = makeHarness({}, { isAllowed: true });
  const allowed = await run(BashToolGate, remembered, { command: "rm -rf /" });
  assert.equal(allowed.content[0].text, "native-run");
  assert.equal(remembered.calls.delegate, 1);
  assert.equal(remembered.calls.analyze, 0);
});

test("bash: allowlist hit delegates without dialog", async () => {
  const h = makeHarness({}, { isAllowed: true });
  const r = await run(BashToolGate, h, { command: "git push -f origin main" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.selectChoices, null);
});

test("bash: headless interactive blocks dangerous commands", async () => {
  const h = makeHarness({}, { hasUI: false });
  const r = await run(BashToolGate, h, { command: "git push -f" });
  assert.equal(r.isError, true);
  assert.deepEqual(r.details, { blocked: true, reason: "no-ui" });
  assert.equal(h.calls.delegate, 0);
});

test("bash: interactive deny blocks", async () => {
  const h = makeHarness();
  h.confirmResult = false;
  const r = await run(BashToolGate, h, { command: "git push -f" });
  assert.equal(r.isError, true);
  assert.equal((r.details as { reason: string }).reason, "git force / mirror push");
  assert.equal(h.calls.delegate, 0);
});

test("bash: interactive select session-allow remembers session", async () => {
  const h = makeHarness();
  h.selectResult = "Allow for this session";
  const r = await run(BashToolGate, h, { command: "git push -f" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.session.length, 1);
  assert.match(h.calls.session[0], /^bash:git push -f:/);
});

test("bash: auto mode AI allow delegates and notifies", async () => {
  const h = makeHarness({ mode: "auto" });
  const r = await run(BashToolGate, h, { command: "git push -f origin feature" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.notify.length, 1);
  assert.match(h.calls.notify[0], /Auto-allowed/);
});

test("bash: auto mode AI block returns auto-blocked", async () => {
  const h = makeHarness({ mode: "auto" }, { analyzeResult: { risk: "high", recommend: "allow" } });
  const r = await run(BashToolGate, h, { command: "git push -f" });
  assert.equal(r.isError, true);
  assert.deepEqual(r.details, { blocked: true, reason: "auto" });
  assert.equal(h.calls.delegate, 0);
  assert.equal(h.calls.notify.length, 1);
  assert.match(h.calls.notify[0], /Auto-blocked/);
});

test("bash: autoAskOnDeny asks once and remembers the operator's session approval", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, "smart-approve.json"),
    JSON.stringify({ mode: "auto", autoAskOnDeny: true }),
  );
  const h = makeHarness(new ConfigStore(undefined, dir).config, {
    analyzeResult: { risk: "low", recommend: "deny", detail: "Unexpected network request" },
  });
  h.selectResult = "Allow for this session";
  const params = { command: "curl https://example.invalid" };

  const first = await run(BashToolGate, h, params);
  const repeat = await run(BashToolGate, h, params);
  assert.equal(first.content[0].text, "native-run");
  assert.equal(repeat.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 2);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.selectBodies.length, 1);
  assert.match(h.calls.selectBodies[0], /Auto mode would block/);
  assert.match(h.calls.selectBodies[0], /Unexpected network request/);
  assert.match(h.calls.selectBodies[0], /curl https:\/\/example\.invalid/);
  assert.equal(h.calls.permanent.length, 0);

  h.selectResult = "Deny";
  const changedCommand = await run(BashToolGate, h, { command: "curl https://other.example.invalid" });
  h.ctx.cwd = "/work/other-project";
  const changedDirectory = await run(BashToolGate, h, params);
  assert.equal(changedCommand.isError, true);
  assert.equal(changedDirectory.isError, true);
  assert.equal(h.calls.selectBodies.length, 3);
  assert.equal(h.calls.delegate, 2);
});

test("bash: a config without autoAskOnDeny still blocks a model denial", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "smart-approve.json"), JSON.stringify({ mode: "auto" }));
  const h = makeHarness(new ConfigStore(undefined, dir).config, {
    analyzeResult: { risk: "low", recommend: "deny" },
  });
  const r = await run(BashToolGate, h, { command: "curl https://example.invalid" });
  assert.deepEqual(r.details, { blocked: true, reason: "auto" });
  assert.equal(h.calls.selectBodies.length, 0);
  assert.equal(h.calls.delegate, 0);
});

test("bash: aborting auto denial review cannot execute or remember a late approval", async () => {
  const h = makeHarness({ mode: "auto", autoAskOnDeny: true }, {
    analyzeResult: { risk: "low", recommend: "deny" },
  });
  const controller = new AbortController();
  h.ctx.ui.select = async () => {
    controller.abort();
    return "Allow for this session";
  };
  const r = await run(BashToolGate, h, { command: "curl https://example.invalid" }, controller.signal);
  assert.deepEqual(r.details, { aborted: true });
  assert.equal(h.calls.delegate, 0);
  assert.equal(h.calls.session.length, 0);
});

test("bash: autoAskOnDeny honors an operator denial or dismissal", async () => {
  for (const choice of ["Deny", undefined]) {
    const h = makeHarness({ mode: "auto", autoAskOnDeny: true }, {
      analyzeResult: { risk: "high", recommend: "allow" },
    });
    h.selectResult = choice;
    const r = await run(BashToolGate, h, { command: "curl https://example.invalid" });
    assert.equal(r.isError, true);
    assert.equal(h.calls.selectBodies.length, 1);
    assert.equal(h.calls.delegate, 0);
    assert.equal(h.calls.session.length, 0);
  }
});

test("bash: autoAskOnDeny does not prompt for a model allow", async () => {
  const h = makeHarness({ mode: "auto", autoAskOnDeny: true });
  const r = await run(BashToolGate, h, { command: "curl https://example.invalid" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.selectBodies.length, 0);
  assert.equal(h.calls.session.length, 0);
});

test("bash: autoAskOnDeny never prompts or delegates a model denial without UI", async () => {
  const h = makeHarness({ mode: "auto", autoInHeadless: true, autoAskOnDeny: true }, {
    hasUI: false,
    analyzeResult: { risk: "low", recommend: "deny" },
  });
  const r = await run(BashToolGate, h, { command: "curl https://example.invalid" });
  assert.equal(r.isError, true);
  assert.deepEqual(r.details, { blocked: true, reason: "auto" });
  assert.equal(h.calls.selectBodies.length, 0);
  assert.equal(h.calls.confirmBodies.length, 0);
  assert.equal(h.calls.delegate, 0);
});

test("bash: auto mode without a verdict asks the user instead of auto-allowing", async () => {
  const h = makeHarness({ mode: "auto" }, { analyzeResult: null });
  const r = await run(BashToolGate, h, { command: "git push -f origin feature" });
  assert.equal(r.isError, true);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 0);
  assert.match(h.calls.selectBodies[0], /no usable model verdict/);
  assert.match(h.calls.selectBodies[0], /Decision source: no usable model verdict/);
});

test("bash: auto mode without a verdict can still be approved by the user", async () => {
  const h = makeHarness({ mode: "auto" }, { analyzeResult: null });
  h.selectResult = "Allow for this session";
  const r = await run(BashToolGate, h, { command: "git push -f origin feature" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.session.length, 1);
  assert.equal(h.calls.notify.length, 0);
});

test("bash: auto fallback block no longer overrides manual confirmation", async () => {
  const h = makeHarness({ mode: "auto", autoFallback: "block" }, { analyzeResult: null });
  h.selectResult = "Allow for this session";
  const r = await run(BashToolGate, h, { command: "git push -f origin feature" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
});

test("bash: auto mode + no UI + autoInHeadless=false blocks before analysis", async () => {
  const h = makeHarness({ mode: "auto" }, { hasUI: false });
  const r = await run(BashToolGate, h, { command: "git push -f origin feature" });
  assert.equal(r.isError, true);
  assert.deepEqual(r.details, { blocked: true, reason: "no-ui" });
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.calls.delegate, 0);
});

test("bash: auto mode + no UI + autoInHeadless=true uses a valid verdict", async () => {
  const allowed = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const allowedResult = await run(BashToolGate, allowed, { command: "git push -f origin feature" });
  assert.equal(allowedResult.content[0].text, "native-run");
  assert.equal(allowed.calls.analyze, 1);
  assert.equal(allowed.calls.delegate, 1);

  const blocked = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: { risk: "high", recommend: "allow" } },
  );
  const blockedResult = await run(BashToolGate, blocked, { command: "git push -f origin feature" });
  assert.equal(blockedResult.isError, true);
  assert.deepEqual(blockedResult.details, { blocked: true, reason: "auto" });
  assert.equal(blocked.calls.analyze, 1);
});

test("bash: auto mode + no UI + no verdict blocks even with autoInHeadless", async () => {
  const h = makeHarness(
    { mode: "auto", autoInHeadless: true },
    { hasUI: false, analyzeResult: null },
  );
  const r = await run(BashToolGate, h, { command: "git push -f origin feature" });
  assert.equal(r.isError, true);
  assert.deepEqual(r.details, { blocked: true, reason: "no-verdict" });
  assert.match(r.content[0].text, /no usable model verdict/i);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 0);
});

test("bash: analysis failure is a no-verdict, never an auto-allow", async () => {
  const h = makeHarness({ mode: "auto" }, { analyzeThrows: true });
  const r = await run(BashToolGate, h, { command: "git push -f origin feature" });
  assert.equal(r.isError, true);
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 0);
  assert.match(h.calls.selectBodies[0], /no usable model verdict/);
});

test("bash: auto mode with llmAnalysis disabled asks the user", async () => {
  const h = makeHarness({ mode: "auto", llmAnalysis: false });
  h.selectResult = "Allow for this session";
  const r = await run(BashToolGate, h, { command: "git push -f origin feature" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 0);
  assert.equal(h.calls.delegate, 1);
  assert.match(h.calls.selectBodies[0], /model analysis is disabled/);
});

test("bash: a protected branch label still permits a valid model verdict", async () => {
  const h = makeHarness({ mode: "auto" });
  const r = await run(BashToolGate, h, { command: "git push --force origin main" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 1);
  assert.equal(h.calls.delegate, 1);
});

test("bash: branch deletes need review, including plain -d", async () => {
  for (const command of [
    "git branch -d merged-feature",
    "git branch --delet merged-feature",
    // Command-local upstream config can make -d discard unmerged commits.
    "git -c branch.feature.remote=. -c branch.feature.merge=refs/heads/feature branch -d feature",
  ]) {
    const h = makeHarness();
    h.selectResult = "Allow for this session";
    const r = await run(BashToolGate, h, { command });
    assert.equal(r.content[0].text, "native-run", command);
    assert.equal(h.calls.analyze, 1, command);
    assert.match(h.selectTitle ?? "", /git branch -d\/-D \(delete local branch\)/, command);
  }
});

test("bash: forced branch deletes keep review", async () => {
  for (const command of [
    "git branch -D merged-feature",
    "git branch -df merged-feature",
    "git branch -f -d merged-feature",
    // Git accepts unique long-option abbreviations; they still force a delete.
    "git branch --delete --forc merged-feature",
    "git branch --delet --forc merged-feature",
  ]) {
    const h = makeHarness();
    h.selectResult = "Allow for this session";
    const r = await run(BashToolGate, h, { command });
    assert.equal(r.content[0].text, "native-run", command);
    assert.equal(h.calls.analyze, 1, command);
    assert.match(h.selectTitle ?? "", /git branch -d\/-D \(delete local branch\)/, command);
  }
});

test("bash: remote-tracking branch delete keeps review under an accurate label", async () => {
  for (const command of ["git branch -r -d origin/feature", "git branch --remot -d origin/feature"]) {
    const h = makeHarness();
    h.selectResult = "Allow for this session";
    const r = await run(BashToolGate, h, { command });
    assert.equal(r.content[0].text, "native-run", command);
    assert.equal(h.calls.analyze, 1, command);
    assert.match(h.selectTitle ?? "", /delete remote-tracking branch/, command);
    assert.doesNotMatch(h.selectTitle ?? "", /force delete/, command);
  }
});

test("bash: rmdir root requires confirmation while ordinary targets pass", async () => {
  const root = makeHarness();
  root.selectResult = "Allow for this session";
  const allowed = await run(BashToolGate, root, { command: "rmdir /" });
  assert.equal(allowed.content[0].text, "native-run");
  assert.match(root.selectTitle ?? "", /Recursive force delete/);
  assert.equal(root.calls.delegate, 1);

  const denied = makeHarness();
  const blocked = await run(BashToolGate, denied, { command: "rmdir /" });
  assert.equal(blocked.isError, true);
  assert.equal(denied.calls.delegate, 0);

  const ordinary = makeHarness();
  const r = await run(BashToolGate, ordinary, { command: "rmdir /var/empty" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(ordinary.calls.analyze, 0);
  assert.equal(ordinary.calls.delegate, 1);
});

test("bash: abort after analysis returns aborted, no dialog", async () => {
  const h = makeHarness();
  const r = await run(BashToolGate, h, { command: "git push -f" }, AbortSignal.abort());
  assert.equal(r.content[0].text, "(aborted)");
  assert.deepEqual(r.details, { aborted: true });
  assert.equal(h.calls.delegate, 0);
  assert.equal(h.selectChoices, null);
});

test("bash: abort while the dialog is open neither executes nor remembers", async () => {
  for (const choice of ["Allow for this session", "Always allow"]) {
    const h = makeHarness();
    const controller = new AbortController();
    // The host cancels the call while the prompt is pending; the dialog still
    // resolves with an allow because cancellation and clicking race.
    h.ctx.ui.select = async () => {
      controller.abort();
      return choice;
    };
    const r = await run(BashToolGate, h, { command: "git push -f" }, controller.signal);
    assert.equal(r.content[0].text, "(aborted)", choice);
    assert.deepEqual(r.details, { aborted: true }, choice);
    assert.equal(h.calls.analyze, 1, choice);
    assert.equal(h.calls.delegate, 0, choice);
    assert.equal(h.calls.session.length, 0, choice);
    assert.equal(h.calls.permanent.length, 0, choice);
  }
});

test("allow once delegates the current call without granting access to a repeat", async () => {
  for (const response of ["Allow once", 0]) {
    const h = makeHarness();
    const params = { command: "git push -f" };
    h.selectResult = response;
    await run(BashToolGate, h, params);
    assert.equal(h.calls.delegate, 1);
    assert.deepEqual(h.calls.session, []);
    assert.deepEqual(h.calls.permanent, []);
    h.selectResult = "Deny";
    const second = await run(BashToolGate, h, params);
    assert.equal(second.isError, true);
    assert.equal(h.calls.delegate, 1);
    assert.equal(h.calls.selectBodies.length, 2);
  }
});

test("an in-flight review uses the stricter mode when the operator changes it", async () => {
  for (const mode of ["auto", "interactive"] as const) {
    const h = makeHarness({ mode });
    h.deps.modelInvoker.analyze = async () => {
      h.deps.config.mode = mode === "auto" ? "interactive" : "auto";
      return { risk: "low", recommend: "allow" };
    };
    h.selectResult = "Deny";
    await run(BashToolGate, h, { command: "git push -f origin main" });
    assert.equal(h.calls.selectBodies.length, 1);
    assert.equal(h.calls.delegate, 0);
  }
});

test("a pending automatic approval stops when interactive mode needs an unavailable UI", async () => {
  const h = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  h.deps.modelInvoker.analyze = async () => {
    h.deps.config.mode = "interactive";
    return { risk: "low", recommend: "allow" };
  };
  const result = await run(BashToolGate, h, { command: "git push -f origin main" });
  assert.deepEqual(result.details, { blocked: true, reason: "no-ui" });
  assert.equal(h.calls.delegate, 0);
});

test("a session changing during the dialog invalidates the answer before it is remembered", async () => {
  const h = makeHarness();
  let id = "first";
  h.ctx.sessionManager = { getSessionId: () => id };
  h.ctx.ui.select = async () => {
    id = "second";
    return h.deps.t.permanentAllow;
  };
  const result = await run(BashToolGate, h, { command: "git push -f origin main" });
  assert.deepEqual(result.details, { aborted: true });
  assert.equal(h.calls.delegate, 0);
  assert.deepEqual(h.calls.permanent, []);
});

test("auto-only consults the model only when its verdict can decide the operation", async () => {
  for (const mode of ["interactive", "auto"] as const) {
    for (const hasUI of [true, false]) {
      for (const autoInHeadless of [true, false]) {
        for (const critical of [true, false]) {
          const h = makeHarness({ mode, llmAnalysis: "auto-only", autoInHeadless }, { hasUI });
          const command = critical ? "sudo id" : "git push -f origin feature";
          let reads = 0;
          h.deps.contextGatherer.gather = () => ++reads;
          await run(BashToolGate, h, { command });
          const consult = mode === "auto" && !critical && (hasUI || autoInHeadless);
          const scenario = JSON.stringify({ mode, hasUI, autoInHeadless, critical });
          assert.equal(h.calls.analyze, Number(consult), scenario);
          assert.equal(reads, Number(consult), scenario);
          assert.equal(h.calls.delegate, Number(consult), scenario);
          assert.equal(h.calls.selectBodies.length, Number(hasUI && !consult), scenario);
          if (hasUI && !consult) assert.match(h.calls.selectBodies[0], /analysis is disabled/);
        }
      }
    }
  }
});

test("auto-only preserves missing verdict and denial escalation", async () => {
  for (const analyzeResult of [null, { risk: "high", recommend: "deny" }]) {
    const h = makeHarness({ mode: "auto", llmAnalysis: "auto-only", autoAskOnDeny: true }, { analyzeResult });
    await run(BashToolGate, h, { command: "git push -f origin main" });
    assert.equal(h.calls.analyze, 1);
    assert.equal(h.calls.delegate, 0);
    assert.equal(h.calls.selectBodies.length, 1);
    assert.match(h.calls.selectBodies[0], analyzeResult ? /Auto mode would block/ : /no usable model verdict/);
  }
});
