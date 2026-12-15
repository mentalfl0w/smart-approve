/**
 * ToolGate template-method branch matrix, exercised through the real
 * BashToolGate and EvalToolGate classes with stubbed collaborators.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionCtx, AgentToolResult, HostToolInfo, RiskAnalysis } from "./types.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getI18n } from "./i18n.ts";
import type { Lang } from "./i18n.ts";
import { AutoDecisionPolicy } from "./policy.ts";
import { ConfigStore, type SmartApproveConfig } from "./config.ts";
import { BashToolGate, UNRESOLVED_CWD } from "./bash-tool.ts";
import { EvalToolGate } from "./eval-tool.ts";
import type { GateDeps, ToolGate } from "./gate.ts";

function makeConfig(overrides: Partial<SmartApproveConfig> = {}): SmartApproveConfig {
  return {
    enabled: true,
    mode: "interactive",
    autoBlockRisk: "high",
    autoAskOnDeny: false,
    autoFallback: "regex",
    autoInHeadless: false,
    coverage: { eval: true },
    protectedPaths: [],
    llmAnalysis: true,
    rememberDecisions: true,
    contextMaxChars: 3000,
    analysisTimeoutMs: 30_000,
    rpcIdleTimeoutMs: 600_000,
    model: "@tiny",
    ...overrides,
  };
}

interface Calls {
  delegate: number;
  analyze: number;
  notify: string[];
  session: string[];
  permanent: string[];
  confirmBodies: string[];
  selectBodies: string[];
}

interface Harness {
  deps: GateDeps;
  ctx: ExtensionCtx;
  calls: Calls;
  confirmResult: boolean;
  selectResult: string | number | undefined;
  selectChoices: string[][] | null;
  selectTitle: string | null;
}

interface HarnessOptions {
  hasUI?: boolean;
  isAllowed?: boolean;
  analyzeResult?: RiskAnalysis | null;
  analyzeThrows?: boolean;
  hostTools?: readonly HostToolInfo[];
}

function makeHarness(
  configOverrides: Partial<SmartApproveConfig> = {},
  opts: HarnessOptions = {},
): Harness {
  const config = makeConfig(configOverrides);
  const calls: Calls = {
    delegate: 0,
    analyze: 0,
    notify: [],
    session: [],
    permanent: [],
    confirmBodies: [],
    selectBodies: [],
  };
  const remembered = new Set<string>();
  const keyOf = (tool: string, key: string, cwd: string): string => `${tool}:${key}:${cwd}`;
  const harness: Harness = {
    deps: {
      config,
      allowList: {
        isAllowed: (tool: string, key: string, cwd: string) =>
          opts.isAllowed === true || remembered.has(keyOf(tool, key, cwd)),
        rememberSession: (tool: string, key: string, cwd: string) => {
          remembered.add(keyOf(tool, key, cwd));
          calls.session.push(`${tool}:${key}:${cwd}`);
        },
        rememberPermanent: (tool: string, key: string, cwd: string) => {
          remembered.add(keyOf(tool, key, cwd));
          calls.permanent.push(`${tool}:${key}:${cwd}`);
        },
      },
      contextGatherer: {
        gather: () => ({ firstUser: null, recentAssistant: [] }),
        format: () => "",
      },
      modelInvoker: {
        analyze: async (): Promise<RiskAnalysis | null> => {
          calls.analyze += 1;
          if (opts.analyzeThrows) throw new Error("model unavailable");
          return opts.analyzeResult === undefined
            ? { risk: "low", recommend: "allow" }
            : opts.analyzeResult;
        },
      },
      policy: new AutoDecisionPolicy(config),
      logger: { log: () => undefined },
      lang: "en" as Lang,
      t: getI18n("en"),
      protectedPathMatcher: {
        isProtected: (filePath: string) => filePath === ".env" || filePath.endsWith("/.env"),
      },
      hostTools: opts.hostTools ? () => opts.hostTools! : undefined,
    },
    ctx: {
      hasUI: opts.hasUI ?? true,
      cwd: "/work/project",
      ui: {
        confirm: async (title: string, body: string) => {
          calls.confirmBodies.push(title + "\n\n" + body);
          return harness.confirmResult;
        },
        select: async (title: string, choices: string[]) => {
          harness.selectChoices = [choices];
          harness.selectTitle = title;
          calls.selectBodies.push(title);
          return harness.selectResult;
        },
        setStatus: () => undefined,
        notify: (msg: string) => {
          calls.notify.push(msg);
        },
      },
      invokeTool: async () => {
        calls.delegate += 1;
        return { content: [{ type: "text", text: "native-run" }] };
      },
    },
    calls,
    confirmResult: true,
    selectResult: undefined,
    selectChoices: null,
    selectTitle: null,
  };
  return harness;
}

function run(
  gate: new (deps: GateDeps) => ToolGate,
  h: Harness,
  params: unknown,
  signal?: AbortSignal,
): Promise<AgentToolResult> {
  return new gate(h.deps).execute(params, signal, undefined, h.ctx);
}

function blockedLabel(r: AgentToolResult): string {
  const m = r.content[0].text.match(/^Blocked: (.+)\n/);
  assert.ok(m, `no Blocked label in: ${r.content[0].text}`);
  return m[1];
}

function reasonOf(r: AgentToolResult): unknown {
  if (r.details && typeof r.details === "object" && "reason" in r.details) {
    return r.details.reason;
  }
  return undefined;
}

// ── BashToolGate ─────────────────────────────────────────────────────

test("bash: safe command delegates with zero analysis", async () => {
  const h = makeHarness();
  const r = await run(BashToolGate, h, { command: "ls -la" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 0);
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
  assert.match(interactive.calls.confirmBodies[0], /Decision source: model analysis/);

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

test("bash: deny-tier labels do not replace a valid model verdict", async () => {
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

// ── EvalToolGate ─────────────────────────────────────────────────────

test("eval: safe code delegates directly", async () => {
  const h = makeHarness();
  const r = await run(EvalToolGate, h, { language: "js", code: "const x = 1 + 1" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 0);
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
    { analyzeResult: { risk: "high", recommend: "allow" } },
  );
  const denied = await run(EvalToolGate, blocked, { language: "js", code });
  assert.equal(denied.isError, true);
  assert.equal(reasonOf(denied), "auto");
  assert.equal(blocked.calls.analyze, 1);
  assert.equal(blocked.calls.delegate, 0);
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
    { analyzeResult: { risk: "high", recommend: "allow" } },
  );
  const denied = await run(EvalToolGate, blocked, { language: "js", code });
  assert.equal(denied.isError, true);
  assert.equal(reasonOf(denied), "auto");
  assert.equal(blocked.calls.analyze, 1);
  assert.equal(blocked.calls.delegate, 0);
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
  assert.match(h.selectTitle ?? "", /Eval writes a system-sensitive file/);
  assert.equal(h.selectChoices?.[0].length, 2);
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
  assert.equal(interactive.selectChoices?.[0].length, 2);
  assert.match(interactive.calls.selectBodies[0], /Writes a protected file/);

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

test("eval protected writes honor a remembered approval", async () => {
  const h = makeHarness({ mode: "auto" }, { isAllowed: true });
  const r = await run(EvalToolGate, h, {
    language: "js",
    code: 'await write(".env", "secret")',
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.analyze, 0);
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
  assert.match(h.calls.selectBodies[0], /always requires your decision/);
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
  assert.match(h.selectTitle ?? "", /Changes into a sensitive system directory/);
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
  assert.match(shell.calls.selectBodies[0], /Spawns a subprocess or invokes system commands/);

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
  assert.match(systemWrite.selectTitle ?? "", /Eval writes a system-sensitive file/);

  const sensitiveCwd = makeHarness();
  sensitiveCwd.selectResult = "Allow for this session";
  const reviewedCwd = await run(EvalToolGate, sensitiveCwd, {
    language: "py",
    code: "%cd /etc",
  });
  assert.equal(reviewedCwd.content[0].text, "native-run");
  assert.equal(sensitiveCwd.calls.analyze, 1);
  assert.equal(sensitiveCwd.calls.delegate, 1);
  assert.match(sensitiveCwd.selectTitle ?? "", /Changes into a sensitive system directory/);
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
  assert.equal(h.selectChoices?.[0].length, 2);
  assert.match(h.calls.selectBodies[0], /always requires your decision/);

  const headless = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI: false });
  const blocked = await run(EvalToolGate, headless, {
    language: "js",
    code: 'await Bun.$`rm -rf /`',
  });
  assert.equal(blocked.isError, true);
  assert.equal(reasonOf(blocked), "no-ui");
  assert.equal(headless.calls.delegate, 0);
});

test("eval: subprocess code asks via two-choice dialog", async () => {
  const h = makeHarness();
  h.selectResult = "Allow for this session";
  const r = await run(EvalToolGate, h, {
    language: "py",
    code: "import subprocess\nsubprocess.run(['ls'])",
  });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.ok(h.selectChoices, "select was not used");
  assert.equal(h.selectChoices[0].length, 2);
});

test("eval: auto mode AI-allow delegates subprocess code", async () => {
  const h = makeHarness({ mode: "auto" });
  const r = await run(EvalToolGate, h, { language: "js", code: "Bun.spawn(['ls'])" });
  assert.equal(r.content[0].text, "native-run");
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 1);
});
