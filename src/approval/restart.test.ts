import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionLifetimes } from "../runtime/session";
import { testBranch, withTemporaryHome } from "../testing/host";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness, reasonOf } from "../tools/gate-harness";

const once = "I now authorize one restart of web as ops on node-a.invalid.";
const delegate = "The child may perform that restart.";
const deny = "Investigate web. Do not restart it.";
const command = "ssh ops@node-a.invalid 'docker restart web'";

function session(key: object, kind: "main" | "sub" = "main", allowed = true) {
  const h = makeHarness({ mode: "auto", autoInHeadless: true }, { isAllowed: allowed, hasUI: kind === "main" });
  const life = h.deps.lifetimes = new SessionLifetimes(() => {});
  const branch = testBranch();
  h.ctx.agent = { kind };
  h.ctx.hasPendingMessages = () => false;
  h.ctx.sessionManager = { ...branch, getSessionId: () => kind, getArtifactManager: () => key };
  life.linkTask(h.ctx);
  h.confirmResult = false;
  const gate = new BashToolGate(h.deps);
  function append(content: string, attribution = "user") {
    branch.append();
    const message = { role: "user", content, attribution };
    Object.assign(branch.getEntry(branch.getLeafId()!)!.message, message);
    return message;
  }
  function user(text: string, source = "interactive") {
    life.input(h.ctx, { text, source });
    life.delivered(kind, append(text));
  }
  const run = (params: Record<string, unknown> = { command }) => gate.execute(params, undefined, undefined, h.ctx);
  async function prepare(signal?: AbortSignal) {
    const result = await gate.authorize({ command }, signal, h.ctx);
    assert.ok(result.allowed && result.commit);
    return result.commit;
  }
  return { h, life, user, append, run, prepare };
}

test("a live one-use ceiling narrows only a matching restart after a ban", () => withTemporaryHome(async () => {
  for (const text of [once, "允许 ops@node-a.invalid 重启 web 一次。"]) {
    const { user, run, h } = session({});
    user(deny);
    assert.equal(reasonOf(await run()), "task-restart");
    user(text);
    for (const params of [
      { command: command.replace("web", "api") }, { command: command.replace("ops@", "admin@") },
      { command: command.replace("node-a", "node-b") }, { command, async: true }, { command, name: "service" },
      { command: "docker restart web" }, { command: "ssh ops@node-a.invalid 'docker restart web; docker restart web'" },
      { command: "ssh ops@node-a.invalid 'docker logs --tail 10 web; docker restart web'" },
    ]) assert.equal(reasonOf(await run(params)), "task-restart", params.command);
    assert.equal(h.calls.delegate, 0);
    await run();
    assert.equal(h.calls.delegate, 1);
    await run();
    user("Format as a table.");
    await run();
    assert.equal(h.calls.delegate, 1);
    assert.equal(h.calls.confirmBodies.length, 2);
    assert.equal(h.calls.analyze, 0);
  }
}));

test("the ceiling alone never grants a restart or stores a broader approval", () => withTemporaryHome(async () => {
  const { h, user, run } = session({}, "main", false);
  user(once);
  await run();
  assert.equal(h.calls.delegate, 0);
  h.confirmResult = true;
  await run();
  h.confirmResult = false;
  await run();
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.confirmBodies.length, 3);
  assert.equal(h.calls.analyze, 0);
  assert.deepEqual([h.calls.session, h.calls.permanent], [[], []]);
}));

test("parent and child share one commit even if 32 authorizations have already returned", () => withTemporaryHome(async () => {
  for (const first of ["main", "sub"]) {
    const key = {};
    const main = session(key);
    const child = session(key, "sub");
    main.user(once, "rpc");
    assert.equal(reasonOf(await child.run()), "task-restart");
    main.user(delegate, "rpc");
    const both = first === "main" ? [main, child] : [child, main];
    const approvals = Array.from({ length: 32 }, (_, i) => both[i % 2].prepare());
    const commits = await Promise.all(approvals);
    assert.equal(commits[0](), undefined);
    for (const commit of commits) assert.deepEqual(commit()?.details, { aborted: true });
    await main.run();
    await child.run();
    assert.equal(main.h.calls.confirmBodies.length, 1);
    assert.equal(main.h.calls.delegate + child.h.calls.delegate, 0);
    assert.equal(main.h.calls.analyze + child.h.calls.analyze, 0);
  }
}));

test("simultaneous requests reach the recording host at most once", () => withTemporaryHome(async () => {
  const key = {};
  const main = session(key);
  const child = session(key, "sub");
  main.user(once);
  main.user(delegate);
  await Promise.all(Array.from({ length: 32 }, (_, i) => (i % 2 ? main : child).run()));
  assert.equal(main.h.calls.delegate + child.h.calls.delegate, 1);
  main.user("The child may perform that restart.");
  await child.run();
  await main.run();
  assert.equal(main.h.calls.delegate + child.h.calls.delegate, 1);
}));

test("history, mismatched delivery and extension input never restore a use", () => withTemporaryHome(async () => {
  for (const variant of ["history", "extension", "synthetic", "different", "agent", "queue", "rewind"]) {
    const { h, life, user, append, run } = session({});
    if (variant === "history") append(once);
    else if (variant === "extension") user(once, "extension");
    else if (variant === "rewind" || variant === "queue") {
      user(once);
      await run();
      if (variant === "rewind") {
        const branch = testBranch();
        branch.append();
        Object.assign(branch.getEntry("1")!.message, { content: once });
        Object.assign(h.ctx.sessionManager!, branch);
      } else {
        life.input(h.ctx, { text: once, source: "rpc" });
        await run();
        user("Continue.");
      }
    } else {
      life.input(h.ctx, { text: variant === "different" ? "Continue." : once, source: "rpc" });
      const msg = append(once);
      life.delivered("main", { ...msg, synthetic: variant === "synthetic", attribution: variant === "agent" ? "agent" : "user" });
    }
    const before = h.calls.delegate;
    await run();
    assert.equal(h.calls.delegate, before, variant);
  }
}));

test("a new instruction invalidates both sides of an old decision, even at the same target", () => withTemporaryHome(async () => {
  const key = {};
  const main = session(key);
  const child = session(key, "sub");
  main.user(once);
  main.user(delegate);
  const stale = await Promise.all([main.prepare(), child.prepare()]);
  main.user(once);
  for (const commit of stale) assert.deepEqual(commit()?.details, { aborted: true });
  assert.equal(reasonOf(await child.run()), "task-restart");
  const ready = await main.prepare();
  main.append(deny);
  assert.deepEqual(ready()?.details, { aborted: true });
  assert.equal(reasonOf(await main.run()), "task-restart");
}));

test("cancellation and revoked evidence precede consumption, native failure never refunds it", () => withTemporaryHome(async () => {
  const { h, user, prepare, run } = session({});
  user(once);
  const cancel = new AbortController();
  const pending = await prepare(cancel.signal);
  cancel.abort();
  assert.deepEqual(pending()?.details, { aborted: true });
  const revoked = await prepare();
  const original = h.deps.allowList.unapproved;
  h.deps.allowList.unapproved = (_, keys) => [...keys];
  assert.equal(reasonOf(revoked()!), "grant-revoked");
  h.deps.allowList.unapproved = original;
  let dispatches = 0;
  h.ctx.invokeTool = async () => { dispatches++; throw new Error("unknown outcome"); };
  await assert.rejects(run(), /unknown outcome/);
  await run();
  assert.equal(dispatches, 1);
  assert.equal(h.calls.confirmBodies.length, 1);
}));

test("a restart ban cannot erase an opening log restriction", () => withTemporaryHome(async () => {
  const { user, run, h } = session({});
  user("No more log reads. Do not restart it.");
  assert.equal(reasonOf(await run()), "task-restart");
  assert.equal(reasonOf(await run({ command: "docker logs --tail 5 web" })), "task-limit");
  assert.equal(h.calls.delegate, 0);
}));

test("an explicitly delegated child may ask the main operator once without copying permission", () => withTemporaryHome(async () => {
  const key = {};
  const main = session(key, "main", false);
  const child = session(key, "sub", false);
  child.h.ctx.agent!.id = "ops-child";
  const prompts: string[] = [];
  main.h.ctx.ui.approve = async prompt => {
    assert.equal(prompt.session, undefined);
    assert.ok(prompt.full.includes(command));
    assert.ok(prompt.full.includes("subagent = ops-child"));
    assert.ok(prompt.full.includes(JSON.stringify(child.h.ctx.cwd)));
    prompts.push(prompt.full);
    return "once";
  };
  main.user(once);
  await child.run();
  assert.equal(prompts.length, 0);
  main.user("允许子代理执行这次重启。");
  await Promise.all([child.run(), child.run(), child.run()]);
  assert.equal(prompts.length, 1);
  assert.equal(child.h.calls.delegate, 1);
  delete main.h.ctx.ui.approve;
  await main.run();
  await child.run();
  assert.equal(main.h.calls.confirmBodies.length, 1);
  assert.equal(main.h.calls.delegate, 0);
  assert.equal(child.h.calls.delegate, 1);
  for (const h of [main.h, child.h]) {
    assert.equal(h.calls.analyze, 0);
    assert.deepEqual([h.calls.session, h.calls.permanent], [[], []]);
  }
}));

test("only the live parent can decide and a child cannot keep asking after denial", () => withTemporaryHome(async () => {
  for (const variant of ["no-ui", "decline", "session", "late", "unrelated"]) {
    const key = {};
    const main = session(key, "main", false);
    const child = session(key, "sub", false);
    let prompts = 0;
    main.h.ctx.hasUI = variant !== "no-ui";
    main.h.ctx.ui.approve = async () => {
      prompts++;
      if (variant === "late") main.user(deny);
      return variant === "decline" ? "deny" : variant === "session" ? "session" : "once";
    };
    main.user(once);
    if (variant === "unrelated") main.user("Investigate another service.");
    main.user(delegate);
    await child.run();
    await child.run();
    assert.equal(prompts, variant === "no-ui" || variant === "unrelated" ? 0 : 1, variant);
    assert.equal(child.h.calls.delegate, 0, variant);
    assert.deepEqual(child.h.calls.session, []);
    assert.deepEqual(child.h.calls.permanent, []);
  }
}));

test("options before a Compose subcommand do not hide either restriction", () => withTemporaryHome(async () => {
  const { user, run, h } = session({});
  user("No more log reads. Do not restart it.");
  for (const options of ["-f stack.yaml", "--project-name sample"]) {
    for (const op of ["restart", "logs"]) {
      const body = `docker compose ${options} ${op} web`;
      for (const command of [body, `ssh ops@node-a.invalid '${body}'`]) {
        assert.equal(reasonOf(await run({ command })), op === "restart" ? "task-restart" : "task-limit", command);
      }
    }
  }
  assert.equal(h.calls.delegate, 0);
}));
