import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { test } from "node:test";
import { SessionLifetimes } from "../runtime/session";
import { SessionContextGatherer } from "../models/context";
import { testBranch, withTemporaryHome } from "../testing/host";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness, reasonOf, run } from "../tools/gate-harness";
import type { RiskAnalysis } from "../types";
import { SemanticRules } from "./semantic";
import { inspectCommand } from "./semantic-scope";

const ssh = (body: string) => `ssh ops@node-a.invalid '${body}'`;
const ps = ssh("docker ps"), logs = ssh("journalctl -n 50");
const pair = ssh("docker ps; journalctl -n 10");

function setup(home: string, mode: "auto" | "interactive" = "interactive", analyzeResult?: RiskAnalysis | null) {
  const h = makeHarness({ mode, autoAskOnDeny: !!analyzeResult }, { analyzeResult });
  const { ctx, deps, calls } = h;
  const root = ctx.cwd = realpathSync(home);
  const rules = deps.rules = new SemanticRules(root);
  const life = deps.lifetimes = new SessionLifetimes(id => rules.expireWorkflows(id));
  const branch = testBranch();
  deps.contextGatherer = new SessionContextGatherer();
  ctx.sessionManager = { getSessionId: () => "s", ...branch, getBranch: () => {
    const entries = [];
    for (let id = branch.getLeafId(); id;) {
      const entry = branch.getEntry(id);
      if (!entry) break;
      entries.unshift(entry);
      id = entry.parentId;
    }
    return entries;
  } };
  ctx.hasPendingMessages = () => false;
  life.input(ctx);
  branch.append();
  Object.assign(branch.getEntry(branch.getLeafId()!)!.message, { content: "Inspect the service logs." });
  const delegated: unknown[] = [];
  const invoke = h.dispatch;
  h.dispatch = input => { delegated.push(input); return invoke(input); };
  const { t } = deps;
  const select = ctx.ui.select!;
  ctx.ui.select = async (title, labels, options) => {
    const choice = await select(title, labels, options);
    return typeof choice === "string" && !labels.includes(choice) && labels.includes(t.moreChoices)
      ? t.moreChoices : choice;
  };
  h.confirmResult = false;
  const send = (command: string, extra = {}) => run(BashToolGate, h, { command, ...extra });
  const grant = async (commands: string[], choice = t.turnReadsAllow) => {
    h.selectResult = choice;
    for (const command of commands) {
      const before = calls.selectBodies.length;
      assert.ok(!(await send(command)).isError, command);
      assert.ok(calls.selectBodies.length > before);
      assert.ok(h.selectChoices?.[0].includes(choice), choice);
    }
    h.selectResult = t.deny;
  };
  return { h, life, branch, calls, rules, t, delegated, send, grant, live: () => rules.managed("s", root) };
}

for (const mode of ["interactive", "auto"] as const) {
  test(`${mode}: two human turn grants cover a smaller SSH pair, singles and reverse order`, async () => {
    await withTemporaryHome(async home => {
      const { h, calls, delegated, grant, send } = setup(home, mode, { authorization: "out_of_scope", risk: "high" });
      await grant([ps, logs]);
      const menus = calls.selectBodies.length;
      const reuse = [pair, ps, ssh("journalctl -n 10"), ssh("journalctl -n 10; docker ps")];
      for (const command of reuse) assert.ok(!(await send(command)).isError);
      h.deps.config.mode = mode === "interactive" ? "auto" : "interactive";
      assert.ok(!(await send(pair)).isError);
      assert.deepEqual(delegated, [ps, logs, ...reuse, pair].map(command => ({ command })));
      assert.equal(calls.analyze, 2);
      assert.equal(calls.selectBodies.length, menus);
    });
  });
}

test("an auto fallback lets a person grant a group, but model approval creates no turn grant", async () => {
  await withTemporaryHome(async home => {
    const manual = setup(home, "auto", null);
    await manual.grant([pair]);
    for (const command of [ps, ssh("journalctl -n 5")]) assert.ok(!(await manual.send(command)).isError);
    assert.equal(manual.calls.analyze, 1);
    const auto = setup(home, "auto");
    for (let i = 0; i < 2; i++) assert.ok(!(await auto.send(pair)).isError);
    assert.equal(auto.calls.analyze, 2);
    assert.equal(auto.calls.selectBodies.length, 0);
    assert.deepEqual(auto.live(), []);
  });
});

test("ordinary exact and similar session choices never opt in to composing reads", async () => {
  await withTemporaryHome(async home => {
    for (const choice of ["exactSession", "similarAllow"] as const) {
      const { grant, t, send, calls } = setup(home);
      await grant([ps, logs], t[choice]);
      assert.ok((await send(pair.replace("10", "50"))).isError);
      assert.equal(calls.delegate, 2);
    }
  });
});

test("turn reads cannot change targets, limits, control flow, multiplicity or invocation shape", async () => {
  await withTemporaryHome(async home => {
    const { grant, send, calls } = setup(home);
    await grant([ps, logs]);
    for (const command of [pair.replace("node-a", "node-b"), pair.replace("ops@", "dev@"), pair.replace("10", "51"),
      pair.replace(";", " |"), pair.replace(";", " &&"), ssh("docker ps; docker ps"),
      ssh("journalctl -n 10; journalctl --lines=5"), `${ps}; ${logs}`]) {
      assert.ok((await send(command)).isError, command);
    }
    for (const extra of [{ pty: true }, { async: true }, { notify: "channel" }, { name: "probe" },
      { timeout: 0 }, { unknown: true }]) {
      assert.ok((await send(pair, extra)).isError, JSON.stringify(extra));
    }
    assert.equal(calls.delegate, 2);
  });
});

test("the prompt identifies the first uncovered read in the submitted order", async () => {
  await withTemporaryHome(async home => {
    const { h, grant, send, t } = setup(home);
    await grant([ps]);
    for (const [command, index] of [[pair, 2], [ssh("journalctl -n 10; docker ps"), 1]] as const) {
      assert.ok((await send(command)).isError);
      assert.ok(h.selectTitle?.includes(t.turnReadMiss(index)));
      assert.ok(h.selectTitle?.includes(t.turnReadsDisclosure));
    }
  });
});

test("a shared host input cannot change between a turn hit and commit", async () => {
  await withTemporaryHome(async home => {
    const { h, grant, live } = setup(home);
    await grant([pair]);
    for (const change of [{ command: pair.replace("10", "51") }, { timeout: 10 }, { unknown: true }]) {
      const input: Record<string, unknown> = { command: pair, timeout: undefined };
      const ready = await new BashToolGate(h.deps).authorize(input, undefined, h.ctx);
      assert.ok(ready.allowed && ready.commit);
      // Swapping an undefined option for a new key preserves the property count.
      if ("unknown" in change) delete input.timeout;
      Object.assign(input, change);
      const stopped = ready.commit();
      assert.ok(stopped && reasonOf(stopped) === "target-changed");
    }
    assert.equal(live()[0].uses, 0);
  });
});

test("revoking either source before commit stops the whole pair without charging either grant", async () => {
  await withTemporaryHome(async home => {
    for (const index of [0, 1]) {
      const { h, grant, rules, live, calls } = setup(home);
      await grant([ps, logs]);
      const sources = live();
      const ready = await new BashToolGate(h.deps).authorize({ command: pair }, undefined, h.ctx);
      assert.ok(ready.allowed && ready.commit);
      assert.ok(rules.revoke("s", sources[index].rule.id));
      assert.ok(ready.commit()?.isError);
      assert.deepEqual(sources.map(entry => entry.uses), [0, 0]);
      assert.equal(calls.delegate, 2);
    }
  });
});

test("new input expires the group immediately, even before another user entry lands", async () => {
  await withTemporaryHome(async home => {
    const { h, life, branch, grant, send, live, calls, t } = setup(home);
    await grant([pair]);
    const ready = await new BashToolGate(h.deps).authorize({ command: ps }, undefined, h.ctx);
    assert.ok(ready.allowed && ready.commit);
    life.input(h.ctx);
    assert.deepEqual(ready.commit()?.details, { aborted: true });
    assert.deepEqual(live(), []);
    h.selectResult = t.turnReadsAllow;
    assert.ok((await send(pair)).isError);
    branch.append();
    h.selectResult = t.deny;
    assert.ok((await send(ps)).isError);
    assert.equal(calls.delegate, 1);
  });
});

const preview = (source = 50, lines = 20) => `journalctl -n ${source} | head -${lines}`;
for (const mode of ["interactive", "auto"] as const) {
  test(`${mode}: one complete preview grant composes, with no approval of the unfiltered read`, async () => {
    await withTemporaryHome(async home => {
      const { h, grant, send, calls, t, delegated } = setup(home, mode, { authorization: "unclear" });
      await grant([ssh(preview()), ps]);
      for (const body of [preview(50, 10), "docker ps; " + preview(30, 5), preview(40, 8) + "; docker ps"]) {
        assert.ok(!(await send(ssh(body))).isError, body);
      }
      assert.equal(calls.analyze, 2);
      assert.equal(calls.selectBodies.length, 2);
      const denied = [logs, ssh(preview(51, 1)), ssh(preview(1, 21)), ssh(preview().replace("head", "tail")),
        ssh("docker ps; " + preview(10, 21)), ssh(preview()).replace("ops@", "dev@"),
        ssh(preview()).replace("node-a", "node-b"), ssh(preview()).replace("ssh ", "ssh -p 22 "),
        logs + " | head -20", ssh(preview()) + " > out", ssh(preview() + "; touch out")];
      for (const command of denied) assert.ok((await send(command)).isError, command);
      assert.equal(delegated.length, 5);
      assert.ok((await send(ssh("docker ps; " + preview(10, 21)))).isError);
      assert.ok(h.selectTitle?.includes(t.turnReadMiss(2)));
    });
  });
}

test("independent upper bounds cannot be pooled, and a group never grants the raw producer", async () => {
  await withTemporaryHome(async home => {
    const { grant, send } = setup(home);
    await grant([ssh(preview(50, 5)), ssh("docker ps; " + preview(20, 10))]);
    assert.ok(!(await send(ssh(preview(10, 9)))).isError);
    assert.ok(!(await send(ssh(preview(49, 5)))).isError);
    assert.ok((await send(ssh(preview(49, 9)))).isError);
    assert.ok((await send(logs)).isError);
  });
});

test("a fixed, raw or count grant cannot silently enable preview composition", async () => {
  await withTemporaryHome(async home => {
    const { grant, send, t } = setup(home);
    await grant([ssh(preview())], t.similarAllow);
    await grant([logs, ps]);
    assert.ok((await send(ssh(preview(50, 10)))).isError);
    assert.ok((await send(ssh(preview() + "; docker ps"))).isError);
    await grant([ssh("docker logs --tail 50 web | wc -l")], t.workflowAllow(50));
    assert.ok((await send(ssh("docker logs --tail 10 web | head -5"))).isError);
  });
});

test("a grouped preview rechecks revocation and new input at dispatch", async () => {
  await withTemporaryHome(async home => {
    for (const reason of ["revoke", "input"]) {
      const { h, grant, rules, live, life } = setup(home);
      await grant([ps, ssh(preview())]);
      const call = { command: ssh("docker ps; " + preview(40, 10)) };
      const prepared = await new BashToolGate(h.deps).authorize(call, undefined, h.ctx);
      assert.ok(prepared.allowed && prepared.commit);
      const grants = live();
      if (reason === "revoke") assert.ok(rules.revoke("s", grants[1].rule.id));
      else life.input(h.ctx, { source: "interactive", text: "Stop." });
      assert.ok(prepared.commit());
      assert.deepEqual(grants.map(g => g.uses), [0, 0]);
    }
  });
});

test("pipeline grants exclude unknown tool options and reject a late change of keys", async () => {
  await withTemporaryHome(async home => {
    const { grant, send, h, live, t } = setup(home);
    for (const [command, label] of [[ssh(preview()), t.turnReadsAllow],
      [ssh("docker logs --tail 50 web | wc -l"), t.workflowAllow(50)]]) {
      await grant([command], label);
      for (const extra of [{ unknown: true }, { pty: true }, { async: true }, { notify: "x" }, { timeout: 0 }]) {
        assert.ok((await send(command, extra)).isError);
      }
      const input: Record<string, unknown> = { command, timeout: undefined };
      const prepared = await new BashToolGate(h.deps).authorize(input, undefined, h.ctx);
      assert.ok(prepared.allowed && prepared.commit);
      delete input.timeout;
      input.unknown = true;
      assert.ok(prepared.commit());
      assert.ok(live().every(item => !item.uses));
    }
  });
});

for (const task of [false, true]) for (const count of [false, true]) {
  test(`workflow grants stay private until dispatch (task=${task}, count=${count})`, () => withTemporaryHome(async home => {
    const { h, t, send, live, calls } = setup(home);
    h.deps.config.taskScopedApprovals = task;
    const original = ssh("docker logs --tail 50 web" + (count ? " | wc -l" : ""));
    const args = { command: original };
    h.selectResult = count ? t.workflowAllow(50) : task ? t.taskReadAllow : t.turnReadsAllow;
    const first = await new BashToolGate(h.deps).authorize(args, undefined, h.ctx);
    assert.ok(first.allowed && first.commit);
    assert.equal(live().length, 0);
    h.selectResult = t.deny;
    const waiting = send(original);
    args.command = original.replace("web", "api");
    assert.ok(first.commit());
    assert.ok((await waiting).isError);
    args.command = original;
    assert.ok(first.commit(), "a failed dispatch cannot publish a grant on retry");
    assert.ok((await send(original)).isError);
    assert.equal(live().length, 0);
    assert.equal(calls.delegate, 0);
  }));
}

test("cancelling a prepared grant unblocks the next waiter without sharing it", () => withTemporaryHome(async home => {
  const { h, t, send, live, calls } = setup(home);
  const controller = new AbortController();
  h.selectResult = t.turnReadsAllow;
  const first = await new BashToolGate(h.deps).authorize({ command: ps }, controller.signal, h.ctx);
  assert.ok(first.allowed && first.commit);
  h.selectResult = t.deny;
  const second = send(ps);
  controller.abort();
  assert.ok((await second).isError);
  assert.ok(first.commit());
  assert.equal(live().length, 0);
  assert.equal(calls.delegate, 0);
}));

test("a count-only approval never gives access to raw logs", () => withTemporaryHome(async home => {
  const { grant, send, t } = setup(home);
  await grant([ssh("docker logs --tail 50 web | wc -l")], t.workflowAllow(50));
  assert.ok(!(await send(ssh("docker logs --tail 10 web | wc -l"))).isError);
  for (const flag of ["--tail 10", "--tail=10", "-n 10"]) {
    assert.ok((await send(ssh("docker logs " + flag + " web"))).isError);
  }
}));

test("a legacy raw turn grant does not imply a remote count", () => withTemporaryHome(async home => {
  const { h, rules, send, t, live } = setup(home);
  const { inspectCommand } = await import("./semantic-scope");
  const raw = ssh("docker logs --tail 50 web");
  const { scope, turnReads } = inspectCommand(raw);
  assert.ok(scope && turnReads && h.ctx.cwd);
  rules.add("s", h.ctx.cwd, scope, h.deps.config.model, "Legacy", turnReads, h.ctx.cwd);
  h.selectResult = t.deny;
  assert.ok(!(await send(raw)).isError);
  assert.equal(live()[0].uses, 1);
  for (const flag of ["--tail 10", "--tail=10", "-n 10"]) {
    assert.ok((await send(ssh("docker logs " + flag + " web | wc -l"))).isError);
  }
  assert.equal(live()[0].uses, 1);
}));

test("a restored scope cannot override a prohibition or turn one confirmation into reusable consent", () => withTemporaryHome(async home => {
  const { h, rules, send, t, live, calls } = setup(home);
  const raw = ssh("docker logs --tail 50 web");
  const { scope, turnReads } = inspectCommand(raw);
  assert.ok(scope && turnReads && h.ctx.cwd);
  rules.add("s", h.ctx.cwd, scope, h.deps.config.model, "Legacy", turnReads, h.ctx.cwd);

  let authorization: RiskAnalysis["authorization"] = "prohibited";
  h.deps.modelInvoker.analyze = async () => {
    calls.analyze++;
    return { risk: "low", authorization };
  };
  h.selectResult = t.onceAllow;
  assert.ok((await send(raw)).isError);
  assert.equal(calls.selectBodies.length, 0);
  assert.equal(calls.delegate, 0);
  assert.equal(live()[0].uses, 0);

  authorization = "confirmation_required";
  h.confirmResult = true;
  assert.ok(!(await send(raw)).isError);
  assert.equal(live()[0].uses, 0);
  h.confirmResult = false;
  h.selectResult = t.deny;
  assert.ok((await send(raw)).isError);
  assert.equal(calls.delegate, 1);

  authorization = "in_scope";
  assert.ok(!(await send(raw)).isError);
  assert.equal(live()[0].uses, 1);
  assert.equal(calls.analyze, 4);
  assert.ok((await send(ssh("docker logs --tail 51 web"))).isError);
  assert.equal(calls.delegate, 2);
}));

test("a disclosed turn grant covers bounded raw and count reads until revocation", () => withTemporaryHome(async home => {
  const { h, t, grant, send, calls, rules, live } = setup(home);
  await grant([ssh("docker logs --tail 50 web")]);
  assert.ok(calls.selectBodies.some(body => body.includes(t.rawCountDisclosure)));
  const prompts = calls.selectBodies.length;
  const reviews = calls.analyze;
  for (const option of ["--tail 50", "--tail=20", "-n 1"]) {
    for (const suffix of ["", " | wc -l"]) {
      assert.ok(!(await send(ssh(`docker logs ${option} web${suffix}`))).isError);
    }
  }
  assert.equal(calls.selectBodies.length, prompts);
  assert.equal(calls.analyze, reviews);
  const count = ssh("docker logs -n 10 web | wc -l");
  for (const changed of [count.replace("10", "51"), count.replace("web", "api"),
    count.replace("ops@", "admin@"), count.replace("node-a", "node-b"), count.replace("wc -l", "wc -c")]) {
    assert.ok((await send(changed)).isError);
  }
  assert.ok((await send(count, { timeout: 5 })).isError);
  assert.ok(rules.revoke("s", live()[0].rule.id, h.ctx.cwd));
  assert.ok((await send(count)).isError);
}));

test("disclosed output choices compose once per source and preserve the host input", () => withTemporaryHome(async home => {
  const { grant, send, delegated, calls, t, h, rules, live } = setup(home);
  await grant([ssh("docker logs --tail 50 web"), ssh("docker logs --tail 20 api")]);
  assert.ok(calls.selectBodies.some(body => body.includes(t.outputConsent)));
  const prompts = calls.selectBodies.length;
  const reviews = calls.analyze;
  const count = 'docker logs -n 10 "web" | wc -l';
  const preview = "docker logs --tail 20 api | grep -i error | head -5";
  const command = ssh(count + "; " + preview);
  for (const input of [command, ssh(preview + ";  " + count), ssh("docker logs  -n 10 web|tail -n 5")]) {
    assert.ok(!(await send(input)).isError, input);
    assert.equal((delegated.at(-1) as { command: string }).command, input);
  }
  assert.equal(calls.selectBodies.length, prompts);
  assert.equal(calls.analyze, reviews);
  const ready = await new BashToolGate(h.deps).authorize({ command }, undefined, h.ctx);
  assert.ok(ready.allowed && ready.commit);
  assert.ok(rules.revoke("s", live()[0].rule.id, h.ctx.cwd));
  assert.ok(ready.commit()?.isError);
  assert.ok((await send(command)).isError);
}));

test("every source, bound and pipeline stage must qualify for output reuse", () => withTemporaryHome(async home => {
  const { grant, send, delegated } = setup(home);
  await grant([ssh("docker logs --tail 50 web"), ssh("docker logs --tail 20 api")]);
  const input = ssh("docker logs -n 10 web | wc -l; docker logs --tail 20 api | head -5");
  const before = delegated.length;
  for (const [from, to] of [["api", "web"], ["api", "db"], ["node-a", "node-b"], ["20", "21"],
    ["-5", "-21"], ["-5", "-5 file"], ["-5", "-5 > out"], ["| head", "|& head"], [";", " &&"]]) {
    assert.ok((await send(input.replace(from, to))).isError, to);
  }
  assert.ok((await send(input, { timeout: 5 })).isError);
  assert.equal(delegated.length, before);
}));

test("raw and count consent alone cannot add a preview", () => withTemporaryHome(async home => {
  const { h, rules, send, t } = setup(home);
  const { inspectCommand } = await import("./semantic-scope");
  const { scope, turnReads } = inspectCommand(ssh("docker logs --tail 50 web"));
  assert.ok(scope && turnReads && h.ctx.cwd);
  rules.add("s", h.ctx.cwd, scope, h.deps.config.model, "Legacy", { ...turnReads, rawCount: true }, h.ctx.cwd);
  h.selectResult = t.deny;
  assert.ok(!(await send(ssh("docker logs -n 10 web | wc -l"))).isError);
  assert.ok((await send(ssh("docker logs -n 10 web | head -5"))).isError);
}));

test("session caps use the source line count for equivalent Docker reads", () => withTemporaryHome(async home => {
  const { branch, life, grant, send, calls, delegated } = setup(home);
  const text = "Limit log reads to 20 lines.";
  Object.assign(branch.getEntry(branch.getLeafId()!)!.message, { content: [{ type: "text", text }], attribution: "user" });
  life.delivered("s");
  await grant([ssh("docker logs --tail 20 web")]);
  const prompts = calls.selectBodies.length;
  const reviews = calls.analyze;
  for (const args of ["--tail=20 web", '--tail 10 "web"', ' -n\t"10" web']) {
    for (const suffix of ["", " | wc -l"]) {
      const command = ssh("docker logs " + args + suffix);
      assert.ok(!(await send(command)).isError, command);
      assert.deepEqual(delegated.at(-1), { command });
    }
  }
  for (const body of [
    "docker logs --tail=21 web | wc -l", 'docker logs --tail "21" web | head -5',
    "docker logs --tail  11 web; docker logs -n 10 api", "docker logs --tail 10 --tail 30 web",
    'docker logs --tail "$N" web', 'docker logs "--tail 10" web', "docker logs --tail=all web",
  ]) assert.equal(reasonOf(await send(ssh(body))), "task-limit", body);
  assert.equal(calls.selectBodies.length, prompts);
  assert.equal(calls.analyze, reviews);
  assert.equal(delegated.length, 7);
}));
