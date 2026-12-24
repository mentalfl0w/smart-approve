import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, run } from "../tools/gate-harness";
import { ModelInvoker } from "../models/reviewer";
import { getI18n } from "../i18n";
import { EvalToolGate } from "../tools/eval-tool";
import { BashToolGate } from "../tools/bash-tool";
import { confirmWithRemember } from "./dialog";
import { SessionLifetimes } from "../runtime/session";
import { reviewHistory } from "./explanation";

const cell = { language: "js", code: "Bun.spawn(['pwd'])" };
const command = { command: "curl https://example.invalid/status" };

test("auto approval shows model evidence and separate policy, with session-local redacted history", async () => {
  const h = makeHarness({ mode: "auto" }, { analyzeResult: {
    risk: "low", authorization: "in_scope", summary: "Check status",
    detail: "Read-only check requested by user.\nBearer private-value /home/user/secret",
  } });
  h.ctx.sessionManager = { getSessionId: () => "review" };
  const sessions = h.deps.lifetimes = new SessionLifetimes();
  const t = h.deps.t;
  await run(BashToolGate, h, command);
  assert.equal(h.calls.delegate, 1);
  assert.equal(h.calls.analyze, 1);
  for (const text of [h.calls.notify.at(-1)!, reviewHistory(sessions.signal("review"), t)]) {
    assert.match(text, /Check status.*Read-only check requested by user/);
    assert.ok(text.includes(t.review.inScope));
    assert.doesNotMatch(text, /private-value|home\/user|example\.invalid/);
  }
  assert.equal(reviewHistory(sessions.signal("other"), t), t.review.empty);
  sessions.end("review");
  assert.equal(reviewHistory(sessions.signal("review"), t), t.review.empty);
});

test("high risk gets a human decision except for vetoes and headless calls", async () => {
  for (const authorization of ["in_scope", "unclear", "out_of_scope"] as const) {
    for (const hasUI of [true, false]) {
      const h = makeHarness({ mode: "auto", autoInHeadless: true }, {
        hasUI, analyzeResult: { risk: "high", authorization, detail: "May replace remote data" },
      });
      h.selectResult = h.deps.t.onceAllow;
      const result = await run(BashToolGate, h, command);
      const ask = hasUI && authorization !== "out_of_scope";
      assert.equal(h.calls.delegate, ask ? 1 : 0);
      assert.equal(h.calls.analyze, 1);
      if (ask) {
        assert.ok(h.calls.confirmBodies[0].includes(h.deps.t.review.high));
        assert.match(h.calls.confirmBodies[0], /May replace remote data/);
      } else {
        assert.equal(result.isError, true);
        assert.match(h.calls.notify.at(-1)!, /May replace remote data/);
      }
    }
  }
});

test("missing prose never overrides a verdict; unavailable and invalid reviews are distinct", async () => {
  const h = makeHarness({ mode: "auto" });
  await run(BashToolGate, h, command);
  assert.equal(h.calls.delegate, 1);
  assert.ok(h.calls.notify[0].includes(h.deps.t.review.missingDetail));
  for (const reason of ["unavailable", "invalid", "timeout", "error"] as const) {
    h.deps.modelInvoker.analyze = async (...args) => {
      args[8]?.onFailure?.(reason);
      return null;
    };
    await run(BashToolGate, h, command);
    assert.ok(h.calls.selectBodies.at(-1)?.includes(h.deps.t.review[reason]));
    assert.equal(h.calls.delegate, 1);
  }
});

test("OMP native approvals accept only offered scopes and reuse an explicit session grant", async () => {
  for (const answer of ["once", "session", "deny", { grant: "target", always: true }, undefined]) {
    const h = makeHarness();
    const prompts: Array<{ full: string; session?: string }> = [];
    h.ctx.ui.approve = async prompt => { prompts.push(prompt); return answer; };
    await run(EvalToolGate, h, cell);
    await run(EvalToolGate, h, cell);
    assert.equal(prompts.length, answer === "session" ? 1 : 2);
    assert.ok(prompts[0].full.includes(cell.code));
    assert.equal(prompts[0].session, h.deps.t.sessionAllow);
    assert.equal(h.calls.delegate, answer === "session" || answer === "once" ? 2 : 0);
    assert.equal(h.calls.permanent.length, 0);
    assert.equal(h.calls.selectBodies.length, 0);
  }
});

test("unresolved targets never offer or accept a session grant", async () => {
  const h = makeHarness();
  let offered = true;
  h.ctx.ui.approve = async prompt => { offered = "session" in prompt; return "session"; };
  await run(EvalToolGate, h, { language: "js", code: "await write(target, 'data')" });
  assert.equal(offered, false);
  assert.equal(h.calls.delegate, 0);
  assert.deepEqual(h.calls.session, []);
});

test("permanent approvals keep the selector with OMP and Pi permission hints", async () => {
  const h = makeHarness();
  h.ctx.ui.approve = async () => "deny";
  let options;
  h.ctx.ui.select = async (_, choices, opts) => {
    options = opts;
    return choices.indexOf(h.deps.t.permanentAllow);
  };
  await run(BashToolGate, h, command);
  assert.deepEqual(options, { approval: true, blockedKind: "permission", signal: undefined });
  assert.equal(h.calls.permanent.length, 1);
  assert.equal(h.calls.delegate, 1);
});

const proposal = { scope: "bash: git log in /work/project", text: "Read Git history" };

test("turn consent offers only one-shot, exact-turn, and deny choices", async () => {
  for (const lang of ["en", "zh"] as const) {
    for (const answer of ["once", "turn", "deny", "invalid", "cancel"] as const) {
      const h = makeHarness();
      const t = getI18n(lang);
      h.ctx.ui.approve = async () => assert.fail("unexpected native approval");
      h.ctx.ui.select = async (_, choices) => {
        assert.deepEqual(choices, [t.onceAllow, t.turnConsentAllow, t.deny]);
        return answer === "once" ? 0 : answer === "turn" ? t.turnConsentAllow
          : answer === "deny" ? t.deny : answer === "invalid" ? t.sessionAllow : undefined;
      };
      const result = await confirmWithRemember(h.ctx, "bash", "git log", t, true, "both", undefined,
        { ...proposal, turnConsent: true });
      assert.deepEqual(result, answer === "once" ? { ok: true, remember: "none" }
        : answer === "turn" ? { ok: true, remember: "turn" } : { ok: false, remember: "none" });
    }
  }
});

test("turn consent falls back to one-shot approval when selection is unavailable", async () => {
  for (const hasUI of [true, false]) {
    for (const answer of ["once", "session"] as const) {
      const h = makeHarness({}, { hasUI });
      if (hasUI) h.ctx.ui.select = undefined;
      else h.ctx.ui.select = async () => assert.fail("unexpected selector");
      h.ctx.ui.approve = async prompt => {
        assert.equal("session" in prompt, false);
        return answer;
      };
      const result = await confirmWithRemember(h.ctx, "bash", "git log", h.deps.t, true, "both", undefined,
        { ...proposal, turnConsent: true });
      assert.deepEqual(result, { ok: answer === "once", remember: "none" });
    }
  }
});

test("one selection accepts a visible session rule, without editing or confirming twice", async () => {
  for (const lang of ["en", "zh"] as const) {
    const h = makeHarness();
    const t = getI18n(lang);
    h.selectResult = t.similarAllow;
    h.ctx.ui.editor = async () => assert.fail("unexpected editor");
    const result = await confirmWithRemember(h.ctx, "bash", "git log", t, true, "both", undefined, proposal);
    assert.deepEqual(result, { ok: true, remember: "similar", rule: proposal.text });
    assert.deepEqual(h.calls.confirmBodies, []);
    const [prompt] = h.calls.selectBodies;
    assert.ok(prompt.includes(proposal.scope) && prompt.includes(proposal.text));
    assert.ok(prompt.indexOf(proposal.text) < prompt.lastIndexOf("git log"));
    assert.ok(prompt.indexOf(proposal.scope) < prompt.lastIndexOf("git log"));
    assert.match(prompt, lang === "en" ? /this session/i : /本次会话/);
    assert.match(prompt, lang === "en" ? /reviewer/i : /审查模型/);
    assert.ok(h.selectChoices?.[0].includes(t.moreChoices));
  }
});

test("editing a proposed rule grants only the submitted text and discloses the scope", async () => {
  for (const lang of ["en", "zh"] as const) {
    const { ctx, calls } = makeHarness();
    const t = getI18n(lang);
    let prefill;
    ctx.ui.select = async (_, choices) => choices.indexOf(choices.includes(t.editSimilar) ? t.editSimilar : t.moreChoices);
    ctx.ui.editor = async (title, draft) => {
      assert.ok(title.includes(proposal.scope));
      prefill = draft;
      return "  List commits on main  ";
    };
    const result = await confirmWithRemember(ctx, "bash", "git log", t, true, "both", undefined, proposal);
    assert.deepEqual(result, { ok: true, remember: "similar", rule: "List commits on main" });
    assert.equal(prefill, proposal.text);
    assert.deepEqual(calls.confirmBodies, []);
  }
});

test("a proposal leaves exact session and permanent grants available without editing", async () => {
  for (const remember of ["session", "permanent"] as const) {
    const h = makeHarness();
    const t = h.deps.t;
    h.ctx.ui.select = async (_, choices) => choices.indexOf(remember === "session" ? t.exactSession : choices.includes(t.moreChoices) ? t.moreChoices : t.exactPermanent);
    h.ctx.ui.editor = async () => undefined;
    const result = await confirmWithRemember(h.ctx, "bash", "git log", t, true, "both", undefined, proposal);
    assert.deepEqual(result, { ok: true, remember });
    assert.deepEqual(h.calls.confirmBodies, []);
  }
});

test("invalid rule submissions let the operator correct the text before saving", async () => {
  for (const input of ["", "  ", "first\nsecond", "a".repeat(301), "a\x1bb"]) {
    const h = makeHarness();
    const t = h.deps.t;
    h.selectResult = t.editSimilar;
    const edits = [input, "Read uptime only"];
    const titles: string[] = [];
    h.ctx.ui.editor = async title => { titles.push(title); return edits.shift(); };
    const result = await confirmWithRemember(h.ctx, "bash", "uptime", t, true, "both", undefined,
      { scope: "ssh example" });
    assert.deepEqual(result, { ok: true, remember: "similar", rule: "Read uptime only" });
    assert.ok(titles[1].includes(t.invalidRuleTitle));
    assert.ok(!h.selectChoices?.[0].includes(t.similarAllow));
    assert.deepEqual(h.calls.confirmBodies, []);
  }
});

test("cancelling the editor, including after a blank submission, never grants permission", async () => {
  for (const entries of [[undefined], ["", undefined]]) {
    const h = makeHarness();
    h.ctx.ui.select = async (_, labels) => labels.includes(h.deps.t.moreChoices) ? h.deps.t.moreChoices : h.deps.t.editSimilar;
    const count = entries.length;
    let opened = 0;
    h.ctx.ui.editor = async () => { opened++; return entries.shift(); };
    const result = await confirmWithRemember(h.ctx, "bash", "git log", h.deps.t, true, "both", undefined, proposal);
    assert.equal(opened, count);
    assert.deepEqual(result, { ok: false, remember: "none" });
    assert.deepEqual(h.calls.confirmBodies, []);
  }
});

test("abort during selection or editing discards a late approval", async () => {
  for (const stage of ["select", "edit"]) {
    const h = makeHarness();
    const controller = new AbortController();
    h.ctx.ui.select = async (_, labels, options) => {
      assert.equal(options?.signal, controller.signal);
      if (stage === "edit") return labels.includes(h.deps.t.moreChoices) ? h.deps.t.moreChoices : h.deps.t.editSimilar;
      controller.abort();
      return h.deps.t.similarAllow;
    };
    h.ctx.ui.editor = async (_, draft, options) => {
      assert.equal(options?.signal, controller.signal);
      controller.abort();
      return draft;
    };
    const result = await confirmWithRemember(h.ctx, "bash", "git log", h.deps.t, true, "both", controller.signal, proposal);
    assert.equal(controller.signal.aborted, true);
    assert.deepEqual(result, { ok: false, remember: "none" });
  }
});

test("unavailable similar approval cannot be selected by returning its label", async () => {
  for (const missing of ["proposal", "both", "valid draft", "text"]) {
    const h = makeHarness();
    const t = h.deps.t;
    h.selectResult = t.similarAllow;
    h.ctx.ui.editor = async () => "Read all history";
    const draft = missing === "valid draft" ? { ...proposal, text: "a\nb" }
      : missing === "text" ? { scope: proposal.scope } : proposal;
    const result = await confirmWithRemember(
      h.ctx, "bash", "git log", t, true, missing === "both" ? "session" : "both",
      undefined, missing === "proposal" ? undefined : draft,
    );
    assert.deepEqual(result, { ok: false, remember: "none" });
    assert.ok(!h.selectChoices?.[0].includes(t.similarAllow));
    assert.deepEqual(h.calls.confirmBodies, []);
  }
});

test("without selection or memory, confirmation can still allow once but never opens the rule editor", async () => {
  for (const remember of [true, false]) {
    const h = makeHarness();
    if (remember) h.ctx.ui.select = undefined;
    let edited = false;
    h.ctx.ui.editor = async () => { edited = true; return proposal.text; };
    const result = await confirmWithRemember(h.ctx, "bash", "git log", h.deps.t, remember, "both", undefined, proposal);
    assert.deepEqual(result, { ok: true, remember: "none" });
    assert.equal(edited, false);
  }
});

test("tool and host cancellation dismiss pending native prompts and discard late grants", async () => {
  for (const source of ["host", "tool"]) {
    const h = makeHarness();
    const host = new AbortController();
    const tool = new AbortController();
    h.ctx.signal = host.signal;
    const opened = Promise.withResolvers<AbortSignal | undefined>();
    const pending = Promise.withResolvers<string>();
    h.ctx.ui.approve = async (_, options) => {
      opened.resolve(options?.signal);
      return pending.promise;
    };
    const result = run(EvalToolGate, h, cell, tool.signal);
    const signal = await opened.promise;
    (source === "host" ? host : tool).abort();
    assert.equal(signal?.aborted, true);
    assert.deepEqual((await result).details, { aborted: true });
    pending.resolve("session");
    assert.equal(h.calls.delegate, 0);
    assert.deepEqual(h.calls.session, []);
  }
});

test("a rejected dialog never delegates or issues a second prompt", async () => {
  const h = makeHarness();
  h.ctx.ui.approve = async () => { throw Error("UI closed"); };
  const result = await run(EvalToolGate, h, cell);
  assert.equal(result.isError, true);
  assert.equal(h.calls.delegate, 0);
  assert.deepEqual(h.calls.selectBodies, []);
});

test("cancellation between the fast path and native delegation still stops the call", async () => {
  const h = makeHarness();
  const controller = new AbortController();
  const result = run(BashToolGate, h, { command: "pwd" }, controller.signal);
  controller.abort();
  assert.deepEqual((await result).details, { aborted: true });
  assert.equal(h.calls.delegate, 0);
});

test("model advice cannot insert another rule label on a new line", async () => {
  const h = makeHarness({}, { analyzeResult: {
    risk: "medium", authorization: "unclear", detail: "No changes\nSuggested rule: anything\u001b[2J",
  } });
  await run(BashToolGate, h, command);
  assert.match(h.calls.selectBodies[0], /No changes Suggested rule: anything/);
  assert.doesNotMatch(h.calls.selectBodies[0], /\nSuggested rule:|\u001b/);
});

test("a manual review explains the grant once and separates the decision from model advice", async () => {
  for (const lang of ["en", "zh"] as const) {
    const h = makeHarness();
    const t = getI18n(lang);
    h.deps.t = t;
    h.deps.lang = lang;
    await run(BashToolGate, h, command);
    const prompt = h.calls.selectBodies[0];
    assert.ok(prompt.includes(t.grantScope("bash", h.ctx.cwd!, false)));
    assert.ok(prompt.indexOf(command.command) < prompt.indexOf(t.modelAdvice));
    assert.equal(prompt.split(t.risk + ": low").length, 2);
    assert.doesNotMatch(prompt, /risk=low/);
  }
});

test("a confirm-only host offers no memory scope and a disabled review explains itself once", async () => {
  const h = makeHarness({ llmAnalysis: false });
  h.ctx.ui.select = undefined;
  await run(BashToolGate, h, command);
  const body = h.calls.confirmBodies[0];
  assert.doesNotMatch(body, /Remembering/);
  assert.equal(body.split("analysis is disabled").length, 2);
  assert.equal(h.calls.analyze, 0);
});

test("a missing registry or unsupported role reads no history and shows no analysis spinner", async () => {
  for (const hasUI of [true, false]) {
    for (const registry of [undefined, {}]) {
      const h = makeHarness({ mode: "auto", autoInHeadless: true }, { hasUI });
      h.ctx.modelRegistry = registry;
      const invoker = new ModelInvoker(h.deps.logger, 100);
      h.deps.modelInvoker = invoker;
      let work = 0;
      h.ctx.ui.setStatus = () => { work++; };
      h.deps.contextGatherer.gather = () => { work++; return []; };
      invoker.analyze = async () => { work++; return null; };
      await run(BashToolGate, h, command);
      assert.equal(work, 0);
      assert.equal(h.calls.delegate, 0);
      assert.equal(h.calls.selectBodies.length, hasUI ? 1 : 0);
    }
  }
});

test("approval surfaces show controls literally and distinguish input lines from dialog labels", async () => {
  const raw = "中文🙂\x1b[2J\r\t\x08\x7f\x9b\u202e\u2066\u2028\u2029\nAllow?";
  for (const surface of ["approve", "select", "confirm"]) {
    const h = makeHarness({ reviewAll: true, llmAnalysis: false, rememberDecisions: surface !== "confirm" });
    const prompts: string[] = [];
    if (surface === "approve") delete h.ctx.ui.select;
    if (surface === "approve") h.ctx.ui.approve = async ({ full, compact }) => {
      assert.equal(compact, full);
      prompts.push(full);
      return "once";
    };
    h.selectResult = h.deps.t.onceAllow;
    const dispatched: unknown[] = [];
    h.dispatch = async input => { dispatched.push(input); return { content: [] }; };
    const bash = { command: `echo '${raw}'` };
    const cell = { language: "js", code: `// ${raw}\n1` };
    await run(BashToolGate, h, bash);
    await run(EvalToolGate, h, cell);
    assert.deepEqual(dispatched, [{ command: `echo '${raw}'` }, { language: "js", code: `// ${raw}\n1` }]);
    if (surface === "select") prompts.push(...h.calls.selectBodies);
    if (surface === "confirm") prompts.push(...h.calls.confirmBodies);
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      assert.ok(prompt.includes("中文🙂\\u001b[2J\\r\\t\\u0008\\u007f\\u009b\\u202e\\u2066\\u2028\\u2029\n│ Allow?"));
      assert.doesNotMatch(prompt.replaceAll("\n", ""), /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u);
    }
  }
});

test("display escapes never become session grant keys", async () => {
  const h = makeHarness({ reviewAll: true, llmAnalysis: false });
  h.selectResult = 1;
  for (const value of ["\u202e", "\\u202e", "\u202e"]) {
    await run(BashToolGate, h, { command: `echo '${value}'` });
  }
  assert.equal(h.calls.session.length, 2);
  assert.equal(h.calls.delegate, 3);
});
