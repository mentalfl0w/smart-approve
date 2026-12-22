import { test } from "node:test";
import assert from "node:assert/strict";
import { AutoDecisionPolicy, requiresRiskReview, reviewPlan } from "./policy";
import type { PolicyDecision } from "./policy";
import type { RiskAnalysis } from "../types";
import type { SmartApproveConfig } from "../runtime/config";

function makeConfig(overrides: Partial<SmartApproveConfig> = {}): SmartApproveConfig {
  return {
    enabled: true,
    mode: "auto",
    reviewAll: false,
    autoBlockRisk: "high",
    autoAskOnDeny: false,
    autoFallback: "regex",
    autoInHeadless: false,
    coverage: { eval: true },
    protectedPaths: [],
    llmAnalysis: true,
    shareProtectedContent: false,
    rememberDecisions: true,
    contextMaxChars: 3000,
    analysisTimeoutMs: 30_000,
    model: "@tiny",
    ...overrides,
  };
}

function decided(policy: AutoDecisionPolicy, analysis: RiskAnalysis | null): PolicyDecision {
  const decision = policy.decide(analysis);
  assert.ok(decision, "expected a usable verdict");
  return decision;
}

test("recommend deny blocks regardless of risk", () => {
  const p = new AutoDecisionPolicy(makeConfig());
  const d = decided(p, { risk: "low", authorization: "out_of_scope" });
  assert.equal(d.verdict, "block");
  assert.equal(d.reason, "ai-recommend");
});

test("risk high blocks even when recommend says allow (conflict resolves stricter)", () => {
  const p = new AutoDecisionPolicy(makeConfig());
  assert.equal(decided(p, { risk: "high", authorization: "in_scope" }).verdict, "block");
  assert.equal(decided(p, { risk: "high" }).verdict, "block");
});

test("risk medium blocks only when autoBlockRisk is medium", () => {
  assert.equal(decided(new AutoDecisionPolicy(makeConfig()), { risk: "medium", authorization: "in_scope" }).verdict, "allow");
  assert.equal(
    decided(new AutoDecisionPolicy(makeConfig({ autoBlockRisk: "medium" })), {
      risk: "medium",
    }).verdict,
    "block",
  );
});

test("only complete low-risk approval passes", () => {
  const p = new AutoDecisionPolicy(makeConfig());
  assert.equal(p.decide({ risk: "low" }), null);
  assert.equal(p.decide({ authorization: "in_scope" }), null);
  assert.equal(p.decide({ risk: "unknown", authorization: "in_scope" }), null);
  assert.equal(decided(p, { risk: "low", authorization: "in_scope" }).verdict, "allow");
});

test("only explicit low-impact low-risk unclear analysis can pass", () => {
  const p = new AutoDecisionPolicy(makeConfig());
  assert.equal(p.decide({ risk: "low", authorization: "unclear" }), null);
  assert.deepEqual(p.decide({ risk: "low", authorization: "unclear" }, true),
    { verdict: "allow", reason: "ai-low-impact" });
  assert.equal(p.decide({ risk: "medium", authorization: "unclear" }, true), null);
  assert.equal(p.decide({ risk: "low" }, true), null);
  assert.deepEqual(p.decide({ risk: "low", authorization: "out_of_scope" }, true),
    { verdict: "block", reason: "ai-recommend" });
  assert.deepEqual(p.decide({ risk: "low", authorization: "unclear", legacyVeto: true }, true),
    { verdict: "block", reason: "ai-recommend" });
});

test("high-risk review requires complete non-veto authorization evidence", () => {
  for (const authorization of ["in_scope", "unclear"] as const) {
    assert.equal(requiresRiskReview({ risk: "high", authorization }), true);
  }
  for (const analysis of [null, { risk: "high" }, { risk: "high", authorization: "out_of_scope" },
    { risk: "high", authorization: "in_scope", legacyVeto: true },
    { risk: "medium", authorization: "in_scope" }] as (RiskAnalysis | null)[]) {
    assert.equal(requiresRiskReview(analysis), false);
  }
});

test("missing or unreadable analysis returns no verdict (no regex fallback)", () => {
  const regexFallback = new AutoDecisionPolicy(makeConfig());
  assert.equal(regexFallback.decide(null), null);
  assert.equal(regexFallback.decide({ risk: "banana", authorization: "unclear" }), null);
  assert.equal(regexFallback.decide({ summary: "text only" }), null);

  // The legacy autoFallback setting must not turn no-verdict into allow.
  const blockFallback = new AutoDecisionPolicy(makeConfig({ autoFallback: "block" }));
  assert.equal(blockFallback.decide(null), null);
  assert.equal(blockFallback.decide({ summary: "text only" }), null);
});

test("review plan reserves every mandatory decision for a human", () => {
  for (const mode of ["auto", "interactive"] as const) {
    for (const autoInHeadless of [true, false]) {
      for (const autoAskOnDeny of [true, false]) {
        const config = { mode, autoInHeadless, autoAskOnDeny };
        assert.deepEqual(reviewPlan(config, true, true), { kind: "human" });
        assert.deepEqual(reviewPlan(config, false, true), { kind: "blocked", reason: "mandatory" });
        assert.deepEqual(reviewPlan(config, true, false), mode === "interactive"
          ? { kind: "human" }
          : { kind: "auto", askOnDeny: autoAskOnDeny, askOnMissing: true });
        const headless = reviewPlan(config, false, false);
        if (mode === "auto" && autoInHeadless) {
          assert.deepEqual(headless, { kind: "auto", askOnDeny: false, askOnMissing: false });
        } else {
          assert.equal(headless.kind, "blocked");
        }
      }
    }
  }
});
