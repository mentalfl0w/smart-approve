import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import smartApprove from "../index";
import { detectLang, getI18n } from "../i18n";
import { builtin, makeContext, makeHost, withTemporaryHome } from "../testing/host";
import type { RiskAnalysis } from "../types";

const t = getI18n(detectLang());
const original = "ssh admin@server01 'docker ps'";
const similar = "ssh admin@server01 'docker logs nginx'";
const edited = "Only inspect nginx status and logs";
const match = { risk: "low", recommend: "allow", matchedRuleId: "r1" };

async function setup(home: string, mode = "auto") {
  const dir = path.join(home, ".omp/agent");
  fs.writeFileSync(path.join(dir, "smart-approve.json"), JSON.stringify({ mode, autoAskOnDeny: true }));
  const host = makeHost([builtin("bash", {}), builtin("eval", {}), builtin("write", {})]);
  smartApprove(host.api);
  const ctx = makeContext(host.delegated, host.notices, true, "first", home);
  const model = { ...getBundledModel("openrouter", "~typesafe/jev-latest"), id: "reviewer",
    provider: "openai-codex", api: "openai-codex-responses", kind: "chat" as const };
  const prompts: string[] = [];
  let review: () => Promise<RiskAnalysis> = async () => ({
    risk: "high", recommend: "deny", proposedRule: "Inspect services on server01",
  });
  ctx.models = { resolve: () => model };
  ctx.modelRegistry = { complete: async (_, transcript) => {
    prompts.push(transcript.messages[0].content);
    return { role: "assistant", stopReason: "stop", model: model.id, provider: model.provider,
      content: [{ type: "text", text: JSON.stringify(await review()) }] };
  } };
  await host.initialize(ctx);
  const command = host.commands.get("smart-approve")!;
  const run = (command: string) => host.registered[0].execute("test", { command }, undefined, undefined, ctx);
  const manage = async (args: string) => {
    await command.handler(args, ctx);
    return host.notices.at(-1) ?? "";
  };
  const choices: string[][] = [];
  ctx.ui.select = async (title, labels) => {
    if (labels.length === 1) {
      host.notices.push(title);
      return labels[0];
    }
    choices.push(labels);
    return choices.length === 1 ? labels.find(label => label === t.similarAllow) : t.deny;
  };
  ctx.ui.editor = async () => edited;
  ctx.ui.confirm = async () => true;
  return { host, ctx, prompts, choices, run, manage, setReview: (next: typeof review) => { review = next; } };
}

for (const mode of ["auto", "interactive"]) {
  test(`${mode}: only an edited, confirmed rule with a positive chat match covers later SSH calls`, async () => {
    await withTemporaryHome(async home => {
      const h = await setup(home, mode);
      await h.run(original);
      assert.deepEqual(h.host.delegated, [{ command: original }]);
      const listed = await h.manage("rules");
      assert.ok(listed.includes(edited) && listed.includes("admin@server01") && listed.includes("r1"));
      assert.ok(!listed.includes("Inspect services"));
      h.setReview(async () => match);
      for (let n = 1; n < 20; n++) await h.run(`ssh admin@server01 'docker logs nginx --tail ${n}'`);
      assert.equal(h.prompts.length, 20);
      assert.ok(h.prompts.slice(1).every(prompt => prompt.includes(edited)));
      assert.equal(h.choices.length, 1);
      assert.equal(h.host.delegated.length, 20);
      assert.equal(fs.existsSync(path.join(home, ".omp/agent/smart-approve-allow.json")), false);
      for (const verdict of [
        { ...match, matchedRuleId: undefined }, { ...match, matchedRuleId: "r99" },
        { ...match, risk: "high" }, { ...match, recommend: "deny" }, { matchedRuleId: "r1" },
      ]) {
        h.setReview(async () => verdict);
        assert.equal((await h.run("ssh admin@server01 'systemctl restart nginx'")).isError, true);
      }
      assert.equal(h.host.delegated.length, 20);
    });
  });
}

test("rules never reach a different SSH target, directory, session or mandatory review", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    await h.run(original);
    h.setReview(async () => ({ ...match, recommend: "deny" }));
    await h.run("ssh admin@server02 uptime");
    await h.run("ssh root@server01 uptime");
    await h.run("sudo ssh admin@server01 uptime");
    h.ctx.cwd = path.join(home, ".omp");
    await h.run(similar);
    h.ctx.cwd = home;
    h.ctx.sessionManager = { getSessionId: () => "second" };
    assert.equal(await h.manage("rules"), t.rulesEmpty);
    await h.run(similar);
    await h.host.handlers.get("session_switch")![0]({}, h.ctx);
    h.ctx.sessionManager = { getSessionId: () => "first" };
    assert.equal(await h.manage("rules"), t.rulesEmpty);
    await h.run(similar);
    assert.equal(h.prompts.length, 7);
    assert.ok(h.prompts.every(prompt => !prompt.includes(edited)));
    assert.deepEqual(h.host.delegated, [{ command: original }]);
  });
});

test("a depends verdict offers a draft but cannot authorize another call", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    h.setReview(async () => ({ risk: "medium", recommend: "depends", proposedRule: edited, matchedRuleId: "r1" }));
    await h.run(original);
    assert.ok((await h.manage("rules")).includes(edited));
    assert.equal((await h.run(similar)).isError, true);
    assert.deepEqual(h.host.delegated, [{ command: original }]);
  });
});

test("a matching ID cannot authorize a remote critical command or a named service", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    await h.run(original);
    h.setReview(async () => match);
    for (const action of ["systemctl reboot", "sudo id", "rm -rf /tmp/old"]) {
      assert.equal((await h.run(`ssh admin@server01 '${action}'`)).isError, true, action);
    }
    await h.manage("interactive");
    const service = await h.host.registered[0].execute("named", { command: similar, name: "app" },
      undefined, undefined, h.ctx);
    assert.equal(service.isError, true);
    assert.ok(h.prompts.every(prompt => !prompt.includes(edited)));
    assert.deepEqual(h.host.delegated, [{ command: original }]);
  });
});

test("a directory symlink retargeted during inference invalidates a match", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    const alias = path.join(home, "alias");
    fs.symlinkSync(home, alias, "dir");
    h.ctx.cwd = alias;
    await h.run(original);
    h.setReview(async () => {
      fs.unlinkSync(alias);
      fs.symlinkSync(path.join(home, ".omp"), alias, "dir");
      return match;
    });
    assert.equal((await h.run(similar)).isError, true);
    assert.ok(h.prompts.at(-1)?.includes(edited));
    assert.deepEqual(h.host.delegated, [{ command: original }]);
  });
});

test("resuming a previously branched session cannot revive its rules", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    const move = async (event: string, id: string) => {
      h.ctx.sessionManager = { getSessionId: () => id };
      for (const handler of h.host.handlers.get(event) ?? []) await handler({}, h.ctx);
    };
    await move("session_branch", "branch");
    await h.run(original);
    assert.ok((await h.manage("rules")).includes(edited));
    await move("session_switch", "other");
    await move("session_switch", "branch");
    assert.equal(await h.manage("rules"), t.rulesEmpty);
  });
});

test("revoking a rule during inference invalidates the pending match", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    await h.run(original);
    assert.equal(await h.manage("revoke r99"), t.ruleNotFound);
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<RiskAnalysis>();
    h.setReview(() => { started.resolve(); return result.promise; });
    const pending = h.run(similar);
    await started.promise;
    assert.equal(await h.manage("revoke r1"), t.ruleRevoked("r1"));
    result.resolve(match);
    assert.equal((await pending).isError, true);
    assert.equal(await h.manage("rules"), t.rulesEmpty);
    assert.deepEqual(h.host.delegated, [{ command: original }]);
  });
});
