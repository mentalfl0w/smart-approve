import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getI18n, type Lang } from "../i18n";
import { SessionLifetimes } from "../runtime/session";
import { SessionContextGatherer } from "../models/context";
import { testBranch, withTemporaryHome } from "../testing/host";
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
  const lifetime = h.deps.lifetimes = new SessionLifetimes(id => rules.expireWorkflows(id));
  const branch = testBranch();
  h.ctx.cwd = root;
  h.ctx.hasPendingMessages = () => false;
  h.deps.contextGatherer = new SessionContextGatherer();
  h.ctx.sessionManager = { getSessionId: () => "first", ...branch, getBranch: () => {
    const entries = [];
    for (let id = branch.getLeafId(); id;) {
      const entry = branch.getEntry(id);
      if (!entry) break;
      entries.unshift(entry);
      id = entry.parentId;
    }
    return entries;
  } };
  lifetime.input(h.ctx);
  branch.append();
  Object.assign(branch.getEntry(branch.getLeafId()!)!.message, { content: "Inspect the service logs." });
  const submit = (n: number, signal?: AbortSignal) => run(BashToolGate, h, { command: countLogs(n) }, signal);
  return { h, branch, lifetime, root, rules, submit, t: h.deps.t };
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
    const { h, rules, root, submit, t, branch } = setup(home);
    h.selectResult = t.workflowAllow(50);
    assert.ok(!(await submit(50)).isError);
    h.selectResult = t.deny;
    h.ctx.sessionManager = { getSessionId: () => "other" };
    assert.ok((await submit(10)).isError);
    h.ctx.sessionManager = { getSessionId: () => "first", ...branch };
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

test("the turn range requires its own visible choice and allow-once never raises the limit", async () => {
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
        h.confirmResult = false;
        const before = h.calls.confirmBodies.length;
        assert.ok((await run(BashToolGate, h, { command })).isError);
        const title = (h.calls.confirmBodies.length > before ? h.calls.confirmBodies : h.calls.selectBodies).at(-1)!;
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
    h.deps.modelInvoker.analyze = async () => ({ risk: "low", authorization: "in_scope", activity: "read-container-logs" });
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

test("new input cancels both a late choice and an identical queued request", async () => {
  await withTemporaryHome(async home => {
    const { h, lifetime, rules, root, submit, t } = setup(home);
    const opened = Promise.withResolvers<void>();
    const late = Promise.withResolvers<string>();
    h.ctx.ui.select = async () => { opened.resolve(); return late.promise; };
    const first = submit(50);
    await opened.promise;
    const queued = submit(50);
    lifetime.input(h.ctx);
    late.resolve(t.workflowAllow(50));
    for (const result of await Promise.all([first, queued])) assert.deepEqual(result.details, { aborted: true });
    assert.equal(h.calls.analyze, 1);
    assert.equal(h.calls.delegate, 0);
    assert.deepEqual(rules.managed("first", root), []);
  });
});

test("a late auto allow cannot outlive input", async () => {
  await withTemporaryHome(async home => {
    const { h, lifetime, submit } = setup(home);
    h.deps.config.mode = "auto";
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    h.deps.modelInvoker.analyze = async () => {
      started.resolve();
      await late.promise;
      return { risk: "low", authorization: "in_scope" };
    };
    const pending = submit(50);
    await started.promise;
    lifetime.input(h.ctx);
    late.resolve();
    assert.deepEqual((await pending).details, { aborted: true });
    assert.equal(h.calls.delegate, 0);
  });
});

test("only the current range survives, once cannot restore 50 and independent fixed grants remain", async () => {
  await withTemporaryHome(async home => {
    const { h, branch, lifetime, rules, root, submit, t } = setup(home);
    const select = h.ctx.ui.select!;
    h.ctx.ui.select = async (_, options) => options.includes(t.moreChoices) ? t.moreChoices : t.similarAllow;
    await submit(60);
    h.ctx.ui.select = select;
    h.selectResult = t.workflowAllow(50);
    await submit(50);
    branch.append("assistant");
    for (const n of [10, 1, 50, 10, 1]) await submit(n);
    assert.equal(h.calls.delegate, 7);
    assert.equal(h.calls.analyze, 2);
    lifetime.input(h.ctx);
    assert.equal(rules.managed("first", root).length, 1);
    branch.append();
    h.selectResult = t.onceAllow;
    await submit(10);
    h.selectResult = t.deny;
    assert.ok((await submit(10)).isError);
    h.selectResult = t.workflowAllow(10);
    await submit(10);
    h.selectResult = t.deny;
    await submit(5);
    assert.ok((await submit(20)).isError);
    await submit(60);
    assert.equal(h.calls.delegate, 11);
    assert.equal(h.calls.analyze, 7);
  });
});

test("a linked first message cannot enable a range while another message is queued", async () => {
  await withTemporaryHome(async home => {
    const { h, lifetime, branch, submit, t } = setup(home);
    lifetime.input(h.ctx);
    lifetime.input(h.ctx);
    let queued = true;
    h.ctx.hasPendingMessages = () => queued;
    h.selectResult = t.deny;
    for (let i = 0; i < 2; i++) {
      await submit(50);
      assert.ok(!h.selectChoices?.[0].includes(t.workflowAllow(50)));
      branch.append();
    }
    queued = false;
    h.selectResult = t.workflowAllow(50);
    await submit(50);
    assert.equal(h.calls.delegate, 1);
  });
});

test("a branch change during review or after a match cannot authorize or count a use", async () => {
  await withTemporaryHome(async home => {
    const { h, branch, rules, root, submit, t } = setup(home);
    h.selectResult = t.workflowAllow(50);
    await submit(50);
    const [grant] = rules.managed("first", root);
    const gate = new BashToolGate(h.deps);
    const result = await gate.authorize({ command: countLogs(10) }, undefined, h.ctx);
    assert.ok(result.allowed);
    branch.append();
    assert.deepEqual(result.commit?.()?.details, { aborted: true });
    assert.equal(grant.uses, 0);
    assert.deepEqual(rules.managed("first", root), []);
    h.selectResult = t.deny;
    await submit(10);
    assert.equal(h.calls.delegate, 1);
    assert.ok(!h.selectChoices?.[0].includes(t.workflowAllow(10)));
  });
});

test("missing branch support hides the range and a broken parent link invalidates an open prompt", async () => {
  await withTemporaryHome(async home => {
    const { h, branch, rules, root, submit, t } = setup(home);
    h.ctx.ui.select = async () => {
      branch.append("assistant");
      h.ctx.sessionManager!.getEntry = () => undefined;
      return t.workflowAllow(50);
    };
    assert.deepEqual((await submit(50)).details, { aborted: true });
    assert.deepEqual(rules.managed("first", root), []);
    h.ctx.sessionManager = { getSessionId: () => "first" };
    h.ctx.ui.select = async (_, choices) => {
      assert.ok(!choices.includes(t.workflowAllow(50)));
      return t.onceAllow;
    };
    await submit(50);
    assert.equal(h.calls.delegate, 1);
  });
});

test("revoking the newly saved range before dispatch also stops its first call", async () => {
  await withTemporaryHome(async home => {
    const { h, submit, t, rules, root } = setup(home);
    h.selectResult = t.workflowAllow(50);
    h.ctx.ui.notify = () => { rules.revoke("first", "r1", root); };
    assert.equal(reasonOf(await submit(50)), "grant-revoked");
    assert.equal(h.calls.delegate, 0);
    assert.deepEqual(rules.managed("first", root), []);
  });
});

test("OMP startup entries link the branch but never count as user input", async () => {
  await withTemporaryHome(async home => {
    const { h, submit, t } = setup(home);
    const chain = [
      { id: "a", parentId: null, type: "custom" },
      { id: "b", parentId: "a", type: "custom_message" },
      { id: "c", parentId: "b", type: "message", message: { role: "user" } },
    ];
    let leaf = "b";
    Object.assign(h.ctx.sessionManager!, {
      getLeafId: () => leaf,
      getEntry: (id: string) => chain.find(entry => entry.id === id),
    });
    h.selectResult = t.deny;
    await submit(50);
    assert.ok(!h.selectChoices?.[0].includes(t.workflowAllow(50)));
    leaf = "c";
    h.selectResult = t.workflowAllow(50);
    await submit(50);
    h.selectResult = t.deny;
    await submit(10);
    assert.equal(h.calls.delegate, 2);
    assert.equal(h.calls.analyze, 2);
  });
});

test("SDK queue without input retires the range even if the message is withdrawn", async () => {
  await withTemporaryHome(async home => {
    const { h, submit, t, rules, root } = setup(home);
    h.selectResult = t.workflowAllow(50);
    await submit(50);
    const [grant] = rules.managed("first", root);
    h.ctx.hasPendingMessages = () => true;
    h.selectResult = t.onceAllow;
    assert.deepEqual((await submit(10)).details, { aborted: true });
    assert.equal(h.calls.selectBodies.length, 1);
    assert.deepEqual(rules.managed("first", root), []);
    h.ctx.hasPendingMessages = () => false;
    h.selectResult = t.deny;
    assert.ok((await submit(10)).isError);
    assert.equal(grant.uses, 0);
    assert.equal(h.calls.delegate, 1);
  });
});

test("queue changes during a pipeline dialog or before dispatch discard approval", async () => {
  for (const stage of ["dialog", "dispatch"]) {
    await withTemporaryHome(async home => {
      const { h, submit, t, rules, root } = setup(home);
      let pending = false;
      h.ctx.hasPendingMessages = () => pending;
      h.ctx.ui.select = async () => {
        pending = stage === "dialog";
        return t.workflowAllow(50);
      };
      h.ctx.ui.notify = () => { pending = true; };
      assert.deepEqual((await submit(50)).details, { aborted: true });
      assert.equal(h.calls.delegate, 0);
      assert.deepEqual(rules.managed("first", root), []);
    });
  }
});

test("withdrawal leaves no delivery debt and never restores the previous range", async () => {
  await withTemporaryHome(async home => {
    const { h, lifetime, branch, submit, t } = setup(home);
    h.selectResult = t.workflowAllow(50);
    await submit(50);
    lifetime.input(h.ctx); // withdrawn before the host appends it
    h.selectResult = t.deny;
    assert.ok((await submit(10)).isError);
    assert.ok(!h.selectChoices?.[0].includes(t.workflowAllow(10)));
    lifetime.input(h.ctx);
    lifetime.delivered("first");
    branch.append();
    h.selectResult = t.workflowAllow(10);
    await submit(10);
    h.selectResult = t.deny;
    await submit(5);
    assert.ok((await submit(20)).isError);
    assert.equal(h.calls.delegate, 3);
  });
});

test("a host without queue visibility can still approve once but cannot offer a range", async () => {
  await withTemporaryHome(async home => {
    const { h, submit, t } = setup(home);
    h.ctx.hasPendingMessages = undefined;
    h.selectResult = t.onceAllow;
    await submit(50);
    assert.equal(h.calls.delegate, 1);
    assert.ok(!h.selectChoices?.[0].includes(t.workflowAllow(50)));
  });
});

for (const stage of ["queued", "delivered", "history", "unreadable"] as const) {
  test(`ordinary late session choices cannot release parallel calls when input is ${stage}`, async () => {
    await withTemporaryHome(async home => {
      const { h, lifetime, branch, t } = setup(home);
      const opened = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<string>();
      const call = () => run(BashToolGate, h, { command: "ssh ops@node-a.invalid 'docker ps'" });
      h.ctx.ui.select = async (_, choices) => {
        assert.ok(choices.includes(t.exactSession));
        opened.resolve();
        return answer.promise;
      };
      const first = call();
      await opened.promise;
      const calls = [first, call(), call()];
      if (stage === "history") branch.append();
      if (stage === "queued") h.ctx.hasPendingMessages = () => true;
      if (stage === "unreadable") h.ctx.hasPendingMessages = () => { throw new Error("queue lost"); };
      if (stage === "delivered") {
        lifetime.delivered("first");
        branch.append();
      }
      answer.resolve(t.exactSession);
      for (const result of await Promise.all(calls)) assert.deepEqual(result.details, { aborted: true });
      assert.equal(h.calls.analyze, 1);
      assert.deepEqual(h.calls.session, []);
      h.ctx.hasPendingMessages = () => false;
      h.ctx.ui.select = async () => t.deny;
      assert.ok((await call()).isError);
      assert.equal(h.calls.delegate, 0);
    });
  });
}

test("history alone cancels in-flight exact and scope matches without revoking session permissions", async () => {
  await withTemporaryHome(async home => {
    const { h, branch, rules, root, t } = setup(home);
    const gate = new BashToolGate(h.deps);
    const exact = { command: "ssh ops@node-a.invalid 'docker ps'" };
    const scoped = { command: "ssh ops@node-a.invalid 'docker logs --tail 50 web'" };
    h.selectResult = t.exactSession;
    await run(BashToolGate, h, exact);
    // Use the ordinary session option under More, not the shorter turn grant.
    h.ctx.ui.select = async (_, labels) => labels.includes(t.moreChoices) ? t.moreChoices : t.similarAllow;
    assert.ok(!(await run(BashToolGate, h, scoped)).isError);
    h.ctx.ui.select = async () => t.deny;
    const [grant] = rules.managed("first", root);
    const pending = await Promise.all([exact, scoped].map(input => gate.authorize(input, undefined, h.ctx)));
    branch.append();
    Object.assign(branch.getEntry(branch.getLeafId()!)!.message, { content: "Continue inspecting the service." });
    branch.append("assistant");
    for (const decision of pending) {
      assert.ok(decision.allowed);
      assert.deepEqual(decision.commit?.()?.details, { aborted: true });
    }
    assert.equal(grant.uses, 0);
    h.selectResult = t.deny;
    for (const input of [exact, scoped]) assert.ok(!(await run(BashToolGate, h, input)).isError);
    assert.equal(grant.uses, 1);
    assert.equal(h.calls.analyze, 4);
  });
});

test("automatic decisions track user history without requiring a workflow grant or input event", async () => {
  await withTemporaryHome(async home => {
    const { h, branch, lifetime } = setup(home);
    lifetime.invalidateTurn("first");
    h.deps.config.mode = "auto";
    h.deps.modelInvoker.analyze = async () => ({ risk: "low", authorization: "in_scope" });
    const gate = new BashToolGate(h.deps);
    const authorize = () => gate.authorize({ command: "ssh ops@node-a.invalid 'docker ps'" }, undefined, h.ctx);
    const current = await authorize();
    assert.ok(current.allowed);
    branch.append("assistant");
    branch.append("toolResult");
    assert.equal(current.commit?.(), undefined);
    const old = await authorize();
    assert.ok(old.allowed);
    branch.append();
    assert.deepEqual(old.commit?.()?.details, { aborted: true });
  });
});

test("a queue change after model review invalidates an automatic allow before dispatch", async () => {
  await withTemporaryHome(async home => {
    const { h } = setup(home);
    h.deps.config.mode = "auto";
    h.deps.modelInvoker.analyze = async () => ({ risk: "low", authorization: "in_scope" });
    const gate = new BashToolGate(h.deps);
    const result = await gate.authorize({ command: "ssh ops@node-a.invalid 'docker ps'" }, undefined, h.ctx);
    assert.ok(result.allowed);
    h.ctx.hasPendingMessages = () => true;
    assert.deepEqual(result.commit?.()?.details, { aborted: true });
  });
});

for (const level of ["session", "project", "global"] as const) {
  test(`a revoked ${level} match cannot survive replacement before dispatch`, async () => {
    await withTemporaryHome(async home => {
      const { h, submit, t, rules, root } = setup(home);
      h.ctx.ui.select = async (_, choices) => choices.includes(t.moreChoices) ? t.moreChoices : t.similarAllow;
      await submit(50);
      const promote = () => {
        const [entry] = rules.managed("first", root);
        return level === "session" ? entry : rules.promote(entry, level, "Fixed", "first");
      };
      const original = promote();
      const pending = submit(50);
      assert.equal(h.calls.delegate, 1);
      assert.ok(rules.revoke("first", original.rule.id, root));
      rules.add("first", root, original.rule.scope, original.model, "Fixed", original.forms![0], root);
      const replacement = promote();
      assert.equal(reasonOf(await pending), "grant-revoked");
      assert.equal(original.uses, 0);
      assert.equal(replacement.uses, 0);
      assert.equal(h.calls.delegate, 1);
      await submit(50);
      assert.equal(h.calls.delegate, 2);
      assert.equal(h.calls.analyze, 1);
    });
  });
}

test("an exact permission removed between lookup and dispatch stops the call", async () => {
  await withTemporaryHome(async home => {
    const { h, submit, t } = setup(home);
    h.selectResult = t.exactSession;
    await submit(50);
    const pending = submit(50);
    h.deps.allowList.unapproved = (_, subjects) => [...subjects];
    assert.equal(reasonOf(await pending), "grant-revoked");
    assert.equal(h.calls.delegate, 1);
  });
});

test("revocation during the save notification stops the first fixed call", async () => {
  await withTemporaryHome(async home => {
    const { h, submit, t, root, rules } = setup(home);
    h.ctx.ui.select = async (_, choices) => choices.includes(t.moreChoices) ? t.moreChoices : t.similarAllow;
    h.ctx.ui.notify = () => { rules.revoke("first", "r1", root); };
    assert.equal(reasonOf(await submit(50)), "grant-revoked");
    assert.equal(h.calls.delegate, 0);
  });
});
