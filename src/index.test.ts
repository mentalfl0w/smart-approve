import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import smartApprove from "./index";
import { detectLang, getI18n } from "./i18n";
import type { ExtensionCtx } from "./types";
import {
  isTestCallEvent, isBlocked, makeContext, makeHost, builtin, withTemporaryHome,
  runOmpToolCallHandlers, runPiToolCallHandlers, type TestHandler,
} from "./testing/host";

test("OMP native wrappers preserve schemas, rewritten Eval input, proc guards, and results", async () => {
  await withTemporaryHome(async (home) => {
    const bashSchema = { native: "bash", fields: ["command", "timeout", "cwd", "pty", "async", "name", "ready"] };
    const evalSchema = { native: "eval", languages: ["py", "js"] };
    const host = makeHost([
      builtin("bash", bashSchema),
      builtin("eval", evalSchema),
      builtin("write", { native: "write" }),
      builtin("edit", { native: "edit" }),
    ]);
    let rewrittenCode = 'await Bun.$`rm -rf /`';
    host.handlers.get("tool_call")!.unshift(async (event) => {
      if (!isTestCallEvent(event) || event.toolName !== "eval") return;
      return { input: { ...event.input, code: rewrittenCode, title: "rewritten" } };
    });

    smartApprove(host.api);
    assert.equal(host.registered.length, 0);
    const ctx = makeContext(host.delegated, host.notices);
    await host.initialize(ctx);
    assert.deepEqual(host.registered.map((tool) => tool.name), ["bash", "eval"]);
    assert.strictEqual(host.registered[0].parameters, bashSchema);
    assert.strictEqual(host.registered[1].parameters, evalSchema);
    assert.match(host.registered[0].description, /Native bash instructions/);
    assert.match(host.registered[1].description, /Native eval instructions/);
    assert.match(host.registered[1].description, /omp-task-group-pool-proc-cancel:v1/);
    assert.doesNotMatch(host.registered[0].description, /omp-task-group-pool-proc-cancel:v1/);
    assert.equal(host.registered.some((tool) => tool.name === "hub"), false);
    const bashTool = host.registered.find((tool) => tool.name === "bash")!;
    const serviceParams = {
      command: "bash",
      name: "smart-approve-shell",
      pty: true,
      ready: { log: "ready" },
    };
    const serviceResult = await bashTool.execute("service", serviceParams, undefined, undefined, ctx);
    assert.equal(serviceResult.content[0].text, "native result");
    assert.deepEqual(host.delegated[0], serviceParams);

    const safeBashParams = { command: "bun run dev", async: true, timeout: 0, pty: false };
    const safeBashResult = await bashTool.execute("background", safeBashParams, undefined, undefined, ctx);
    assert.equal(safeBashResult.content[0].text, "native result");
    assert.deepEqual(host.delegated[1], safeBashParams);

    fs.mkdirSync(path.join(home, ".aws"), { recursive: true });
    fs.symlinkSync(path.join(home, ".aws"), path.join(home, "aws-link"), "dir");
    fs.symlinkSync("/etc", path.join(home, "etc-link"), "dir");

    const callHandler = host.handlers.get("tool_call")!.at(-1)!;
    const dangerousInput = await callHandler(
      { toolName: "write", input: { path: "proc://smart-approve-shell", content: "rm -rf /" } },
      ctx,
    );
    assert.equal(isBlocked(dangerousInput), true);
    const ordinaryInput = await callHandler(
      { toolName: "write", input: { path: "proc://smart-approve-shell", content: "echo ok" } },
      ctx,
    );
    assert.equal(ordinaryInput, undefined);

    // Public proc routing is by project + name; another session targeting the
    // same service must not become an untracked bypass.
    const otherSessionCtx = makeContext(host.delegated, host.notices, false, "other-session");
    const crossSessionDangerous = await callHandler(
      { toolName: "write", input: { path: "proc://smart-approve-shell", content: "rm -rf /" } },
      otherSessionCtx,
    );
    assert.equal(isBlocked(crossSessionDangerous), true);

    const protectedWrite = await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      ctx,
    );
    assert.equal(isBlocked(protectedWrite), true);
    const systemWrite = await callHandler(
      { toolName: "write", input: { path: "/etc/passwd", content: "malicious" } },
      ctx,
    );
    assert.equal(isBlocked(systemWrite), true);
    const sudoersDirectoryWrite = await callHandler(
      { toolName: "write", input: { path: "/etc/sudoers.d/agent", content: "malicious" } },
      ctx,
    );
    assert.equal(isBlocked(sudoersDirectoryWrite), true);
    const systemSymlinkParentWrite = await callHandler(
      { toolName: "write", input: { path: path.join(home, "etc-link", "passwd.new"), content: "malicious" } },
      ctx,
    );
    assert.equal(isBlocked(systemSymlinkParentWrite), true);
    const protectedSymlinkParentWrite = await callHandler(
      { toolName: "write", input: { path: path.join(home, "aws-link", "credentials"), content: "secret" } },
      ctx,
    );
    assert.equal(isBlocked(protectedSymlinkParentWrite), true);
    const rawDeviceWrite = await callHandler(
      { toolName: "edit", input: { path: "/dev/nvme0n1", content: "malicious" } },
      ctx,
    );
    assert.equal(isBlocked(rawDeviceWrite), true);

    fs.symlinkSync("/etc/passwd", path.join(home, "passwd-alias"));
    const sensitiveAlias = await callHandler(
      { toolName: "write", input: { path: path.join(home, "passwd-alias"), content: "malicious" } },
      ctx,
    );
    assert.equal(isBlocked(sensitiveAlias), true);
    const protectedPatch = await callHandler(
      {
        toolName: "apply_patch",
        input: { input: "*** Begin Patch\n*** Update File: .env\n@@\n+secret\n*** End Patch" },
      },
      ctx,
    );
    assert.equal(isBlocked(protectedPatch), true);
    const protectedAstEdit = await callHandler(
      { toolName: "ast_edit", input: { paths: [".env"], ops: [{ pat: "old", out: "new" }] } },
      ctx,
    );
    assert.equal(isBlocked(protectedAstEdit), true);

    const protectedRename = await callHandler(
      {
        toolName: "edit",
        input: {
          path: "notes.md",
          edits: [{ op: "update", rename: ".env", diff: "*** Begin Patch\n*** End Patch" }],
        },
      },
      ctx,
    );
    assert.equal(isBlocked(protectedRename), true);

    const hubCall = await callHandler({ toolName: "hub", input: { op: "start" } }, ctx);
    assert.equal(hubCall, undefined);

    const evalTool = host.registered.find((tool) => tool.name === "eval")!;
    const original = { language: "js", code: "1 + 1", timeout: 20, reset: false };
    const rewritten = await runOmpToolCallHandlers(
      host.handlers.get("tool_call")!,
      "eval",
      original,
      ctx,
    );
    if (rewritten.kind === "blocked") throw new Error(rewritten.reason);
    const blockedEval = await evalTool.execute("eval-danger", rewritten.input, undefined, undefined, ctx);
    assert.equal(blockedEval.isError, true);
    assert.equal(host.delegated.length, 2);

    rewrittenCode = "const answer = 42";
    const safeRewrite = await runOmpToolCallHandlers(
      host.handlers.get("tool_call")!,
      "eval",
      original,
      ctx,
    );
    if (safeRewrite.kind === "blocked") throw new Error(safeRewrite.reason);
    const evalResult = await evalTool.execute("eval-safe", safeRewrite.input, undefined, undefined, ctx);
    assert.equal(evalResult.content[0].text, "native result");
    assert.deepEqual(host.delegated[2], {
      language: "js",
      code: "const answer = 42",
      timeout: 20,
      reset: false,
      title: "rewritten",
    });
    assert.equal(host.delegated.length, 3);

    const statusCommand = host.commands.get("smart-approve")!;
    await statusCommand.handler("status", ctx);
    assert.match(host.notices.at(-1) ?? "", /coverage: bash=true eval=true proc-input=tracked protected-paths=direct-tools\n/);
    assert.match(host.notices.at(-1) ?? "", /eval-scope: current cell only/);
    assert.doesNotMatch(host.notices.at(-1) ?? "", /hub=/i);

    // Session shutdown drops that session's tracked services; a later write
    // must no longer be classified against the dead registration.
    for (const handler of host.handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    const afterShutdown = await callHandler(
      { toolName: "write", input: { path: "proc://smart-approve-shell", content: "rm -rf /" } },
      ctx,
    );
    assert.equal(afterShutdown, undefined);
  });
});

test("Pi uses one pre-execution gate without shadowing native Bash", async () => {
  await withTemporaryHome(async () => {
    let rewriteCommand = "rm -rf /";
    const mutator: TestHandler = async (event) => {
      if (isTestCallEvent(event) && event.toolName === "bash") event.input.command = rewriteCommand;
    };
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("write", { native: "write" }),
      builtin("edit", { native: "edit" }),
    ], [mutator]);
    smartApprove(host.api);
    assert.equal(host.registered.length, 0);
    const ctx = makeContext(host.delegated, host.notices);
    await host.initialize(ctx);
    const handlers = host.handlers.get("tool_call")!;
    const blocked = await runPiToolCallHandlers(handlers, { toolName: "bash", input: { command: "ls" } }, ctx);
    assert.equal(isBlocked(blocked), true);

    rewriteCommand = "echo safe";
    const allowed = await runPiToolCallHandlers(handlers, { toolName: "bash", input: { command: "rm -rf /" } }, ctx);
    assert.equal(allowed, undefined);
    assert.equal(host.delegated.length, 0);
  });
});

test("OMP reports shell-only proc input when Eval coverage is disabled", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "smart-approve.json"),
      JSON.stringify({ coverage: { eval: false }, protectedPaths: [] }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.delegated, host.notices);
    await host.initialize(ctx);
    assert.deepEqual(host.registered.map((tool) => tool.name), ["bash"]);
    await host.commands.get("smart-approve")!.handler("status", ctx);
    assert.match(host.notices.at(-1) ?? "", /coverage: bash=true eval=false proc-input=shell-only protected-paths=direct-tools\n/);
  });
});

test("OMP does not report tracked proc input without a stable session id", async () => {
  await withTemporaryHome(async () => {
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.delegated, host.notices, false, null);
    await host.initialize(ctx);
    await host.commands.get("smart-approve")!.handler("status", ctx);
    assert.match(host.notices.at(-1) ?? "", /coverage: bash=true eval=true proc-input=false protected-paths=direct-tools\n/);
  });
});

test("OMP reports shell-only proc input when native wrappers are incomplete", async () => {
  await withTemporaryHome(async () => {
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.delegated, host.notices);
    await host.initialize(ctx);
    await host.commands.get("smart-approve")!.handler("status", ctx);
    assert.match(host.notices.at(-1) ?? "", /coverage: bash=true eval=false proc-input=shell-only protected-paths=direct-tools\n/);
  });
});

test("protected path reviews honor a remembered session choice", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "smart-approve.json"),
      JSON.stringify({ llmAnalysis: false, rememberDecisions: true }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.delegated, host.notices, true);
    await host.initialize(ctx);
    let selectCalls = 0;
    const select = ctx.ui.select!;
    ctx.ui.select = async (title: string, choices: string[]) => {
      selectCalls += 1;
      return select(title, choices);
    };
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;

    const first = await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      ctx,
    );
    assert.equal(first, undefined);
    assert.equal(selectCalls, 1);

    // The same tool + target is now remembered for the session.
    const second = await callHandler(
      { toolName: "write", input: { path: ".env", content: "another secret" } },
      ctx,
    );
    assert.equal(second, undefined);
    assert.equal(selectCalls, 1);
  });
});

test("system-sensitive file writes always require a user decision", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "smart-approve.json"),
      JSON.stringify({ mode: "auto", autoInHeadless: true, llmAnalysis: false }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const uiCtx = makeContext(host.delegated, host.notices, true);
    await host.initialize(uiCtx);
    const selectTitles: string[] = [];
    const select = uiCtx.ui.select!;
    uiCtx.ui.select = async (title: string, choices: string[]) => {
      selectTitles.push(title);
      return select(title, choices);
    };
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;
    const t = getI18n(detectLang());

    // Auto mode does not auto-decide a critical write; the user does.
    const reviewed = await callHandler(
      { toolName: "write", input: { path: "/etc/passwd", content: "malicious" } },
      uiCtx,
    );
    assert.equal(reviewed, undefined);
    assert.equal(selectTitles.length, 1);
    assert.match(selectTitles[0], /system-sensitive|系统敏感/i);
    assert.ok(selectTitles[0].includes(t.requiresUserDecisionNote));

    // No UI means nobody can confirm, so even autoInHeadless blocks.
    const headlessCtx = makeContext(
      host.delegated,
      host.notices,
      false,
      "headless-session",
      "/work/other",
    );
    const blocked = await callHandler(
      { toolName: "write", input: { path: "/etc/passwd", content: "malicious" } },
      headlessCtx,
    );
    if (!isBlocked(blocked)) assert.fail("expected a system-sensitive write to block headless");
    assert.ok(
      blocked.reason.includes("no UI") || blocked.reason.includes("没有可确认"),
      blocked.reason,
    );
  });
});

test("auto mode protected-path review asks with UI and blocks without UI", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "smart-approve.json"),
      JSON.stringify({ mode: "auto", autoInHeadless: false, llmAnalysis: false }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const uiCtx = makeContext(host.delegated, host.notices, true);
    await host.initialize(uiCtx);
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;

    // No model verdict + UI: the user decides (select grants session access).
    const reviewed = await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      uiCtx,
    );
    assert.equal(reviewed, undefined);

    // Use a different cwd so the UI session's remembered decision does not
    // mask the headless no-UI policy in this shared allow-list instance.
    const headlessCtx = makeContext(
      host.delegated,
      host.notices,
      false,
      "headless-session",
      "/work/other",
    );
    const blocked = await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      headlessCtx,
    );
    if (!isBlocked(blocked)) assert.fail("expected headless protected-path write to be blocked");
    assert.match(blocked.reason, /no UI|需要审查/);
  });
});

test("auto mode protected-path review blocks headless when no verdict exists", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "smart-approve.json"),
      JSON.stringify({ mode: "auto", autoInHeadless: true, llmAnalysis: false, shareProtectedContent: true }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.delegated, host.notices, false);
    await host.initialize(ctx);
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;

    const blocked = await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      ctx,
    );
    if (!isBlocked(blocked)) assert.fail("expected headless protected-path write to be blocked");
    assert.match(blocked.reason, /no usable model verdict|没有给出有效判断/i);
  });
});

test("explicit autoFallback config shows a migration warning", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "smart-approve.json"),
      JSON.stringify({ autoFallback: "regex" }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.delegated, host.notices);
    await host.initialize(ctx);
    const warning = getI18n(detectLang()).autoFallbackDeprecated;
    assert.ok(host.notices.includes(warning), host.notices.join("\n"));
  });
});

test("default config does not show the autoFallback migration warning", async () => {
  await withTemporaryHome(async () => {
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.delegated, host.notices);
    await host.initialize(ctx);
    assert.ok(!host.notices.some((notice) => notice.includes("autoFallback")), host.notices.join("\n"));
  });
});

test("OMP tracks proc cwd changes so later relative protected writes are gated", async () => {
  await withTemporaryHome(async () => {
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "smart-approve-proc-cwd-"));
    const awsDir = path.join(workspace, ".aws");
    fs.mkdirSync(awsDir);
    const ctx = makeContext(host.delegated, host.notices, false, "test-session", workspace);
    await host.initialize(ctx);

    const bashTool = host.registered.find((tool) => tool.name === "bash")!;
    const toolCall = host.handlers.get("tool_call")!.at(-1)!;
    const toolResult = host.handlers.get("tool_result")!.at(-1)!;

    await bashTool.execute(
      "shell",
      { command: "bash", name: "shell-cwd", pty: true },
      undefined,
      undefined,
      ctx,
    );
    const shellChange = "ln -s /etc link && cd link";
    // The missing `link` target is confirmation-worthy at gate time; simulate
    // an approved execution that creates the symlink and changes cwd.
    fs.symlinkSync("/etc", path.join(workspace, "link"), "dir");
    await toolResult(
      {
        toolName: "write",
        input: { path: "proc://shell-cwd", content: shellChange },
        isError: false,
      },
      ctx,
    );
    const shellBlocked = await toolCall(
      { toolName: "write", input: { path: "proc://shell-cwd", content: "cat passwd" } },
      ctx,
    );
    assert.equal(isBlocked(shellBlocked), true);

    await bashTool.execute(
      "dynamic-shell",
      { command: "bash", name: "dynamic-shell", pty: true },
      undefined,
      undefined,
      ctx,
    );
    await toolResult(
      {
        toolName: "write",
        input: { path: "proc://dynamic-shell", content: 'cd "$WORKING_DIR"' },
        isError: false,
      },
      ctx,
    );
    const unresolvedCwdBlocked = await toolCall(
      { toolName: "write", input: { path: "proc://dynamic-shell", content: "echo ok" } },
      ctx,
    );
    assert.equal(isBlocked(unresolvedCwdBlocked), true);

    await bashTool.execute(
      "chain-shell",
      { command: "bash", name: "chain-shell", pty: true },
      undefined,
      undefined,
      ctx,
    );
    const canonicalWorkspace = fs.realpathSync(workspace);
    const upToRoot = path.relative(canonicalWorkspace, "/") || ".";
    const chainBlocked = await toolCall(
      {
        toolName: "write",
        input: {
          path: "proc://chain-shell",
          content: `true && cd ${upToRoot} && cd etc && touch marker`,
        },
      },
      ctx,
    );
    if (!isBlocked(chainBlocked)) assert.fail("expected chained cd to reach a sensitive directory");

    const missingThenAbsolute = await toolCall(
      {
        toolName: "write",
        input: {
          path: "proc://chain-shell",
          content: "cd missing; cd /etc; touch marker",
        },
      },
      ctx,
    );
    if (!isBlocked(missingThenAbsolute)) {
      assert.fail("expected absolute cd after a missing target to be checked");
    }

    await bashTool.execute(
      "python",
      { command: "python3", name: "python-cwd", pty: true },
      undefined,
      undefined,
      ctx,
    );
    const chdirCode = `import os\nos.chdir(${JSON.stringify(awsDir)})`;
    assert.equal(
      await toolCall(
        { toolName: "write", input: { path: "proc://python-cwd", content: chdirCode } },
        ctx,
      ),
      undefined,
    );
    await toolResult(
      {
        toolName: "write",
        input: { path: "proc://python-cwd", content: chdirCode },
        isError: false,
      },
      ctx,
    );
    const pythonBlocked = await toolCall(
      {
        toolName: "write",
        input: { path: "proc://python-cwd", content: "open('credentials', 'w')" },
      },
      ctx,
    );
    assert.equal(isBlocked(pythonBlocked), true);

    for (const handler of host.handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    fs.rmSync(workspace, { recursive: true, force: true });
  });
});

test("OMP retains detached service classification after owner-session shutdown", async () => {
  await withTemporaryHome(async () => {
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const owner = makeContext(host.delegated, host.notices, false, "owner-session");
    await host.initialize(owner);

    const bashTool = host.registered.find((tool) => tool.name === "bash")!;
    const serviceParams = { command: "bash", name: "detached-shell", pty: true };
    const serviceResult = await bashTool.execute("service", serviceParams, undefined, undefined, owner);
    assert.equal(serviceResult.content[0].text, "native result");

    const toolCall = host.handlers.get("tool_call")!.at(-1)!;
    const toolResult = host.handlers.get("tool_result")!.at(-1)!;
    const dangerousWrite = (ctx: ExtensionCtx) => toolCall(
      { toolName: "write", input: { path: "proc://detached-shell", content: "rm -rf /" } },
      ctx,
    );

    assert.equal(isBlocked(await dangerousWrite(owner)), true);
    await toolResult(
      {
        toolName: "write",
        input: { path: "proc://detached-shell/mode", content: "detached" },
        isError: false,
      },
      owner,
    );

    for (const handler of host.handlers.get("session_shutdown") ?? []) await handler({}, owner);
    const other = makeContext(host.delegated, host.notices, false, "other-session");
    assert.equal(isBlocked(await dangerousWrite(other)), true);

    // Returning it to session lifetime lets the writing session clean it up.
    await toolResult(
      {
        toolName: "write",
        input: { path: "proc://detached-shell/mode", content: "session" },
        isError: false,
      },
      other,
    );
    for (const handler of host.handlers.get("session_shutdown") ?? []) await handler({}, other);
    assert.equal(await dangerousWrite(other), undefined);
  });
});

test("session switch resets volatile grants, status and unfinished confirmations", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(path.join(home, ".omp/agent/smart-approve.json"),
      JSON.stringify({ llmAnalysis: false, rememberDecisions: true, mode: "interactive" }));
    const host = makeHost([builtin("bash", {}), builtin("eval", {}), builtin("write", {})]);
    smartApprove(host.api);
    let id = "one";
    const ctx = makeContext(host.delegated, host.notices, true);
    ctx.sessionManager = { getSessionId: () => id };
    let status: string | undefined;
    ctx.ui.setStatus = (key, text) => { if (key === "smart-approve-mode") status = text; };
    await host.initialize(ctx);
    const write = (file: string) => host.handlers.get("tool_call")!.at(-1)!(
      { toolName: "write", input: { path: file, content: "fixture" } }, ctx,
    );
    const switchTo = async (next: string, reason: string) => {
      id = next;
      for (const handler of host.handlers.get("session_switch") ?? []) await handler({ reason }, ctx);
    };
    assert.equal(await write(".env"), undefined);
    const dialog = Promise.withResolvers<string>();
    const opened = Promise.withResolvers<string>();
    ctx.ui.select = async (_, choices) => {
      opened.resolve(choices.find(label => label === getI18n(detectLang()).sessionAllow)!);
      return dialog.promise;
    };
    const late = write(".env.local");
    const choice = await opened.promise;
    await host.commands.get("smart-approve")!.handler("off", ctx);
    assert.equal(status, "off");
    await switchTo("two", "new");
    assert.equal(status, "interactive");
    // Even a host that ignores the signal cannot keep the call pending.
    assert.ok(isBlocked(await late));
    dialog.resolve(choice);
    ctx.ui.select = async () => undefined;
    assert.ok(isBlocked(await write(".env")));
    assert.ok(isBlocked(await write(".env.local")));
    await switchTo("three", "fork");
    await switchTo("one", "resume");
    assert.ok(isBlocked(await write(".env")));
  });
});

test("host profile owns the config even with both hosts installed", async () => {
  await withTemporaryHome(async (home) => {
    const saved = process.env.PI_CODING_AGENT_DIR;
    const piDir = path.join(home, "custom-pi");
    const ompDir = path.join(home, "custom-omp");
    try {
      process.env.PI_CODING_AGENT_DIR = piDir;
      for (const dir of [piDir, ompDir, path.join(home, ".pi/agent")]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(home, ".omp/agent/smart-approve.json"), '{"enabled":false}');
      for (const dir of [piDir, ompDir]) {
        const host = makeHost([builtin("write", {})]);
        if (dir === ompDir) host.api.pi = { getAgentDir: () => dir };
        else host.api.zod = undefined;
        smartApprove(host.api);
        const ctx = makeContext(host.delegated, host.notices);
        await host.initialize(ctx);
        assert.ok(isBlocked(await host.handlers.get("tool_call")!.at(-1)!(
          { toolName: "write", input: { path: ".env" } }, ctx,
        )));
        ctx.hasUI = true;
        ctx.ui.confirm = async () => true;
        await host.commands.get("smart-approve")!.handler("off --persist", ctx);
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "smart-approve.json"), "utf8")).enabled, false);
      }
    } finally {
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = saved;
    }
  });
});
