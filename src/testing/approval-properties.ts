// bun src/testing/approval-properties.ts
import assert from "node:assert/strict";
import { BashToolGate } from "../tools/bash-tool";
import { EvalToolGate } from "../tools/eval-tool";
import { makeHarness, run } from "../tools/gate-harness";
import type { RiskAnalysis } from "../types";

type Surface = "bash" | "js" | "py";
type Route = "direct" | "model" | "ask" | "fallback" | "auto" | "no-ui" | "no-verdict";

interface Scenario {
  name: string;
  verdict: RiskAnalysis | null;
  reviewable: Route;
  interactive?: boolean;
  headless?: boolean;
  askOnDeny?: boolean;
  reviewAll?: boolean;
}

// Each row gives the expected route for an ordinary launch with a UI,
// with veto escalation, and without a UI. No classifier or policy as oracle.
const verdicts: readonly [string, RiskAnalysis | null, Route, Route, Route][] = [
  ["allow", { risk: "low", authorization: "in_scope" }, "model", "model", "model"],
  ["deny", { risk: "low", authorization: "out_of_scope" }, "auto", "fallback", "auto"],
  ["conflict", { risk: "high", authorization: "in_scope" }, "fallback", "fallback", "auto"],
  ["high-unclear", { risk: "high", authorization: "unclear" }, "fallback", "fallback", "auto"],
  ["high-incomplete", { risk: "high" }, "auto", "fallback", "auto"],
  ["depends", { risk: "low", authorization: "unclear" }, "fallback", "fallback", "no-verdict"],
  ["incomplete", { authorization: "in_scope" }, "fallback", "fallback", "no-verdict"],
  ["missing", null, "fallback", "fallback", "no-verdict"],
];

function* scenarios(): Generator<Scenario> {
  yield { name: "interactive", interactive: true, verdict: null, reviewable: "ask" };
  yield { name: "auto/review-all", reviewAll: true, verdict: null, reviewable: "fallback" };
  for (const [name, verdict, normal, escalate, headless] of verdicts) {
    yield { name: `auto/${name}`, verdict, reviewable: normal };
    yield { name: `escalate/${name}`, verdict, askOnDeny: true, reviewable: escalate };
    yield { name: `headless/${name}`, verdict, headless: true, askOnDeny: true, reviewable: headless };
  }
}

interface Counts {
  scenario: string;
  calls: number;
  prompts: number;
  reviews: number;
  declined: number;
  blockedWithoutPrompt: number;
  delegated: number;
}

// The same literal arguments are either displayed as data or submitted as a launch.
function input(surface: Surface, args: string[], data: boolean) {
  const command = args.join(" ");
  if (surface === "bash") return { command: data ? `printf '%s' '${command}'` : command };
  const argv = JSON.stringify(args);
  const code = data ? `print(${JSON.stringify(command)})` : surface === "js"
    ? `Bun.spawn(${argv})` : `import subprocess\nsubprocess.run(${argv})`;
  return { language: surface, code };
}

export async function checkApprovals(surface: Surface): Promise<Counts[]> {
  const rows: Counts[] = [];
  const gate = surface === "bash" ? BashToolGate : EvalToolGate;
  for (const scenario of scenarios()) {
    const counts: Counts = {
      scenario: scenario.name, calls: 0, prompts: 0, reviews: 0, declined: 0, blockedWithoutPrompt: 0, delegated: 0,
    };
    for (const args of [["curl", "https://example.invalid"], ["sudo", "id"]]) {
      for (const data of [true, false]) {
        const params = input(surface, args, data);
        const route: Route = data ? (scenario.reviewAll ? scenario.reviewable : "direct")
          : args[0] === "sudo" ? (scenario.headless ? "no-ui" : "ask") : scenario.reviewable;
        const h = makeHarness({
          mode: scenario.interactive ? "interactive" : "auto", llmAnalysis: "auto-only",
          autoInHeadless: true, autoAskOnDeny: !!scenario.askOnDeny, reviewAll: !!scenario.reviewAll,
        }, { hasUI: !scenario.headless, analyzeResult: scenario.verdict });
        const { calls } = h;
        // Repeat in the same harness. Neither an automatic decision nor a
        // one-shot answer may authorize the next call without a fresh check.
        for (const accept of [true, false]) {
          h.selectResult = accept ? h.deps.t.onceAllow : h.deps.t.deny;
          h.confirmResult = accept;
          const before = calls.selectBodies.length + calls.confirmBodies.length;
          const reviews = calls.analyze, delegated = calls.delegate;
          const result = await run(gate, h, params);
          const prompts = calls.selectBodies.length + calls.confirmBodies.length - before;
          const asked = route === "ask" || route === "fallback";
          const allowed = asked ? accept : route === "direct" || route === "model";
          const label = `${surface} ${scenario.name} ${args[0]} ${data ? "data" : "launch"} ${accept ? "once" : "retry"}`;
          assert.equal(prompts, Number(asked), `${label}: operator prompts`);
          assert.equal(calls.analyze - reviews, Number(!["ask", "no-ui", "direct"].includes(route)), `${label}: reviewer calls`);
          assert.equal(calls.delegate - delegated, Number(allowed), `${label}: host delegations`);
          assert.equal(!!result.isError, !allowed, `${label}: tool result`);
          if (!allowed && asked) {
            const details = result.details;
            assert.ok(details && typeof details === "object" && "denied" in details && details.denied === true, label);
          }
          if (!allowed && !asked) assert.deepEqual(result.details, { blocked: true, reason: route }, label);
          counts.calls++;
          counts.prompts += prompts;
          counts.reviews += calls.analyze - reviews;
          counts.delegated += calls.delegate - delegated;
          if (result.isError && prompts) counts.declined++;
          if (result.isError && !prompts) counts.blockedWithoutPrompt++;
        }
      }
    }
    rows.push(counts);
  }
  return rows;
}

if (import.meta.main) {
  const report = [];
  for (const surface of ["bash", "js", "py"] as const) {
    for (const row of await checkApprovals(surface)) report.push({ surface, ...row });
  }
  console.log(JSON.stringify(report, null, 2));
}
