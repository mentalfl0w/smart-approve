import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { inspectCommand } from "../approval/semantic-scope";
import { SemanticRules } from "../approval/semantic";
import { getI18n, type Lang } from "../i18n";
import { makeContext, withTemporaryHome } from "../testing/host";
import { ApprovalCommand } from "./command";
import { ConfigStore } from "./config";
import { ModeManager } from "./mode-manager";
import { reviewSuggestion } from "./rule-command";
import { SessionLifetimes } from "./session";

const example = "ssh -p 2222 admin@server01 'docker ps'";
const scope = "ssh -p 2222 admin@server01 :: docker";
const form = inspectCommand(example)!.form!;
const original = "Inspect container status and logs";
const narrower = "Read container logs only";

function setup(home: string, lang: Lang = "en") {
  const project = fs.realpathSync(home);
  const dir = path.join(project, ".omp/agent");
  const rules = new SemanticRules(dir);
  const config = new ConfigStore(undefined, dir);
  const mode = new ModeManager(config, { log() {} }, {
    bash: true, eval: true, procInput: "tracked", protectedPaths: true,
  });
  const lifetimes = new SessionLifetimes();
  const t = getI18n(lang);
  const command = new ApprovalCommand(mode, config, lifetimes, t, rules);
  const notices: string[] = [];
  const ctx = makeContext([], notices, true, "s", project);
  const model = config.config.model;
  const run = (args: string) => command.handle(args, ctx);
  const managed = () => rules.managed("s", project);
  const add = () => rules.add("s", project, scope, model, original, form, project);
  const record = (activity = "read-container-logs", selector = model) => {
    for (const session of ["s", "s", "other"]) {
      rules.record({ activity, scope, project, model: selector }, session);
    }
  };
  return { project, dir, rules, ctx, notices, lifetimes, t, model, run, managed, add, record };
}

test("manual promotion before any usage binds the edited text, endpoint and reviewer only after confirmation", async () => {
  await withTemporaryHome(async home => {
    const h = setup(home);
    const id = h.add();
    h.ctx.ui.select = async (_, labels) => labels.find(label => label === h.t.ruleProject);
    let prefill: string | undefined;
    h.ctx.ui.editor = async (title, draft) => {
      if (title === h.t.verifyExample) return example;
      prefill = draft; return narrower;
    };
    let confirmation = "";
    h.ctx.ui.confirm = async (title, body) => { confirmation = title + body; return false; };
    await h.run(`promote ${id}`);
    assert.equal(prefill, original);
    for (const value of [narrower, h.project, scope, h.model, h.t.ruleProject]) assert.ok(confirmation.includes(value));
    assert.deepEqual(h.managed().map(entry => entry.rule.id), [id]);

    h.ctx.ui.confirm = async () => true;
    await h.run(`promote ${id}`);
    const saved = new SemanticRules(h.dir).managed(undefined, h.project).find(entry => entry.level === "project")!;
    assert.equal(saved.rule.text, narrower);
    assert.equal(saved.rule.scope, scope);
    assert.equal(saved.model, h.model);
    assert.equal(saved.project, h.project);
    assert.deepEqual(h.rules.managed(undefined, h.dir), []);

    let targets: string[] = [];
    h.ctx.ui.select = async (_, labels) => { targets = labels; return h.t.ruleGlobal; };
    await h.run(`promote ${saved.rule.id}`);
    assert.ok(!targets.includes(h.t.ruleProject));
    const global = h.rules.managed(undefined, h.dir).find(entry => entry.level === "global")!;
    await h.run(`revoke ${global.rule.id}`);
    assert.deepEqual(new SemanticRules(h.dir).managed(undefined, h.dir), []);
  });
});

test("rules shows the current project's usage and global grants, never another project's rules", async () => {
  await withTemporaryHome(async home => {
    const h = setup(home);
    h.add();
    const project = h.rules.promote(h.managed()[0], "project", narrower, "s");
    h.add();
    const session = h.managed().find(entry => entry.level === "session")!;
    const global = h.rules.promote(session, "global", original, "s");
    h.rules.use(project, "s");
    const used = h.managed().find(entry => entry.level === "project")!;
    const id = h.add();
    let summary = "";
    h.ctx.ui.select = async (title, labels) => { summary = title; return labels[0]; };
    await h.run("rules");
    for (const value of [id, project.rule.id, global.rule.id, h.t.ruleProject, h.t.ruleSession, h.t.ruleGlobal,
      scope, h.project, h.model, h.t.ruleStats(1, new Date(used.lastUsed!).toISOString())]) {
      assert.ok(summary.includes(value));
    }
    h.ctx.cwd = h.dir;
    await h.run("rules");
    assert.ok(summary.includes(global.rule.id));
    assert.ok(!summary.includes(narrower));
  });
});

test("a pending edit cannot delay revocation or restore the revoked rule", async () => {
  await withTemporaryHome(async home => {
    const h = setup(home);
    const id = h.add();
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<boolean>();
    h.ctx.ui.editor = async () => narrower;
    h.ctx.ui.confirm = async () => { entered.resolve(); return answer.promise; };
    const edit = h.run(`edit ${id}`);
    await entered.promise;
    const revoke = h.run(`revoke ${id}`);
    try {
      assert.deepEqual(h.managed(), []);
      assert.equal(h.notices.at(-1), h.t.ruleRevoked(id));
    } finally {
      answer.resolve(true);
      await Promise.all([edit, revoke]);
    }
    assert.deepEqual(h.managed(), []);
  });
});

test("edit rejects invalid IDs, headless calls, stale answers and invalid rule text", async () => {
  await withTemporaryHome(async home => {
    const h = setup(home);
    const id = h.add();
    h.ctx.ui.editor = async () => narrower;
    h.ctx.ui.confirm = async () => true;
    for (const invalid of ["r0", "r01", "r1 extra", "R1", "x1"]) {
      await h.run(`revoke ${invalid}`);
      assert.equal(h.notices.at(-1), h.t.cmdHelp);
    }
    h.ctx.hasUI = false;
    await h.run(`edit ${id}`);
    h.ctx.hasUI = true;
    h.ctx.ui.confirm = async () => { h.ctx.cwd = h.dir; return true; };
    await h.run(`edit ${id}`);
    h.ctx.cwd = h.project;
    h.ctx.ui.confirm = async () => { h.ctx.sessionManager = { getSessionId: () => "new" }; return true; };
    await h.run(`edit ${id}`);
    h.ctx.sessionManager = { getSessionId: () => "s" };
    h.ctx.ui.confirm = async () => { h.lifetimes.end("s"); return true; };
    await h.run(`edit ${id}`);
    h.ctx.ui.confirm = async () => true;
    h.ctx.ui.editor = async () => "hide\nthis";
    await h.run(`edit ${id}`);
    assert.deepEqual(h.managed().map(entry => entry.rule.text), [original]);
    h.ctx.ui.editor = async () => narrower;
    await h.run(`edit ${id}`);
    assert.deepEqual(h.managed().map(entry => entry.rule.text), [narrower]);
  });
});

test("suggestions list filters by reviewer, never prefills an activity as authority, and saves only the selected rule", async () => {
  await withTemporaryHome(async home => {
    const h = setup(home, "zh");
    h.record();
    h.record("inspect-service-status");
    h.record("read-system-logs", "@current");
    const menus: string[][] = [];
    h.ctx.ui.select = async (_, labels) => {
      menus.push(labels);
      return menus.length === 1 ? labels.findIndex(label => label.includes("read-container-logs")) : h.t.ruleProject;
    };
    let prefill: string | undefined;
    h.ctx.ui.editor = async (title, draft) => {
      if (title === h.t.ruleExample) return example;
      prefill = draft;
      return narrower;
    };
    h.ctx.ui.confirm = async () => true;
    await h.run("suggestions");
    const list = menus[0].join("\n");
    for (const item of ["read-container-logs", "inspect-service-status", scope]) assert.ok(list.includes(item));
    assert.ok(!list.includes("read-system-logs"));
    assert.ok(!menus[1].includes(h.t.ruleGlobal));
    assert.equal(prefill, "");
    assert.deepEqual(h.managed().map(entry => entry.rule.text), [narrower]);
  });
});

test("reviewing a cross-project suggestion allows a narrower project grant and preserves the caller's decision", async () => {
  await withTemporaryHome(async home => {
    const h = setup(home);
    for (const [i, project] of [h.project, h.dir, h.project, path.dirname(h.dir), h.project].entries()) {
      h.rules.record({ project, scope, model: h.model, activity: "read-container-logs" }, `s${i}`);
    }
    const suggestion = h.rules.suggestions(h.project, h.model).find(item => item.level === "global")!;
    assert.ok(suggestion);
    let options: string[] = [];
    h.ctx.ui.select = async (_, choices) => { options = choices; return h.t.ruleProject; };
    let prompt = "";
    h.ctx.ui.editor = async () => assert.fail("a complete draft needs no editor");
    h.ctx.ui.confirm = async (_, body) => { prompt = body; return true; };
    const answer = await reviewSuggestion(h.ctx, h.t, h.rules, suggestion, undefined, original, { form, command: example });
    assert.equal(answer, undefined);
    assert.ok(options.includes(h.t.ruleGlobal) && options.includes(h.t.ruleProject));
    assert.ok(prompt.includes(original) && prompt.includes(h.t.ruleProject) && prompt.includes(example));
    assert.deepEqual(h.managed().map(entry => entry.rule.text), [original]);
    assert.deepEqual(h.rules.managed(undefined, h.dir), []);
  });
});

test("storage failures warn without leaking the exception or pretending the operation succeeded", async () => {
  await withTemporaryHome(async home => {
    const h = setup(home);
    const id = h.add();
    const file = path.join(h.dir, "smart-approve-rules.json");
    fs.writeFileSync(file, "{private");
    await h.run(`promote ${id}`);
    assert.equal(h.notices.at(-1), h.t.ruleStorageError);
    assert.equal(fs.readFileSync(file, "utf-8"), "{private");
  });
});

test("inline suggestion review does not grant on dismissal, forged level, missing editor or cancellation", async () => {
  await withTemporaryHome(async home => {
    const h = setup(home);
    h.record();
    const suggestions = () => h.rules.suggestions(h.project, h.model);
    const [suggestion] = suggestions();
    assert.ok(suggestion);
    const review = (draft?: string) => reviewSuggestion(h.ctx, h.t, h.rules, suggestion, undefined, draft);
    h.ctx.ui.confirm = async () => true;
    h.ctx.ui.select = async () => h.t.ruleProject;
    await review();
    await review(suggestion.activity);
    h.ctx.ui.select = async () => h.t.ruleGlobal;
    await review(original);
    h.ctx.ui.select = async () => h.t.ruleProject;
    h.ctx.ui.editor = async () => undefined;
    await review(original);
    assert.deepEqual(h.managed(), []);
    assert.deepEqual(suggestions(), [suggestion]);
    h.ctx.ui.select = async () => h.t.suggestionLater;
    await review();
    assert.deepEqual(suggestions(), []);
    h.record("inspect-service-status");
    h.ctx.ui.select = async () => h.t.suggestionNever;
    await reviewSuggestion(h.ctx, h.t, h.rules, suggestions()[0], undefined);
    assert.deepEqual(suggestions(), []);
    assert.deepEqual(h.managed(), []);
  });
});
