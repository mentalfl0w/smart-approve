import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import smartApprove from "../index";
import { detectLang, getI18n } from "../i18n";
import type { ExtensionCtx } from "../types";
import {
  isBlocked, makeContext, makeHost, builtin, withTemporaryHome,
} from "../testing/host";

test("status offers an unselected budget once chosen, cancellation changes nothing, and context allows switching", async () => {
  await withTemporaryHome(async (home) => {
    const host = makeHost([builtin("bash", { native: "bash" })]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    const t = getI18n(detectLang());
    let selected = t.contextBudgetCancel;
    let prompts = 0;
    ctx.ui.select = async (title, choices) => {
      prompts++;
      assert.equal(title, t.contextBudgetTitle);
      assert.deepEqual(choices, [t.contextBudgetModel, t.contextBudgetLimited, t.contextBudgetCancel]);
      return selected;
    };
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!;
    const configPath = path.join(home, ".omp", "agent", "smart-approve.json");
    await command.handler("auto", ctx);
    assert.equal(prompts, 0);
    await command.handler("status", ctx);
    assert.equal(prompts, 1);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, undefined);
    selected = t.contextBudgetLimited;
    await command.handler("status", ctx);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, 3000);
    await command.handler("status", ctx);
    assert.equal(prompts, 2);
    selected = t.contextBudgetModel;
    await command.handler("context", ctx);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, "model");
  });
});

test("a stale interactive budget choice warns instead of overwriting a newer limit", async () => {
  await withTemporaryHome(async (home) => {
    const host = makeHost([builtin("bash", { native: "bash" })]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    const t = getI18n(detectLang());
    const configPath = path.join(home, ".omp", "agent", "smart-approve.json");
    ctx.ui.select = async () => {
      fs.writeFileSync(configPath, JSON.stringify({ contextMaxChars: 0 }));
      return t.contextBudgetModel;
    };
    await host.initialize(ctx);
    assert.ok(host.notices.includes(t.contextCapacityNotice));
    await host.commands.get("smart-approve")!.handler("status", ctx);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, 0);
    assert.equal(host.notices.at(-1), t.contextBudgetSaveFailed);
  });
});

test("direct model-capacity command explains the increase and respects cancellation", async () => {
  await withTemporaryHome(async (home) => {
    const host = makeHost([builtin("bash", { native: "bash" })]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    const t = getI18n(detectLang());
    let allow = false;
    ctx.ui.confirm = async (title, body) => {
      assert.equal(title, t.contextBudgetModel);
      assert.equal(body, t.contextBudgetTitle);
      return allow;
    };
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!;
    const configPath = path.join(home, ".omp", "agent", "smart-approve.json");
    await command.handler("context model", ctx);
    assert.equal(fs.existsSync(configPath), false);
    allow = true;
    await command.handler("context model", ctx);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, "model");
    await command.handler("context 3000", ctx);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, 3000);
  });
});

test("a newer budget invalidates open and queued context selectors and confirmations", async () => {
  for (const action of ["context", "context model"]) {
    for (const queued of [false, true]) {
      await withTemporaryHome(async (home) => {
        const host = makeHost([builtin("bash", { native: "bash" })]);
        smartApprove(host.api);
        const ctx = makeContext(host.notices, true);
        const t = getI18n(detectLang());
        const entered = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<string | boolean>();
        let shown = 0;
        ctx.ui.select = async () => {
          shown++;
          entered.resolve();
          return await answer.promise as string;
        };
        ctx.ui.confirm = async () => {
          shown++;
          entered.resolve();
          return await answer.promise as boolean;
        };
        await host.initialize(ctx);
        const command = host.commands.get("smart-approve")!;
        const blocker = queued ? command.handler("context", ctx) : undefined;
        const stale = queued ? undefined : command.handler(action, ctx);
        await entered.promise;
        const pending = queued ? command.handler(action, ctx) : stale!;
        await command.handler("context 3000", ctx);
        answer.resolve(action === "context" ? t.contextBudgetModel : true);
        await Promise.all([pending, blocker]);
        assert.equal(shown, 1, `${action} ${queued ? "queued" : "open"}`);
        const config = JSON.parse(fs.readFileSync(path.join(home, ".omp", "agent", "smart-approve.json"), "utf8"));
        assert.equal(config.contextMaxChars, 3000, `${action} ${queued ? "queued" : "open"}`);
      });
    }
  }
});

test("headless status never prompts or expands an unselected history budget", async () => {
  await withTemporaryHome(async (home) => {
    const host = makeHost([builtin("bash", { native: "bash" })]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, false);
    ctx.ui.select = async () => { throw new Error("headless prompt"); };
    await host.initialize(ctx);
    await host.commands.get("smart-approve")!.handler("status", ctx);
    assert.equal(fs.existsSync(path.join(home, ".omp", "agent", "smart-approve.json")), false);
  });
});

test("model-capacity history requires an explicit command and survives restart", async () => {
  await withTemporaryHome(async (home) => {
    const host = makeHost([builtin("bash", { native: "bash" })]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, false);
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!;
    const configPath = path.join(home, ".omp", "agent", "smart-approve.json");
    await command.handler("auto", ctx);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, undefined);
    await command.handler("context model", ctx);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, "model");
    await command.handler("interactive", ctx);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).contextMaxChars, "model");
  });
});

test("/smart-approve off bypasses every gate; on restores them", async () => {
  await withTemporaryHome(async (home) => {
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, false);
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!;
    const bashTool = host.nativeBash;
    const callHandler = host.handlers.get("tool_call")!.at(-1)!;
    const configPath = path.join(home, ".omp", "agent", "smart-approve.json");

    const blockedBash = await bashTool.execute(
      "bash-off-baseline",
      { command: "rm -rf /" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(blockedBash.isError, true);
    assert.equal(isBlocked(await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      ctx,
    )), true);

    await command.handler("off", ctx);
    assert.equal(host.notices.at(-1), getI18n(detectLang()).enabledSwitched(false));
    assert.equal(fs.existsSync(configPath), false);

    const passedBash = await bashTool.execute(
      "bash-off",
      { command: "rm -rf /" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(passedBash.content[0].text, "native result");
    assert.equal(await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      ctx,
    ), undefined);

    await bashTool.execute(
      "service-off",
      { command: "bash", name: "off-shell", pty: true },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(await callHandler(
      { toolName: "write", input: { path: "proc://off-shell", content: "rm -rf /" } },
      ctx,
    ), undefined);

    await command.handler("on", ctx);
    assert.equal(fs.existsSync(configPath), false);
    const blockedAgain = await bashTool.execute(
      "bash-on",
      { command: "rm -rf /" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(blockedAgain.isError, true);
    assert.equal(isBlocked(await callHandler(
      { toolName: "write", input: { path: ".env", content: "secret" } },
      ctx,
    )), true);
    assert.equal(isBlocked(await callHandler(
      { toolName: "write", input: { path: "proc://off-shell", content: "rm -rf /" } },
      ctx,
    )), true);
  });
});

test("enabled=false at startup still registers the command and can be turned on", async () => {
  await withTemporaryHome(async (home) => {
    fs.writeFileSync(
      path.join(home, ".omp", "agent", "smart-approve.json"),
      JSON.stringify({ enabled: false }),
    );
    const host = makeHost([
      builtin("bash", { native: "bash" }),
      builtin("eval", { native: "eval" }),
      builtin("write", { native: "write" }),
    ]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, false);
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!;

    const bashTool = host.nativeBash;
    const offResult = await bashTool.execute(
      "bash-disabled-startup",
      { command: "rm -rf /" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(offResult.content[0].text, "native result");

    await command.handler("on", ctx);
    const onDisk = JSON.parse(
      fs.readFileSync(path.join(home, ".omp", "agent", "smart-approve.json"), "utf-8"),
    );
    assert.equal(onDisk.enabled, false);
    const blocked = await bashTool.execute(
      "bash-enabled-after-command",
      { command: "rm -rf /" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(blocked.isError, true);
  });
});

test("session pause stays local across tools, mode writes, and a new session", async () => {
  await withTemporaryHome(async (home) => {
    const host = makeHost([builtin("bash", {}), builtin("eval", {}), builtin("write", {})]);
    smartApprove(host.api);
    const a = makeContext(host.notices, false, "a");
    const b = makeContext(host.notices, false, "b");
    const t = getI18n(detectLang());
    let chip: string | undefined;
    a.ui.setStatus = (_, value) => { chip = value; };
    await host.initialize(a);
    await host.initialize(b);
    const command = host.commands.get("smart-approve")!.handler;
    const tool = host.nativeEval;
    const evaluate = (ctx: ExtensionCtx) =>
      tool.execute("test", { language: "py", code: "import subprocess; subprocess.run(['ls'])" }, undefined, undefined, ctx);
    const write = (ctx: ExtensionCtx) => host.handlers.get("tool_call")!.at(-1)!(
      { toolName: "write", input: { path: ".env", content: "test" } }, ctx,
    );
    await command("off", a);
    await command("auto", a);
    assert.equal(host.notices.at(-1), t.modeWhileOff("auto"));
    assert.equal(chip, "off");
    const saved = JSON.parse(fs.readFileSync(path.join(home, ".omp", "agent", "smart-approve.json"), "utf8"));
    assert.deepEqual(saved, { mode: "auto" });
    assert.equal((await evaluate(a)).content[0].text, "native result");
    assert.equal((await evaluate(b)).isError, true);
    assert.equal(await write(a), undefined);
    assert.equal(isBlocked(await write(b)), true);
    await command("status", a);
    assert.match(host.notices.at(-1)!, /enabled: false/);
    for (const shutdown of host.handlers.get("session_shutdown")!) await shutdown({}, a);
    await host.initialize(a);
    assert.equal(chip, "auto");
    assert.equal(isBlocked(await write(a)), true);
  });
});

test("persistent disable requires a human, preserves other keys and can be reversed", async () => {
  await withTemporaryHome(async (home) => {
    const file = path.join(home, ".omp", "agent", "smart-approve.json");
    fs.writeFileSync(file, JSON.stringify({ model: "@current", custom: 1 }));
    const host = makeHost([builtin("bash", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, false);
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!.handler;
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    const t = getI18n(detectLang());
    let confirmations = 0;
    ctx.ui.confirm = async () => ++confirmations === 2;
    await command("off --persist", ctx);
    assert.equal(confirmations, 0);
    assert.equal(host.notices.at(-1), t.disableCancelled);
    ctx.hasUI = true;
    await command("off --persist", ctx);
    assert.equal(host.notices.at(-1), t.disableCancelled);
    assert.equal(read().enabled, undefined);
    await command("off --persist", ctx);
    assert.equal(host.notices.at(-1), t.enabledSwitched(false, true));
    assert.deepEqual(read(), { model: "@current", custom: 1, enabled: false });
    await command("on", ctx);
    assert.equal(read().enabled, false);
    await command("on --persist", ctx);
    assert.equal(read().enabled, true);
    assert.equal(confirmations, 2);
  });
});

test("failed persistent changes warn, stay local and never piggyback on a mode write", async () => {
  await withTemporaryHome(async (home) => {
    const file = path.join(home, ".omp", "agent", "smart-approve.json");
    fs.writeFileSync(file, '{"enabled":false}');
    const host = makeHost([builtin("bash", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!.handler;
    const t = getI18n(detectLang());
    fs.writeFileSync(file, "[]");
    await command("on --persist", ctx);
    assert.equal(host.notices.at(-1), t.saveFailed);
    await command("status", ctx);
    assert.match(host.notices.at(-1)!, /enabled: true\nenabled at startup: false/);
    assert.equal(fs.readFileSync(file, "utf8"), "[]");
    ctx.ui.confirm = async () => true;
    fs.writeFileSync(file, "{");
    await command("off --persist", ctx);
    assert.equal(host.notices.at(-1), t.saveFailed);
    fs.writeFileSync(file, '{"enabled":true}');
    await command("interactive", ctx);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { enabled: true, mode: "interactive" });
  });
});

test("an unsupported role explains how to configure review without switching models", async () => {
  await withTemporaryHome(async (home) => {
    const file = path.join(home, ".omp/agent/smart-approve.json");
    const host = makeHost([builtin("bash", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    let calls = 0;
    ctx.modelRegistry = { complete: async () => { calls++; } };
    await host.initialize(ctx);
    const hint = getI18n(detectLang()).unsupportedRole("@tiny");
    assert.deepEqual(host.notices, [getI18n(detectLang()).contextCapacityNotice, `${hint}\n${file}`]);
    await host.commands.get("smart-approve")!.handler("status", ctx);
    const status = host.notices.at(-1)!;
    assert.ok(status.includes(hint));
    assert.ok(status.includes(file));
    assert.match(status, /model: @tiny/);
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(file), false);
  });
});

test("startup hints respect the selected model, available host capabilities and session state", async () => {
  await withTemporaryHome(async (home) => {
    for (const { config, resolver, headless } of [
      { config: { model: "@current" } }, { config: { model: "provider/id" } },
      { config: { llmAnalysis: false } }, { config: { enabled: false } },
      { config: {}, resolver: true }, { config: {}, headless: true },
    ]) {
      const file = path.join(home, ".omp/agent/smart-approve.json");
      fs.writeFileSync(file, JSON.stringify(config));
      const host = makeHost([builtin("bash", {})]);
      smartApprove(host.api);
      const ctx = makeContext(host.notices, !headless);
      ctx.modelRegistry = {};
      if (resolver) ctx.models = { resolve: () => assert.fail("status resolved a model") };
      await host.initialize(ctx);
      assert.deepEqual(host.notices, headless ? [] : [getI18n(detectLang()).contextCapacityNotice]);
      await host.commands.get("smart-approve")!.handler("status", ctx);
      const status = host.notices.at(-1)!;
      assert.equal(status.includes("provider/model-id"), !!headless || "enabled" in config);
      assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(config));
    }
  });
});

test("an invalid profile warns at startup and status without exposing its values", async () => {
  await withTemporaryHome(async home => {
    const file = path.join(home, ".omp/agent/smart-approve.json");
    fs.writeFileSync(file, '{"protectedPaths":[null],"llmAnalysis":"private fixture"}');
    const host = makeHost([builtin("write", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    await host.initialize(ctx);
    await host.commands.get("smart-approve")!.handler("status", ctx);
    assert.equal(host.notices.length, 2);
    for (const text of host.notices) {
      assert.ok(text.includes(file));
      assert.ok(text.includes("protectedPaths"));
      assert.ok(text.includes("llmAnalysis"));
      assert.doesNotMatch(text, /private fixture/);
    }
    ctx.hasUI = false;
    assert.ok(isBlocked(await host.handlers.get("tool_call")!.at(-1)!(
      { toolName: "write", input: { path: ".env" } }, ctx,
    )));
  });
});

test("history reports the operator's actual decision and clears on session switch", async () => {
  await withTemporaryHome(async home => {
    fs.writeFileSync(path.join(home, ".omp/agent/smart-approve.json"), '{"llmAnalysis":false}');
    const host = makeHost([builtin("write", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!;
    const t = getI18n(detectLang());
    const result = await host.handlers.get("tool_call")!.at(-1)!(
      { toolName: "write", input: { path: ".env", content: "private-value" } }, ctx);
    assert.ok(isBlocked(result));
    await command.handler("history", ctx);
    const text = host.notices.at(-1)!;
    assert.ok(text.includes(t.review.blocked) && text.includes(t.review.human));
    assert.doesNotMatch(text, /\.env|private-value/);
    for (const handler of host.handlers.get("session_switch") ?? []) await handler({}, ctx);
    await command.handler("history", ctx);
    assert.equal(host.notices.at(-1), t.review.empty);
  });
});

test("host completions cover multi-word options without accessing a model or creating a profile", async () => {
  await withTemporaryHome(async home => {
    const host = makeHost([builtin("bash", {})]);
    smartApprove(host.api);
    const complete = host.commands.get("smart-approve")!.getArgumentCompletions!;
    assert.deepEqual(complete("analysis a")?.map(item => item.value), ["analysis auto-only"]);
    assert.deepEqual(complete("OFF  --")?.map(item => item.value), ["off --persist"]);
    assert.deepEqual(complete("model @")?.map(item => item.value), ["model @current"]);
    assert.equal(complete("invalid"), null);
    assert.equal(fs.existsSync(path.join(home, ".omp/agent/smart-approve.json")), false);
  });
});

test("review commands preserve model case and save only explicit settings", async () => {
  await withTemporaryHome(async home => {
    const file = path.join(home, ".omp/agent/smart-approve.json");
    fs.writeFileSync(file, '{"custom":42,"llmAnalysis":false}');
    const host = makeHost([builtin("bash", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    ctx.modelRegistry = {};
    await host.initialize(ctx);
    const run = host.commands.get("smart-approve")!.handler;
    const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
    await run("MODEL Provider/Org/Model:Preview", ctx);
    assert.deepEqual(read(), { custom: 42, llmAnalysis: false, model: "Provider/Org/Model:Preview" });
    await run("analysis AUTO-ONLY", ctx);
    await run("model @current", ctx);
    for (const invalid of ["model @tiny", "model Bad", "model a/b extra", "analysis bad", "analysis on extra"]) {
      await run(invalid, ctx);
      assert.deepEqual(read(), { custom: 42, llmAnalysis: "auto-only", model: "@current" });
    }
    await run("status", ctx);
    assert.match(host.notices.at(-1)!, /llmAnalysis: auto-only\nmodel: @current/);
    await run("analysis on", ctx);
    assert.equal(read().llmAnalysis, true);
    await run("analysis off", ctx);
    assert.equal(read().llmAnalysis, false);
    assert.equal(read().enabled, undefined);
    ctx.models = { resolve: () => assert.fail("configuration must not contact a provider") };
    await run("model @tiny", ctx);
    assert.equal(read().model, "@tiny");
    fs.writeFileSync(file, "{");
    await run("analysis on", ctx);
    assert.equal(host.notices.at(-1), getI18n(detectLang()).reviewSaveFailed);
    await run("status", ctx);
    assert.match(host.notices.at(-1)!, /llmAnalysis: false/);
    assert.equal(fs.readFileSync(file, "utf8"), "{");
  });
});

test("changing reviewer cancels old approvals and ignores a late session grant", async () => {
  await withTemporaryHome(async home => {
    fs.writeFileSync(path.join(home, ".omp/agent/smart-approve.json"), '{"protectedPaths":["*.review"]}');
    const host = makeHost([builtin("write", {})]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true);
    await host.initialize(ctx);
    const run = host.commands.get("smart-approve")!.handler;
    const opened = Promise.withResolvers<void>();
    const late = Promise.withResolvers<string>();
    ctx.ui.select = async () => { opened.resolve(); return late.promise; };
    const write = () => host.handlers.get("tool_call")!.at(-1)!(
      { toolName: "write", input: { path: "a.review" } }, ctx);
    const pending = write();
    await opened.promise;
    const queued = write();
    await run("model @current", ctx);
    assert.ok(isBlocked(await pending));
    assert.ok(isBlocked(await queued));
    late.resolve(getI18n(detectLang()).sessionAllow);
    ctx.ui.select = async () => getI18n(detectLang()).deny;
    assert.ok(isBlocked(await write()));
  });
});

test("interactive mode notice follows reviewAll and preserves the auto notice", async () => {
  for (const lang of ["en", "zh"] as const) {
    const t = getI18n(lang);
    const unflagged = lang === "en" ? /even when unflagged/ : /未触发静态规则/;
    assert.match(t.modeSwitched("interactive", true), unflagged);
    assert.doesNotMatch(t.modeSwitched("interactive", false), unflagged);
    assert.equal(t.modeSwitched("auto", true), t.modeSwitched("auto", false));
  }
  for (const reviewAll of [false, true]) {
    await withTemporaryHome(async (home) => {
      fs.writeFileSync(path.join(home, ".omp/agent/smart-approve.json"), JSON.stringify({ reviewAll, mode: "auto" }));
      const host = makeHost([builtin("bash", { native: "bash" })]);
      smartApprove(host.api);
      const ctx = makeContext(host.notices, true);
      await host.initialize(ctx);
      await host.commands.get("smart-approve")!.handler("interactive", ctx);
      assert.equal(host.notices.at(-1), getI18n(detectLang()).modeSwitched("interactive", reviewAll));
    });
  }
});

test("status reports user restrictions without exposing message contents", async () => {
  await withTemporaryHome(async home => {
    const host = makeHost([builtin("bash", { native: "bash" })]);
    smartApprove(host.api);
    const ctx = makeContext(host.notices, true, "log-status", home);
    await host.initialize(ctx);
    const command = host.commands.get("smart-approve")!;
    const t = getI18n(detectLang());
    for (const [content, max] of [["Limit log reads to 20 lines. More private details.", 20], ["Stop reading logs.", 0]] as const) {
      await host.handlers.get("message_start")!.at(-1)!({ message: { role: "user", content } }, ctx);
      await command.handler("status", ctx);
      assert.ok(host.notices.at(-1)?.includes(t.logLimitStatus(max)));
      assert.ok(!host.notices.at(-1)?.includes("private details"));
    }
    const content = "Run the verified helper. Trace private-service for at most 8 seconds.";
    await host.handlers.get("message_start")!.at(-1)!({ message: { role: "user", content } }, ctx);
    await command.handler("status", ctx);
    const status = host.notices.at(-1)!;
    assert.ok(status.includes(t.scriptStatus("verify")) && status.includes(t.traceStatus(8)));
    assert.ok(!status.includes("private-service"));
  });
});
