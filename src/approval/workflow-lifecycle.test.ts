import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getI18n, type Lang } from "../i18n";
import { SessionLifetimes } from "../runtime/session";
import { withTemporaryHome } from "../testing/host";
import { countLogs } from "../testing/workflow-replay";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness, reasonOf, run } from "../tools/gate-harness";
import { SemanticRules } from "./semantic";

function setup(home: string, lang: Lang = "en") {
  const h = makeHarness();
  h.deps.lang = lang;
  h.deps.t = getI18n(lang);
  const root = realpathSync(home);
  const rules = new SemanticRules(root);
  h.deps.rules = rules;
  h.deps.lifetimes = new SessionLifetimes();
  h.ctx.cwd = root;
  h.ctx.sessionManager = { getSessionId: () => "first" };
  const submit = (n: number, signal?: AbortSignal) => run(BashToolGate, h, { command: countLogs(n) }, signal);
  return { h, root, rules, submit, t: h.deps.t };
}

test("a queued 10-line pipeline rechecks the newly confirmed 50-line range before prompting", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    const opened = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const reviewed = Promise.withResolvers<void>();
    let dialogs = 0;
    h.ctx.ui.select = async () => {
      if (++dialogs > 1) return t.deny;
      opened.resolve();
      return answer.promise;
    };
    const first = submit(50);
    await opened.promise;
    const analyze = h.deps.modelInvoker.analyze;
    h.deps.modelInvoker.analyze = async (...args) => {
      const result = await analyze(...args);
      reviewed.resolve();
      return result;
    };
    const second = submit(10);
    await reviewed.promise;
    assert.equal(h.calls.delegate, 0);
    answer.resolve(t.workflowAllow(50));
    assert.ok((await Promise.all([first, second])).every(reply => !reply.isError));
    assert.equal(dialogs, 1);
    assert.equal(h.calls.analyze, 2);
    assert.equal(h.calls.delegate, 2);
    assert.equal(rules.managed("first", root)[0].uses, 1);
  });
});

test("cancelling an open pipeline prompt discards a late range choice", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    const opened = Promise.withResolvers<void>();
    const late = Promise.withResolvers<string>();
    h.ctx.ui.select = async () => { opened.resolve(); return late.promise; };
    const controller = new AbortController();
    const pending = submit(50, controller.signal);
    await opened.promise;
    controller.abort();
    assert.deepEqual((await pending).details, { aborted: true });
    late.resolve(t.workflowAllow(50));
    h.ctx.ui.select = async () => t.deny;
    assert.ok((await submit(10)).isError);
    assert.deepEqual(rules.managed("first", root), []);
    assert.equal(h.calls.delegate, 0);
  });
});

test("a failed range save grants nothing and a later fixed choice stays fixed", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    const add = rules.add.bind(rules);
    rules.add = () => { throw new Error("save failed"); };
    h.selectResult = t.workflowAllow(50);
    assert.equal(reasonOf(await submit(50)), "grant-revoked");
    assert.equal(h.calls.delegate, 0);
    assert.deepEqual(rules.managed("first", root), []);
    assert.deepEqual([...h.calls.session, ...h.calls.permanent], []);

    rules.add = add;
    const menus: string[][] = [];
    h.ctx.ui.select = async (_, choices) => {
      menus.push(choices);
      return menus.length === 1 ? t.moreChoices : t.similarAllow;
    };
    assert.ok(!(await submit(50)).isError);
    assert.ok(menus[0].includes(t.workflowAllow(50)) && !menus[0].includes(t.similarAllow));
    assert.ok(menus[1].includes(t.similarAllow) && !menus[1].includes(t.workflowAllow(50)));
    h.ctx.ui.select = async () => t.deny;
    assert.ok((await submit(10)).isError);
    assert.equal(h.calls.delegate, 1);
  });
});

test("revoking a pipeline between lookup and use blocks delegation without counting a hit", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    h.selectResult = t.workflowAllow(50);
    assert.ok(!(await submit(50)).isError);
    const [grant] = rules.managed("first", root);
    const use = rules.use.bind(rules);
    rules.use = (entry, session) => {
      rules.revoke(session, entry.rule.id);
      use(entry, session);
    };
    assert.equal(reasonOf(await submit(10)), "grant-revoked");
    assert.equal(grant.uses, 0);
    assert.equal(h.calls.delegate, 1);
    assert.equal(h.calls.analyze, 1);
    assert.deepEqual(rules.managed("first", root), []);
  });
});

test("pipeline ranges stay bound to the session, workspace, reviewer and interactive UI", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    h.selectResult = t.workflowAllow(50);
    assert.ok(!(await submit(50)).isError);
    h.selectResult = t.deny;
    h.ctx.sessionManager = { getSessionId: () => "other" };
    assert.ok((await submit(10)).isError);
    h.ctx.sessionManager = { getSessionId: () => "first" };
    h.ctx.cwd = join(root, ".omp");
    assert.ok((await submit(10)).isError);
    h.ctx.cwd = root;
    h.deps.config.model = "@current";
    assert.ok((await submit(10)).isError);
    h.deps.config.model = "@tiny";
    h.ctx.hasUI = false;
    assert.ok((await submit(10)).isError);
    h.ctx.hasUI = true;
    h.deps.config.llmAnalysis = false;
    h.deps.config.mode = "auto";
    assert.ok((await submit(10)).isError);
    assert.equal(rules.managed("first", root)[0].uses, 0);
    h.deps.config.mode = "interactive";
    assert.ok(!(await submit(10)).isError);
    assert.equal(rules.managed("first", root)[0].uses, 1);
    assert.equal(h.calls.delegate, 2);
  });
});

test("the session range requires its own visible choice and allow-once never raises the limit", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    h.selectResult = t.workflowAllow(51);
    assert.ok((await submit(50)).isError);
    assert.deepEqual(h.selectChoices, [[t.onceAllow, t.exactSession, t.workflowAllow(50), t.moreChoices, t.deny]]);
    for (const detail of [countLogs(50), root, t.workflowForm("web", 50), t.workflowDisclosure, t.ruleModel("@tiny")]) {
      assert.ok(h.selectTitle?.includes(detail), detail);
    }
    assert.deepEqual(rules.managed("first", root), []);
    h.selectResult = 2;
    assert.ok(!(await submit(50)).isError);
    h.selectResult = t.onceAllow;
    assert.ok(!(await submit(51)).isError);
    h.selectResult = t.deny;
    assert.ok((await submit(51)).isError);
    assert.ok(!(await submit(50)).isError);
    assert.equal(rules.managed("first", root).length, 1);
    assert.equal(h.calls.delegate, 3);
    assert.equal(h.calls.analyze, 4);
  });
});

for (const lang of ["zh", "en"] as const) {
  test(`the request and existing limit precede a new pipeline offer (${lang})`, async () => {
    await withTemporaryHome(async home => {
      const { h, rules, submit, t } = setup(home, lang);
      h.selectResult = t.deny;
      assert.ok((await submit(1)).isError);
      assert.ok(!h.selectChoices?.[0].includes(t.workflowAllow(1)));
      for (const n of [50, 100]) {
        h.selectResult = t.workflowAllow(n);
        assert.ok(!(await submit(n)).isError);
      }
      h.selectResult = t.deny;
      for (const max of [100, 50]) {
        assert.ok((await submit(101)).isError);
        const lines = h.calls.selectBodies.at(-1)!.split("\n");
        assert.equal(lines[1], t.scopeExceeded("--tail", 101, max));
        assert.ok(lines[2].includes(countLogs(101)));
        assert.equal(lines[3], `cwd = ${JSON.stringify(h.ctx.cwd)}`);
        assert.equal(lines[4], t.workflowDisclosure);
        assert.ok(!h.selectChoices?.[0].includes(t.extendRule));
        if (max === 100) assert.ok(rules.revoke("first", "r2"));
      }
      assert.ok(!(await submit(1)).isError);
    });
  });

  test(`local scope hints stay separate from model availability (${lang})`, async () => {
    await withTemporaryHome(async home => {
      const { h, t, submit } = setup(home, lang);
      h.selectResult = t.workflowAllow(50);
      assert.ok(!(await submit(50)).isError);
      const check = async (command: string, note: string, advice = t.modelAdvice) => {
        h.selectResult = t.deny;
        assert.ok((await run(BashToolGate, h, { command })).isError);
        const title = h.calls.selectBodies.at(-1)!;
        assert.ok(title.includes(note) && title.includes(advice), title);
        assert.equal(h.calls.delegate, 1);
      };
      await check("ssh -p 2222 -l ops \"$HOST\" 'docker ps'", t.sshScopeHint);
      await check("ssh ops@${HOST} 'docker ps'", t.sshScopeHint);
      await check("ssh ops@node-a.invalid 'docker logs --tail $N web'", t.scopeSyntax);
      await check("for x in 1; do ssh ops@node-a.invalid 'docker ps'; done", t.scopeLoop);
      await check("ssh ops@node-a.invalid 'for x in 1; do docker ps; done'", t.scopeLoop);
      await check("ssh ops@node-a.invalid 'docker ps; journalctl -n 10'", t.scopeCompound);
      await check("ssh ops@node-a.invalid 'docker ps'", t.scopeMiss);
      h.deps.modelInvoker.canAnalyze = () => false;
      const limit = t.scopeExceeded("--tail", 51, 50);
      await check(countLogs(51), limit, t.decisionSourceNoVerdict);
      h.deps.config.llmAnalysis = false;
      await check(countLogs(51), limit, t.decisionSourceAnalysisDisabled);
      h.deps.config.mode = "auto";
      await check(countLogs(51), t.scopeAuto, t.decisionSourceAnalysisDisabled);
      assert.ok(!h.calls.selectBodies.at(-1)!.includes(limit));
    });
  });
}

test("an unreadable rule store is never presented as a scope miss or new range offer", async () => {
  await withTemporaryHome(async home => {
    const { h, root, submit, t } = setup(home);
    writeFileSync(join(root, "smart-approve-rules.json"), "{");
    h.selectResult = t.workflowAllow(50);
    assert.ok((await submit(50)).isError);
    assert.ok(h.selectTitle?.includes(t.ruleStorageError));
    assert.ok(!h.selectTitle?.includes(t.scopeCompound));
    assert.ok(!h.selectChoices?.[0].includes(t.workflowAllow(50)));
    assert.equal(h.calls.delegate, 0);
  });
});

test("a host notification failure cannot turn a saved session range into a reported denial", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    h.ctx.ui.notify = () => { throw new Error("UI unavailable"); };
    h.selectResult = t.workflowAllow(50);
    assert.ok(!(await submit(50)).isError);
    h.selectResult = t.deny;
    assert.ok(!(await submit(10)).isError);
    assert.equal(rules.managed("first", root)[0].uses, 1);
    assert.equal(h.calls.delegate, 2);
  });
});

test("exact grants survive range revocation and a confirm-only UI cannot save a range", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    h.selectResult = t.exactSession;
    assert.ok(!(await submit(50)).isError);
    h.selectResult = t.workflowAllow(10);
    assert.ok(!(await submit(10)).isError);
    const [entry] = rules.managed("first", root);
    assert.equal(entry.forms?.[0].limit?.max, 10);
    h.selectResult = t.deny;
    assert.ok((await submit(11)).isError);
    assert.ok(!(await submit(1)).isError);
    assert.ok(rules.revoke("first", entry.rule.id));
    assert.ok((await submit(1)).isError);
    assert.ok(!(await submit(50)).isError);
    h.ctx.ui.select = undefined;
    h.confirmResult = true;
    assert.ok(!(await submit(10)).isError);
    assert.deepEqual(rules.managed("first", root), []);
    assert.ok(!h.calls.confirmBodies.at(-1)!.includes(t.workflowDisclosure));
  });
});

test("terminal, background and notification requests neither create nor consume pipeline ranges", async () => {
  await withTemporaryHome(async home => {
    const { h, root, rules, submit, t } = setup(home);
    const modes = [{ pty: true }, { async: true }, { notify: "count" }, { name: "logs" }];
    for (const mode of modes) {
      h.selectResult = t.workflowAllow(50);
      assert.ok((await run(BashToolGate, h, { command: countLogs(50), ...mode })).isError);
      assert.ok(!h.selectChoices?.[0].includes(t.workflowAllow(50)));
    }
    assert.deepEqual(rules.managed("first", root), []);
    assert.ok(!(await submit(50)).isError);
    h.selectResult = t.deny;
    for (const mode of modes) {
      assert.ok((await run(BashToolGate, h, { command: countLogs(10), ...mode })).isError);
    }
    assert.equal(rules.managed("first", root)[0].uses, 0);
    assert.ok(!(await run(BashToolGate, h, { command: countLogs(10), pty: false, notify: "" })).isError);
    assert.equal(h.calls.delegate, 2);
    assert.equal(h.calls.analyze, 2 * modes.length + 1);
  });
});

test("an activity may be counted locally without persisting the pipeline permission", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, submit, t } = setup(home);
    h.deps.modelInvoker.analyze = async () => ({ risk: "low", recommend: "allow", activity: "read-container-logs" });
    h.selectResult = t.workflowAllow(50);
    assert.ok(!(await submit(50)).isError);
    rules.endSession("first");
    assert.deepEqual(rules.managed("first", root), []);
    assert.ok(!existsSync(join(root, "smart-approve-rules.json")));
    const history = readFileSync(join(root, "smart-approve-history.json"), "utf8");
    assert.ok(history.includes("ops@node-a.invalid"));
    assert.doesNotMatch(history, /--tail|docker-tail-wc-v1|web/);
    h.selectResult = t.deny;
    assert.ok((await submit(10)).isError);
  });
});

test("pipeline timeout is displayed and matched even when the container is named node", async () => {
  await withTemporaryHome(async home => {
    const { h, rules, root, t } = setup(home);
    const call = (n: number, timeout?: number) =>
      run(BashToolGate, h, { command: countLogs(n).replace("web", "node"), timeout });
    h.selectResult = t.workflowAllow(50);
    assert.ok(!(await call(50, 30)).isError);
    assert.ok(h.selectTitle?.includes(t.workflowForm("node", 50, 30)));
    h.selectResult = t.deny;
    assert.ok(!(await call(10, 30)).isError);
    assert.ok((await call(10)).isError);
    assert.ok((await call(10, 0)).isError);
    assert.ok((await call(51, 60)).isError);
    assert.ok(!h.selectTitle?.includes(t.scopeExceeded("--tail", 51, 50)));
    assert.equal(rules.managed("first", root)[0].uses, 1);
    assert.equal(h.calls.delegate, 2);
  });
});

test("scope setup hints explain missing prerequisites without granting permission", async () => {
  for (const lang of ["en", "zh"] as const) {
    for (const reason of ["scopeMemoryOff", "scopeSessionMissing", "scopeSelectorMissing"] as const) {
      await withTemporaryHome(async home => {
        const { h, rules, root, submit, t } = setup(home, lang);
        if (reason === "scopeMemoryOff") h.deps.config.rememberDecisions = false;
        if (reason === "scopeSessionMissing") h.ctx.sessionManager = undefined;
        if (reason === "scopeSelectorMissing") h.ctx.ui.select = undefined;
        h.selectResult = t.deny;
        h.confirmResult = false;
        assert.ok((await submit(50)).isError);
        const body = h.calls.confirmBodies.at(-1) ?? h.calls.selectBodies.at(-1);
        assert.ok(body && body.includes(t[reason]), reason);
        assert.ok(!body.includes(t.scopeSyntax));
        assert.deepEqual(rules.managed("first", root), []);
        assert.equal(h.calls.delegate, 0);
      });
    }
  }
});
