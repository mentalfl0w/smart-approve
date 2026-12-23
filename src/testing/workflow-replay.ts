import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SemanticRules } from "../approval/semantic";
import { getI18n } from "../i18n";
import { BashToolGate } from "../tools/bash-tool";
import { makeHarness, run } from "../tools/gate-harness";
import { SessionLifetimes } from "../runtime/session";
import { testBranch, makeContext } from "./host";
import { SessionContextGatherer } from "../models/context";
import type { RiskAnalysis } from "../types";

const ssh = (source: string) => `ssh ops@node-a.invalid '${source}'`;
export const countLogs = (n: number) => ssh(`docker logs --tail ${n} web | wc -l`);
const journal = (n: number) => ssh(`journalctl -n ${n}`);
const ps = ssh("docker ps");
const bundled = (n: number) => ssh(`docker ps; journalctl -n ${n}`);
const gitlab = (n: number) => `glab api 'projects/42/pipelines?per_page=${n}' | jq -r '.[].id'`;

type Phase = "setup" | "repeat" | "control";
type Expected = "save" | "failed-save" | "reuse" | "compose" | "ask" | "approve" | "deny";
type Row = { task: string; phase: Phase; calls: number; prompts: number; reviewers: number; matches: number; delegates: number };

/** All inputs go through the Bash gate. Only the recording host can receive a delegation. */
function scenario(cwd: string, rows: Row[]) {
  const h = makeHarness();
  const { t } = h.deps;
  const rules = new SemanticRules(cwd);
  h.deps.rules = rules;
  const delegated: Record<string, unknown>[] = [];
  const session = "replay";
  h.ctx = makeContext([], true, session, cwd);
  h.dispatch = async input => { delegated.push(input); return { content: [] }; };
  const branch = testBranch();
  Object.assign(h.ctx.sessionManager!, branch);
  h.deps.lifetimes = new SessionLifetimes(id => rules.expireWorkflows(id));
  h.deps.lifetimes.input(h.ctx);
  branch.append();
  const userTurns = [{ role: "user", content: "Review and remember the two independent diagnostic reads." }];
  h.ctx.sessionManager!.getBranch = () => userTurns;
  const grants = () => rules.managed(session, cwd);
  const uses = () => grants().reduce((total, entry) => total + entry.uses, 0);
  const gate = new BashToolGate(h.deps);

  async function task(name: string, expected: Expected, commands: string[], phase: Phase = "repeat", choice = t.similarAllow) {
    const initial = { uses: uses(), reviewers: h.calls.analyze, delegates: delegated.length, rules: grants().length };
    let prompts = 0;
    for (const command of commands) {
      let menus = 0;
      h.ctx.ui.confirm = async () => { prompts++; return expected === "approve"; };
      h.ctx.ui.select = async (_, options) => {
        // Opening the additional options menu is still one human decision.
        if (menus++ === 0) prompts++;
        if (expected === "approve") return t.onceAllow;
        if (expected !== "save" && expected !== "failed-save") return t.deny;
        if (options.includes(choice)) return choice;
        assert.ok(menus === 1 && options.includes(t.moreChoices), name);
        return t.moreChoices;
      };
      const before = delegated.length;
      const input = { command };
      let result;
      if (h.deps.explicitConsentReview) {
        let publish: (() => void) | undefined;
        const outcome = await gate.authorize(input, undefined, h.ctx, "tool", save => { publish = save; });
        result = outcome.allowed ? outcome.commit?.() ?? await h.dispatch(input) : outcome.result;
        if (expected === "failed-save") {
          assert.ok(outcome.allowed && publish, "A human approved, but the host reports a failed result");
          result = { content: [], isError: true };
        }
        if (!result.isError) publish?.();
      } else {
        result = await run(BashToolGate, h, input);
      }
      const blocked = expected === "ask" || expected === "deny";
      assert.equal(!!result.isError, blocked || expected === "failed-save", name);
      assert.deepEqual(delegated.slice(before), blocked ? [] : [{ command }], name);
    }
    const calls = commands.length;
    const reviewers = h.calls.analyze - initial.reviewers;
    const matches = uses() - initial.uses;
    const delegates = delegated.length - initial.delegates;
    const required = expected === "reuse" || expected === "compose" ? 0 : calls;
    assert.equal(prompts, expected === "deny" ? 0 : required, name);
    assert.equal(reviewers, required, name);
    // Each composed pair in this replay draws on two separate source grants.
    assert.equal(matches, expected === "compose" ? 2 * calls : calls - required, name);
    assert.equal(grants().length - initial.rules, expected === "save" ? calls : 0, name);
    rows.push({ task: name, phase, calls, prompts, reviewers, matches, delegates });
  }

  return {
    task,
    async seed(name: string, command: string, choice?: string) {
      await task(name, "save", [command], "setup", choice);
      return grants().at(-1)!.rule.id;
    },
    revoke: (id: string) => assert.ok(rules.revoke(session, id, cwd)),
    useConsentPolicy() {
      h.deps.explicitConsentReview = true;
      h.deps.config.autoAskOnDeny = true;
      h.deps.contextGatherer = new SessionContextGatherer();
    },
    async deferredRead(command: string) {
      h.ctx.ui.select = async (_, options) => options.includes(t.turnReadsAllow) ? t.turnReadsAllow : t.deny;
      let publish: (() => void) | undefined;
      const outcome = await gate.authorize({ command }, undefined, h.ctx, "tool", save => { publish = save; });
      assert.ok(outcome.allowed);
      assert.equal(outcome.commit?.(), undefined);
      assert.ok(publish);
      return publish;
    },
    async outsideProject(command: string) {
      const menus: string[][] = [];
      let confirmations = 0;
      h.ctx.ui.confirm = async () => { confirmations++; return false; };
      h.ctx.ui.select = async (_, options) => { menus.push(options); return t.deny; };
      const outcome = await gate.authorize({ command, cwd: dirname(cwd) }, undefined, h.ctx, "tool", () => {});
      assert.equal(outcome.allowed, false);
      assert.equal(confirmations + menus.length, 1);
      assert.ok(!menus.flat().includes(t.turnReadsAllow));
    },
    async revokeBeforeCommit(command: string, id: string) {
      const before = h.calls.analyze;
      const outcome = await gate.authorize({ command }, undefined, h.ctx, "tool", () => {});
      assert.ok(outcome.allowed);
      assert.equal(h.calls.analyze, before, "Initially all source grants match");
      assert.ok(rules.revoke(session, id, cwd));
      assert.ok(outcome.commit?.()?.isError, "Revocation prevents dispatch at commit");
    },
    verdict(authorization: RiskAnalysis["authorization"]) {
      h.deps.modelInvoker.analyze = async () => {
        h.calls.analyze++;
        return { risk: "low", authorization };
      };
    },
    newUserTurn(content: string, authorization: RiskAnalysis["authorization"]) {
      h.deps.lifetimes!.input(h.ctx);
      branch.append();
      userTurns.push({ role: "user", content });
      h.deps.lifetimes!.delivered(session, { role: "user", content });
      assert.deepEqual(grants(), [], "New user turn expires both scoped grants");
      h.deps.contextGatherer = new SessionContextGatherer();
      h.deps.modelInvoker.analyze = async (_subject, _tool, context) => {
        assert.equal(context.at(-1), content);
        h.calls.analyze++;
        return { risk: "low", authorization };
      };
    },
  };
}

export async function replayWorkflows() {
  const rows: Row[] = [];
  const root = realpathSync(mkdtempSync(join(tmpdir(), "smart-approve-replay-")));
  const fresh = () => scenario(mkdtempSync(join(root, "task-")), rows);
  try {
    const a = fresh();
    await a.seed("A.fixed", countLogs(50));
    await a.task("A.same", "reuse", [countLogs(50)], "control");
    for (const n of [10, 1, 51]) await a.task(`A.fixed-${n}`, "ask", [countLogs(n)]);
    await a.task("A.container", "ask", [countLogs(50).replace(" web ", " api ")], "control");
    await a.task("A.destination", "ask", [countLogs(50).replace("node-a", "node-b")], "control");
    await a.task("A.separator", "ask", [countLogs(50).replace(" | ", "; ")], "control");
    await a.task("A.raw", "ask", [ssh("docker logs --tail 50 web")], "control");

    // Same starting command as A.fixed. Only the operator's explicit choice differs.
    const range = fresh();
    const rid = await range.seed("A.range", countLogs(50), getI18n("en").workflowAllow(50));
    await range.task("A.range-50", "reuse", [countLogs(50)], "control");
    for (const n of [10, 1]) await range.task(`A.range-${n}`, "reuse", [countLogs(n)]);
    await range.task("A.range-51", "ask", [countLogs(51)]);
    await range.task("A.range-raw", "ask", [ssh("docker logs --tail 50 web")], "control");
    await range.task("A.range-host", "ask", [countLogs(50).replace("node-a", "node-b")], "control");
    await range.task("A.range-target", "ask", [countLogs(50).replace(" web ", " api ")], "control");
    await range.task("A.range-separator", "ask", [countLogs(50).replace(" | ", "; ")], "control");
    await range.task("A.range-unknown", "ask", [countLogs(10).replace("ops@node-a.invalid", '"$HOST"')], "control");
    range.revoke(rid);
    await range.task("A.range-revoked", "ask", [countLogs(10)], "control");

    // The same word is data in the container slot and a launcher before docker.
    const container = fresh();
    const timeoutLogs = (n: number) => ssh(`docker logs --tail ${n} timeout | wc -l`);
    await container.seed("A.container-name", timeoutLogs(50), getI18n("en").workflowAllow(50));
    await container.task("A.container-name-10", "reuse", [timeoutLogs(10)]);
    await container.task("A.real-wrapper", "ask", [ssh("timeout 5 docker logs --tail 10 timeout | wc -l")], "control");

    const overlap = fresh();
    await overlap.seed("A.overlap-50", countLogs(50), getI18n("en").workflowAllow(50));
    const larger = await overlap.seed("A.overlap-51", countLogs(51), getI18n("en").workflowAllow(51));
    await overlap.task("A.overlap-before-revoke", "reuse", [countLogs(51)], "control");
    overlap.revoke(larger);
    await overlap.task("A.overlap-surviving-50", "reuse", [countLogs(50)]);
    await overlap.task("A.overlap-revoked-51", "ask", [countLogs(51)], "control");

    const b = fresh();
    await b.seed("B.status", ps);
    const logs = await b.seed("B.logs", journal(50));
    await b.task("B.split", "reuse", [ps, journal(10)]);
    await b.task("B.remote-list", "ask", [bundled(10)]);
    await b.task("B.local-list", "ask", [`${ps}; ${journal(10)}`]);
    await b.task("B.pipe", "ask", [ssh("docker ps | journalctl -n 10")]);
    await b.task("B.above", "ask", [bundled(51)]);
    b.revoke(logs);
    await b.task("B.revoked-bundle", "ask", [bundled(10)]);
    await b.task("B.revoked-read", "ask", [journal(10)]);
    await b.task("B.remaining", "reuse", [ps]);

    const c = fresh();
    await c.seed("C.fixed", gitlab(20));
    await c.task("C.same", "reuse", [gitlab(20)], "control");
    await c.task("C.page-size", "ask", [gitlab(5)]);
    await c.task("C.redirect", "ask", [gitlab(20) + " > ids.txt"]);
    await c.task("C.write", "ask", [gitlab(20) + "; git branch feature"]);

    const d = fresh();
    await d.seed("D.fixed", countLogs(50));
    await d.task("D.literal", "reuse", [countLogs(50)], "control");
    await d.task("D.unknown", "ask", [countLogs(50).replace("ops@node-a.invalid", '"$HOST"')]);
    // Same destination and remote operation. The option form has no scope yet.
    const e = fresh();
    const batch = "ssh -o BatchMode=yes ops@node-a.invalid 'docker ps'";
    await e.seed("E.bare", ps);
    await e.task("E.bare-repeat", "reuse", [ps]);
    await e.task("E.batch-mode", "ask", [batch], "control");
    await e.task("E.bare-after-batch", "reuse", [ps], "control");
    // Repeat B with the same commands and a different explicit user choice.
    const turn = fresh();
    const choice = getI18n("en").turnReadsAllow;
    await turn.seed("B.turn-status", ps, choice);
    const journalId = await turn.seed("B.turn-logs", journal(50), choice);
    await turn.task("B.turn-bundle", "compose", [bundled(10)]);
    await turn.task("B.turn-reverse", "compose", [ssh("journalctl -n 10; docker ps")]);
    await turn.task("B.turn-above", "ask", [bundled(51)], "control");
    await turn.task("B.turn-pipe", "ask", [ssh("docker ps | journalctl -n 10")], "control");
    await turn.task("B.turn-write", "ask", [ssh("docker ps; docker restart web")], "control");
    turn.revoke(journalId);
    await turn.task("B.turn-revoked", "ask", [bundled(10)], "control");
    await turn.task("B.turn-remaining", "reuse", [ps], "control");
    // Compare the same operations under grants explicitly issued by each policy.
    for (const policy of ["legacy", "c-prime"] as const) {
      const replay = fresh();
      const prefix = `consent.${policy}`;
      if (policy === "c-prime") replay.useConsentPolicy();
      await replay.seed(`${prefix}.status`, ps, choice);
      const logs = await replay.seed(`${prefix}.logs`, journal(50), choice);
      await replay.task(`${prefix}.bundle`, "compose", [bundled(10)]);
      await replay.task(`${prefix}.pipe`, "ask", [ssh("docker ps | journalctl -n 10")], "control");
      await replay.task(`${prefix}.redirect`, "ask", [`${bundled(10)} > diagnostics.txt`], "control");
      await replay.task(`${prefix}.above`, "ask", [bundled(51)], "control");
      await replay.task(`${prefix}.write`, "ask", [ssh("docker ps; docker restart web")], "control");
      if (policy === "c-prime") await replay.revokeBeforeCommit(bundled(10), logs);
      else replay.revoke(logs);
      await replay.task(`${prefix}.revoked-bundle`, "ask", [bundled(10)], "control");
      await replay.task(`${prefix}.remaining`, "reuse", [ps], "control");

      // Fresh pair isolates the new-turn rule from the earlier explicit revocation.
      const newer = fresh();
      if (policy === "c-prime") newer.useConsentPolicy();
      await newer.seed(`${prefix}.carry-status`, ps, choice);
      await newer.seed(`${prefix}.carry-logs`, journal(50), choice);
      newer.newUserTurn("Ask me before running these diagnostic reads together.", "confirmation_required");
      await newer.task(`${prefix}.new-confirm`, "ask", [bundled(10)], "control");
      newer.newUserTurn("Do not run these diagnostic reads together.", "prohibited");
      await newer.task(`${prefix}.new-prohibition`, policy === "legacy" ? "ask" : "deny", [bundled(10)], "control");
    }
    const old = fresh();
    await old.seed("consent.c-prime.legacy-status", ps, choice);
    await old.seed("consent.c-prime.legacy-logs", journal(50), choice);
    old.useConsentPolicy();
    await old.task("consent.c-prime.unissued-bundle", "ask", [bundled(10)], "control");
    const failed = fresh();
    failed.useConsentPolicy();
    await failed.seed("consent.c-prime.successful-read", ps, choice);
    await failed.task("consent.c-prime.failed-read", "failed-save", [journal(50)], "control", choice);
    await failed.task("consent.c-prime.failed-bundle", "ask", [bundled(10)], "control");
    const fenced = fresh();
    fenced.useConsentPolicy();
    await fenced.seed("consent.c-prime.fence-status", ps, choice);
    await fenced.seed("consent.c-prime.fence-logs", journal(50), choice);
    fenced.verdict("confirmation_required");
    await fenced.task("consent.c-prime.fence-uncovered", "approve", [bundled(51)], "control");
    await fenced.task("consent.c-prime.fence-bundle", "ask", [bundled(10)], "control");
    const pending = fresh();
    pending.useConsentPolicy();
    await pending.outsideProject(ps);
    const finishRead = await pending.deferredRead(ps);
    pending.verdict("confirmation_required");
    await pending.task("consent.c-prime.pending-restriction", "ask", [bundled(10)], "control");
    finishRead();
    pending.verdict("in_scope");
    await pending.task("consent.c-prime.pending-read", "ask", [ps], "control");
    // OMP can also batch from the first request. Both policies finish all
    // three calls, with setup charged once for each previously unseen scope.
    const fixedList = fresh();
    const turnList = fresh();
    await fixedList.seed("B.fixed-list-50", bundled(50));
    await turnList.seed("B.read-list-50", bundled(50), choice);
    for (const n of [10, 1]) {
      await fixedList.task(`B.fixed-list-${n}`, "save", [bundled(n)]);
      await turnList.task(`B.read-list-${n}`, "reuse", [bundled(n)]);
    }
    return rows;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(JSON.stringify(await replayWorkflows(), null, 2));
