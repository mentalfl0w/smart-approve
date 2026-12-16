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

const workflow = [
  "glab api 'projects/42/repository/tags?per_page=8' | jq -r '.[].name'",
  'for t in deployment statefulset; do glab api "projects/42/repository/files/templates%2F_${t}.tpl/raw?ref=master" | grep -inE \'terminationGrace|\\.Values\'; done',
  "git clone --single-branch --branch develop git@example.invalid:team/infra.git ../infra && git -C ../infra switch -c feature",
].join("; ");

test("a GitLab pipeline, loop and checkout need one live rule covering every operation", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    const text = "Read tags and templates, clone the repository and create a local branch";
    h.ctx.ui.editor = async () => text;
    h.setReview(async () => ({ risk: "medium", recommend: "depends" }));
    await h.run(workflow);
    assert.ok(h.choices[0].includes(t.similarAllow));
    assert.deepEqual(h.host.delegated, [{ command: workflow }]);
    const next = workflow.replace("page=8", "page=12").replace("-c feature", "-c docs");
    const all = ["r1", "r1", "r1", "r1", "r1", "r1"];
    h.setReview(async () => ({ ...match, operationRuleIds: all }));
    await h.run(next);
    assert.equal(h.choices.length, 1);
    assert.equal(h.prompts.length, 2);
    const evidence = JSON.parse(h.prompts[1].split("\n")[1]);
    assert.equal(evidence.subject, next);
    assert.deepEqual(evidence.operations, ["glab", "jq", "glab", "grep", "git", "git"]);
    assert.deepEqual(evidence.rules, [{ id: "r1", text }]);
    assert.deepEqual(h.host.delegated.at(-1), { command: next });
    for (const ids of [undefined, [], all.slice(1), [...all, "r1"], [...all.slice(1), null], [...all.slice(1), "r2"]]) {
      h.setReview(async () => ({ ...match, operationRuleIds: ids }));
      assert.equal((await h.run(next)).isError, true);
    }
    h.setReview(async () => ({ ...match, operationRuleIds: all }));
    assert.equal((await h.run(next + "; git push origin docs")).isError, true);
    assert.equal((await h.run(next + "; sudo id")).isError, true);
    assert.ok(!h.choices.at(-1)?.includes(t.similarAllow));
    assert.ok(!h.prompts.at(-1)?.includes(text));
    assert.equal(h.host.delegated.length, 2);
  });
});

test("independent safe GitLab reads and local checkouts do not gain a permission prompt", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    const loop = workflow.slice(workflow.indexOf("for "), workflow.indexOf("; git clone"));
    const checkout = workflow.slice(workflow.indexOf("git clone"));
    await h.run(loop);
    await h.run(checkout);
    assert.deepEqual(h.host.delegated, [{ command: loop }, { command: checkout }]);
    assert.deepEqual(h.prompts, []);
  });
});

test("critical commands inside loops, quoted words and unresolved directories cannot use auto", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    let confirmations = 0;
    h.ctx.ui.confirm = async () => { confirmations++; return false; };
    h.setReview(async () => match);
    for (const cmd of [
      "for t in a b; do ssh host 'systemctl reboot'; done",
      "cd \"$UNKNOWN\" && ssh host 'systemctl reboot'",
      "jq .; systemctl re'bo'ot",
      "jq .; find . -exec ssh host 'systemctl reboot' +",
    ]) {
      const before = confirmations + h.choices.length;
      assert.equal((await h.run(cmd)).isError, true, cmd);
      assert.equal(confirmations + h.choices.length, before + 1);
    }
    assert.ok(h.choices.every(labels => !labels.includes(t.similarAllow)));
    assert.deepEqual(h.host.delegated, []);
  });
});

test("a nested SSH call cannot borrow a local rule or hide a critical remote operation", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home, "interactive");
    await h.run("curl https://example.invalid/status | jq .");
    h.setReview(async () => ({ ...match, operationRuleIds: ["r1", "r1"] }));
    for (const command of [
      "curl https://example.invalid/status; ssh other uptime",
      "curl https://example.invalid/status; ssh other 'systemctl reboot'",
      'curl https://example.invalid/status; ssh "$HOST" uptime',
      "curl https://example.invalid/status; echo $(sudo id)",
    ]) {
      assert.equal((await h.run(command)).isError, true);
      assert.ok(!h.prompts.at(-1)?.includes(edited));
    }
    assert.equal(h.host.delegated.length, 1);
  });
});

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

test("missing suggestion or unusable chat reply allows writing a rule, never skipping review", async () => {
  for (const reply of [{ risk: "high", recommend: "deny" }, {}, { recommend: "depends" }]) {
    await withTemporaryHome(async home => {
      const h = await setup(home);
      let prefill: string | undefined;
      h.ctx.ui.editor = async (_, initial) => { prefill = initial; return edited; };
      h.setReview(async () => reply);
      await h.run(original);
      assert.ok(h.choices[0].includes(t.similarAllow));
      assert.equal(prefill, "");
      assert.ok((await h.manage("rules")).includes(edited));
      assert.equal((await h.run(similar)).isError, true);
      h.setReview(async () => match);
      await h.run(similar);
      assert.deepEqual(h.host.delegated, [{ command: original }, { command: similar }]);
    });
  }
});

test("reviewer setup failure does not offer a rule the reviewer cannot use", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    h.ctx.modelRegistry = {
      resolver: () => "test",
      resolveModelHeaders: async () => { throw Error("reviewer unavailable"); },
    };
    assert.equal((await h.run(original)).isError, true);
    assert.ok(!h.choices[0].includes(t.similarAllow));
    assert.equal(await h.manage("rules"), t.rulesEmpty);
  });
});

test("SSH diagnostics can share a rule across a literal list and a quoted script", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    const series = "ssh admin@server01 'docker ps && docker logs nginx | tail -20'";
    const script = "ssh admin@server01 'bash -se' <<'CHECK'\nset -e\ndocker ps\ndocker logs nginx\nCHECK";
    await h.run(series);
    h.setReview(async () => ({ ...match, operationRuleIds: ["r1", "r1", "r1"] }));
    await h.run(script);
    assert.deepEqual(h.host.delegated, [{ command: series }, { command: script }]);
    assert.equal(h.choices.length, 1);
    assert.ok(h.prompts[1].includes(edited));
    assert.deepEqual(JSON.parse(h.prompts[1].split("\n")[1]).operations, ["set", "docker", "docker"]);
    h.setReview(async () => match);
    assert.equal((await h.run(series)).isError, true);
    assert.equal((await h.run("ssh admin@server01 'uptime; systemctl reboot'")).isError, true);
    assert.ok(!h.prompts.at(-1)?.includes(edited));
  });
});

test("unbound SSH destinations explain why the similar option is absent", async () => {
  await withTemporaryHome(async home => {
    const h = await setup(home);
    let prompt = "";
    h.ctx.ui.select = async (title, labels) => {
      prompt = title;
      h.choices.push(labels);
      return t.onceAllow;
    };
    await h.run(`ssh "$HOST" 'docker ps'`);
    assert.ok(prompt.includes(t.sshScopeHint));
    assert.ok(!h.choices[0].includes(t.similarAllow));
    assert.equal(await h.manage("rules"), t.rulesEmpty);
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
