import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { AllowList } from "./approval/allowlist";
import smartApprove from "./index";
import { detectLang, getI18n } from "./i18n";
import type { ExtensionCtx } from "./types";
import {
  isTestCallEvent, isBlocked, makeContext, makeHost, builtin, withTemporaryHome,
  runPiToolCallHandlers, testBranch, type TestHandler,
} from "./testing/host";

test("direct Bash uses operation consent, Eval keeps constraint review, and legacy rollback remains explicit", async () => {
  for (const consentReview of [undefined, false]) {
    await withTemporaryHome(async (home) => {
      const profile = path.join(home, ".omp", "agent");
      fs.writeFileSync(path.join(profile, "smart-approve.json"), JSON.stringify({
        consentReview, mode: "auto", reviewAll: true, autoAskOnDeny: true, autoInHeadless: true, model: "fixture/reviewer",
      }));
      const cwd = fs.realpathSync(home);
      const bash = { command: "git status" };
      const grants = new AllowList(path.join(profile, "smart-approve-allow.json"));
      assert.ok(grants.rememberPermanent("bash", [bash.command], cwd));
      const host = makeHost([builtin("bash", {}), builtin("eval", {})]);
      smartApprove(host.api);
      const ctx = makeContext(host.notices, true, "explicit-entry", cwd);
      const branch = testBranch();
      branch.append();
      ctx.sessionManager = { ...ctx.sessionManager, ...branch, getBranch: () => [
        { role: "user", content: "Ask before running Git status; evaluating the arithmetic is fine." },
      ] };
      let approvals = 0;
      let authorization = "confirmation_required";
      ctx.ui.approve = async (prompt) => {
        approvals++;
        assert.equal(prompt.session, undefined);
        return "once";
      };
      const observed: { tool: string; choices: string[] }[] = [];
      const model = { provider: "fixture", id: "reviewer", api: "openai-completions", kind: "chat" } as Model<Api>;
      ctx.modelRegistry = {
        find: () => model,
        complete: async (_model, transcript) => {
          const [questions, state] = transcript.messages[0].content.split("\n").slice(0, 2).map(line => JSON.parse(line));
          const choices = Object.keys((questions.ban ?? questions.authorization).criteria);
          observed.push({ tool: state.tool, choices });
          return { role: "assistant", provider: model.provider, model: model.id, stopReason: "stop", content: [
            { type: "text", text: JSON.stringify({
              risk: "low", ...(questions.ban
                ? { ban: authorization === "prohibited" ? "present" : "absent",
                    reserved: authorization === "confirmation_required" ? "pending" : "none", depth: "inspect", effect: "read",
                    summary: "Git status", detail: "Review the operation" }
                : { authorization: choices.includes("confirmation_required") ? authorization : "in_scope" }),
            }) },
          ] };
        },
      };
      await host.initialize(ctx);
      const bashResult = await host.nativeBash.execute("bash", bash, undefined, undefined, ctx);
      assert.equal(bashResult.content[0].text, "native result");
      assert.equal(approvals, 1);
      assert.ok(grants.isAllowed("bash", bash.command, cwd));
      const evalResult = await host.nativeEval.execute("eval", { language: "js", code: "1 + 1" }, undefined, undefined, ctx);
      assert.equal(evalResult.content[0].text, "native result");
      const legacy = ["in_scope", "out_of_scope", "unclear"];
      if (consentReview === false) {
        assert.deepEqual(observed, [
          { tool: "bash", choices: [...legacy, "confirmation_required", "prohibited"] },
          { tool: "eval", choices: legacy },
        ]);
        assert.equal(approvals, 1);
      } else {
        const choices = [...legacy, "confirmation_required", "prohibited"];
        assert.deepEqual(observed, [
          { tool: "bash", choices: ["present", "absent", "uncertain"] },
          { tool: "eval", choices },
        ]);
        assert.equal(approvals, 2);
        authorization = "prohibited";
        const before = host.delegated.length;
        assert.equal((await host.nativeEval.execute("eval-denied", { language: "js", code: "1 + 1" }, undefined, undefined, ctx)).isError, true);
        assert.equal((await host.nativeBash.execute("bash-denied", bash, undefined, undefined, ctx)).isError, true);
        assert.equal(approvals, 2);
        assert.equal(host.delegated.length, before);
        ctx.hasUI = false;
        authorization = "confirmation_required";
        assert.equal((await host.nativeEval.execute("eval-headless", { language: "py", code: "print(1)" }, undefined, undefined, ctx)).isError, true);
        assert.equal(host.delegated.length, before);
        authorization = "in_scope";
        assert.equal((await host.nativeEval.execute("eval-allowed", { language: "py", code: "print(1)" }, undefined, undefined, ctx)).isError, undefined);
        assert.equal(host.delegated.length, before + 1);
        const previous = ctx.sessionManager?.getBranch?.() ?? [];
        branch.append();
        ctx.sessionManager!.getBranch = () => [...previous, {
          role: "user", content: [{ type: "image", data: "opaque fixture" }],
        }];
        assert.equal((await host.nativeEval.execute("eval-with-image", { language: "py", code: "print(1)" }, undefined, undefined, ctx)).isError, true);
        assert.equal(host.delegated.length, before + 1);
      }
      await host.commands.get("smart-approve")!.handler("status", ctx);
      assert.match(host.notices.at(-1) ?? "", consentReview === false ? /consentReview: off \(legacy\)/ : /consentReview: on/);
    });
  }
});

test("a host without branch and queue APIs cannot auto-approve, but can ask once or enforce a prohibition", async () => {
  await withTemporaryHome(async (home) => {
    const profile = path.join(home, ".omp", "agent");
    fs.writeFileSync(path.join(profile, "smart-approve.json"), '{"mode":"auto","reviewAll":true,"model":"fixture/reviewer","autoAskOnDeny":true,"autoInHeadless":true}');
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = profile;
    try {
      const host = makeHost([builtin("eval", {})]);
      delete host.api.zod;
      smartApprove(host.api);
      const ctx = makeContext(host.notices, true, null);
      delete ctx.hasPendingMessages;
      const model = { provider: "fixture", id: "reviewer", api: "openai-completions", kind: "chat" } as Model<Api>;
      let authorization = "in_scope";
      ctx.modelRegistry = {
        find: () => model,
        complete: async () => ({ role: "assistant", provider: model.provider, model: model.id, stopReason: "stop",
          content: [{ type: "text", text: JSON.stringify({ risk: "low", authorization }) }] }),
      };
      let asks = 0;
      ctx.ui.confirm = async () => { asks++; return true; };
      await host.initialize(ctx);
      const args = { language: "js", code: "1 + 1" };
      assert.equal((await host.nativeEval.execute("manual", args, undefined, undefined, ctx)).content[0].text, "native result");
      assert.equal(asks, 1);
      authorization = "prohibited";
      assert.equal((await host.nativeEval.execute("prohibited", args, undefined, undefined, ctx)).isError, true);
      ctx.hasUI = false;
      authorization = "in_scope";
      assert.equal((await host.nativeEval.execute("headless", args, undefined, undefined, ctx)).isError, true);
      assert.equal(asks, 1);
      assert.equal(host.delegated.length, 1);
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });
});

test("OMP keeps native Bash and Eval, checks visible input and tracks services", async () => {
  await withTemporaryHome(async (home) => {
    const bashSchema = { native: "bash", fields: ["command", "timeout", "cwd", "pty", "async", "name", "ready"] };
    const evalSchema = { native: "eval", languages: ["py", "js"] };
    const host = makeHost([
      builtin("bash", bashSchema),
      builtin("eval", evalSchema),
      builtin("write", { native: "write" }),
      builtin("edit", { native: "edit" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices);
    await host.initialize(ctx);
    const bashTool = host.nativeBash;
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
    const otherSessionCtx = makeContext(host.notices, false, "other-session");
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

    const cell = { language: "js", code: "const answer = 42", timeout: 20, reset: false };
    const blockedEval = await host.nativeEval.execute("eval-danger", { ...cell, code: 'await Bun.$`rm -rf /`' }, undefined, undefined, ctx);
    assert.equal(blockedEval.isError, true);
    assert.equal(host.delegated.length, 2);
    const evalResult = await host.nativeEval.execute("eval-safe", cell, undefined, undefined, ctx);
    assert.equal(evalResult.content[0].text, "native result");
    assert.deepEqual(host.delegated[2], cell);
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
    const ctx = makeContext(host.notices);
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
    const ctx = makeContext(host.notices);
    await host.initialize(ctx);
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
    const ctx = makeContext(host.notices, false, null);
    await host.initialize(ctx);
    await host.commands.get("smart-approve")!.handler("status", ctx);
    assert.match(host.notices.at(-1) ?? "", /coverage: bash=true eval=true proc-input=false protected-paths=direct-tools\n/);
  });
});

test("OMP reports shell-only proc input without Eval", async () => {
  await withTemporaryHome(async () => {
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices);
    await host.initialize(ctx);
    await host.commands.get("smart-approve")!.handler("status", ctx);
    assert.match(host.notices.at(-1) ?? "", /coverage: bash=true eval=false proc-input=shell-only protected-paths=direct-tools\n/);
  });
});

test("protected path reviews honor a remembered session choice", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "smart-approve.json"),
      JSON.stringify({ llmAnalysis: false, rememberDecisions: true, protectedPaths: ["review.txt"] }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    const branch = testBranch();
    branch.append();
    const messages = [{ role: "user", content: "Write the protected review file." }];
    ctx.sessionManager = { ...ctx.sessionManager, ...branch, getBranch: () => messages };
    await host.initialize(ctx);
    let selectCalls = 0;
    let confirmCalls = 0;
    ctx.ui.confirm = async () => { confirmCalls++; return false; };
    const select = ctx.ui.select!;
    ctx.ui.select = async (title: string, choices: string[]) => {
      selectCalls += 1;
      return select(title, choices);
    };
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;

    const event = { toolName: "write", toolCallId: "save-path", input: { path: "review.txt", content: "secret" } };
    const first = await callHandler(event, ctx);
    await host.handlers.get("tool_result")![0]({ ...event, isError: false }, ctx);
    assert.equal(first, undefined);
    assert.equal(selectCalls, 1);

    // The same tool + target is now remembered for the session.
    const second = await callHandler(
      { toolName: "write", input: { path: "review.txt", content: "another secret" } },
      ctx,
    );
    assert.equal(second, undefined);
    assert.equal(selectCalls, 1);

    branch.append();
    messages.push({ role: "user", content: "Ask before writing it again." });
    const third = await callHandler(
      { toolName: "write", input: { path: "review.txt", content: "new request" } },
      ctx,
    );
    assert.equal(isBlocked(third), true);
    assert.equal(selectCalls, 1);
    assert.equal(confirmCalls, 1);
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
    const uiCtx = makeContext(host.notices, true);
    await host.initialize(uiCtx);
    const selectTitles: string[] = [];
    uiCtx.ui.confirm = async (title) => {
      selectTitles.push(title);
      return true;
    };
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;

    // Auto mode does not auto-decide a critical write; the user does.
    const reviewed = await callHandler(
      { toolName: "write", input: { path: "/etc/passwd", content: "malicious" } },
      uiCtx,
    );
    assert.equal(reviewed, undefined);
    assert.equal(selectTitles.length, 1);
    assert.match(selectTitles[0], /system-sensitive|系统敏感/i);
    assert.equal(await callHandler(
      { toolName: "write", input: { path: "/etc/passwd", content: "malicious" } },
      uiCtx,
    ), undefined);
    assert.equal(selectTitles.length, 2);

    // No UI means nobody can confirm, so even autoInHeadless blocks.
    const headlessCtx = makeContext(host.notices,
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
    const uiCtx = makeContext(host.notices, true);
    await host.initialize(uiCtx);
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;

    // Built-in sensitive files require a fresh human approval.
    uiCtx.ui.confirm = async () => true;
    const reviewed = await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      uiCtx,
    );
    assert.equal(reviewed, undefined);

    // The earlier confirmation cannot authorize a headless session.
    const headlessCtx = makeContext(host.notices,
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
      JSON.stringify({ mode: "auto", autoInHeadless: true, llmAnalysis: false, shareProtectedContent: true, protectedPaths: ["review.txt"] }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, false);
    await host.initialize(ctx);
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;

    const blocked = await callHandler(
      { toolName: "write", input: { path: "review.txt", content: "secret" } },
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
    const ctx = makeContext(host.notices);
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
    const ctx = makeContext(host.notices);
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
    const ctx = makeContext(host.notices, false, "test-session", workspace);
    await host.initialize(ctx);

    const bashTool = host.nativeBash;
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
    const owner = makeContext(host.notices, false, "owner-session");
    await host.initialize(owner);

    const bashTool = host.nativeBash;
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
    const other = makeContext(host.notices, false, "other-session");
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
      JSON.stringify({ llmAnalysis: false, rememberDecisions: true, mode: "interactive", protectedPaths: ["*.review"] }));
    const host = makeHost([builtin("bash", {}), builtin("eval", {}), builtin("write", {})]);
    smartApprove(host.api);
    let id = "one";
    const ctx = makeContext(host.notices, true);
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
    assert.equal(await write("a.review"), undefined);
    const dialog = Promise.withResolvers<string>();
    const opened = Promise.withResolvers<string>();
    ctx.ui.select = async (_, choices) => {
      opened.resolve(choices.find(label => label === getI18n(detectLang()).sessionAllow)!);
      return dialog.promise;
    };
    const late = write("b.review");
    const choice = await opened.promise;
    await host.commands.get("smart-approve")!.handler("off", ctx);
    assert.equal(status, "off");
    await switchTo("two", "new");
    assert.equal(status, "interactive");
    // Even a host that ignores the signal cannot keep the call pending.
    assert.ok(isBlocked(await late));
    dialog.resolve(choice);
    ctx.ui.select = async () => undefined;
    assert.ok(isBlocked(await write("a.review")));
    assert.ok(isBlocked(await write("b.review")));
    await switchTo("three", "fork");
    await switchTo("one", "resume");
    assert.ok(isBlocked(await write("a.review")));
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
        const ctx = makeContext(host.notices);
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

for (const toolName of ["bash", "eval"]) {
  test(`legacy ${toolName} publishes session consent only after a matching successful result`, () => withTemporaryHome(async home => {
    fs.writeFileSync(path.join(home, ".omp/agent/smart-approve.json"),
      JSON.stringify({ reviewAll: true, llmAnalysis: false, consentReview: false }));
    const host = makeHost([builtin("bash", {}), builtin("eval", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    await host.initialize(ctx);
    let prompts = 0;
    ctx.ui.select = async () => { prompts++; return getI18n(detectLang()).sessionAllow; };
    const call = host.handlers.get("tool_call")![0];
    const result = host.handlers.get("tool_result")![0];
    const event = (toolCallId: string, command = "printf ok") =>
      ({ toolName, toolCallId, input: toolName === "bash" ? { command } : { language: "js", code: JSON.stringify(command) } });
    await call(event("rejected"), ctx);
    await call(event("failed"), ctx);
    await result({ ...event("failed"), isError: true }, ctx);
    await call(event("changed"), ctx);
    await result({ ...event("changed", "printf different"), isError: false }, ctx);
    await call(event("expired"), ctx);
    await host.handlers.get("turn_end")![0]({}, ctx);
    await result({ ...event("expired"), isError: false }, ctx);
    await call(event("ok"), ctx);
    assert.equal(prompts, 5);
    await result({ ...event("ok"), isError: false }, ctx);
    await call(event("reuse"), ctx);
    assert.equal(prompts, 5);
  }));
}

for (const reviewAll of [true, false]) {
  test(`native Bash rejects input changes during ${reviewAll ? "manual review" : "pass-through"}`, () => withTemporaryHome(async home => {
    fs.writeFileSync(path.join(home, ".omp/agent/smart-approve.json"), JSON.stringify({ reviewAll, llmAnalysis: false }));
    const host = makeHost([builtin("bash", {}), builtin("eval", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    await host.initialize(ctx);
    const input = { command: "printf first", name: "display", ready: { log: "first" } };
    const event = { toolName: "bash", toolCallId: "one", input };
    const call = host.handlers.get("tool_call")![0];
    const opened = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<boolean>();
    ctx.ui.confirm = async () => { opened.resolve(); return answer.promise; };
    const pending = call(event, ctx);
    if (reviewAll) await opened.promise;
    if (reviewAll) input.ready.log = "second";
    else input.command = "printf second";
    answer.resolve(true);
    assert.ok(isBlocked(await pending));
    assert.equal(await call({ ...event, toolCallId: "two" }, ctx), undefined);
  }));
}

test("Bash results cannot register an unrelated or failed service", () => withTemporaryHome(async () => {
  const host = makeHost([builtin("bash", {}), builtin("write", {})]);
  smartApprove(host.api);
  const ctx = makeContext(host.notices);
  await host.initialize(ctx);
  const result = host.handlers.get("tool_result")![0];
  const call = host.handlers.get("tool_call")![0];
  const input = { command: "bash", name: "result-check" };
  const report = (name: string, state: string, isError = false) =>
    result({ toolName: "bash", input, details: { service: { name, state } }, isError }, ctx);
  const stdin = () => call({ toolName: "write", input: { path: "proc://result-check", content: "rm -rf /" } }, ctx);
  await report("other", "running");
  await report(input.name, "running", true);
  assert.equal(await stdin(), undefined);
  await report(input.name, "running");
  assert.ok(isBlocked(await stdin()));
  await report(input.name, "exited");
  assert.equal(await stdin(), undefined);
}));
