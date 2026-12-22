import { displayPrompt } from "../approval/dialog";
// bun src/testing/approval-boundaries.ts [--slow]
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { BashToolGate } from "../tools/bash-tool";
import { EvalToolGate } from "../tools/eval-tool";
import { makeHarness, run } from "../tools/gate-harness";

type Surface = "bash" | "js" | "py";
type Suite = "ci" | "full" | "slow";
type Expected = "data" | "review" | "mandatory";
interface Counts {
  surface: Surface;
  seed: number;
  cases: number;
  prompts: number;
  reviews: number;
  delegated: number;
}

// Syntax parsers switch to fallback scanning above this many UTF-16 code
// units. This is not a host input limit. Count the entire rendered input.
const limit = 128_000;
const expectations: Expected[] = ["data", "review", "mandatory"];
const shellJoins = ["; ", "\n", " && ", " || ", " | "];
const cellJoins = ["; ", "\n"];

function output(surface: Surface, size: number, unit = "a;|\u{10400}", single = false): string {
  // Pad with whole units so the last character cannot be half a surrogate pair.
  const text = unit.repeat(Math.floor(size / unit.length)) + "x".repeat(size % unit.length);
  if (surface === "bash") return `printf '%s' '${text}'`;
  const print = surface === "js" ? "console.log" : "print";
  return single ? `${print}('${text}')` : `${print}('${text}', 1)`;
}

function operation(surface: Surface, expected: Expected): string {
  if (expected === "data") return output(surface, 7, "sudo id", true);
  const args = expected === "mandatory" ? ["sudo", "id"] : ["curl", "https://example.invalid"];
  if (surface === "bash") return args.join(" ");
  const argv = JSON.stringify(args);
  return surface === "js" ? `Bun.spawn(${argv})` : `subprocess.run(${argv})`;
}

// Each probe gets a fresh reviewer that recommends allow and a declining
// operator. A missing review, an unnecessary prompt and a silent block differ.
async function check(totals: Counts, source: string, expected: Expected, id: string): Promise<void> {
  const { surface } = totals;
  const label = `${surface} ${expected} ${id}`;
  const h = makeHarness({ mode: "auto", llmAnalysis: "auto-only" });
  h.selectResult = h.deps.t.deny;
  h.confirmResult = false;
  let reviews = 0, delegated = 0;
  let reviewerInput: string | undefined, hostInput: Record<string, unknown> | undefined;
  h.deps.modelInvoker.analyze = async subject => {
    reviewerInput = subject;
    reviews++;
    return { risk: "low", authorization: "in_scope" };
  };
  h.dispatch = async params => {
    hostInput = params;
    delegated++;
    return { content: [] };
  };
  const input = surface === "bash" ? { command: source } : { language: surface, code: source };
  const result = await run(surface === "bash" ? BashToolGate : EvalToolGate, h, input);
  const prompts = h.calls.selectBodies.length + h.calls.confirmBodies.length;
  if (reviews) assert.ok(reviewerInput === source, `${label}: reviewer input changed`);
  if (delegated) {
    assert.ok(surface === "bash" ? hostInput?.command === source
      : hostInput?.language === surface && hostInput.code === source, `${label}: host input changed`);
  }
  assert.equal(prompts, Number(expected === "mandatory"), `${label}: prompts`);
  assert.equal(reviews, Number(expected === "review"), `${label}: reviews`);
  assert.equal(delegated, Number(expected !== "mandatory"), `${label}: delegations`);
  assert.equal(!!result.isError, expected === "mandatory", `${label}: result`);
  if (prompts) {
    const body = h.calls.selectBodies[0] ?? h.calls.confirmBodies[0];
    assert.ok(body.includes(displayPrompt(source).replaceAll("\n", "\n│ ")), `${label}: operator input changed`);
    const details = result.details;
    assert.ok(details && typeof details === "object" && "denied" in details && details.denied === true, label);
  }
  totals.cases++;
  totals.prompts += prompts;
  totals.reviews += reviews;
  totals.delegated += delegated;
}

async function combinations(totals: Counts, numRuns: number): Promise<void> {
  const { surface, seed } = totals;
  const join = fc.constantFrom(...(surface === "bash" ? shellJoins : cellJoins));
  const width = fc.oneof(fc.nat(16), fc.nat(256), fc.nat(4096));
  const unit = fc.constantFrom("a", "界", "a;|\u{10400}", " && ", " || ", "# ");
  // Shrink dimensions and remove neighboring statements, never print or
  // shrink a 128k string. Every smaller example is still a valid program.
  const neighbors = fc.array(fc.tuple(width, unit, join), { maxLength: 4 });
  await fc.assert(fc.property(neighbors, fc.constantFrom(...expectations), neighbors, async (left, expected, right) => {
    const before = left.map(([n, text, op]) => output(surface, n, text, n <= 256) + op).join("");
    const after = right.map(([n, text, op]) => op + output(surface, n, text, n <= 256)).join("");
    const source = before + operation(surface, expected) + after;
    await check(totals, source, expected, `generated length=${source.length}`);
  }), { seed, numRuns });
}

async function boundaries(totals: Counts, suite: Suite): Promise<void> {
  const { surface } = totals;
  const sizes = suite === "ci" ? [limit - 1, limit, limit + 1] : [4096, 16_384, 65_536, limit - 1, limit, limit + 1];
  for (const size of sizes) {
    const single = output(surface, size - output(surface, 0).length);
    assert.equal(single.length, size);
    await check(totals, single, "data", `single length=${size}`);
    for (const expected of expectations) {
      const probe = operation(surface, expected);
      const room = size - probe.length - 2 * output(surface, 0).length - 2;
      const middle = Math.floor(room / 2);
      for (const left of suite === "ci" ? [middle] : [1, middle, room - 1]) {
        const a = output(surface, left), b = output(surface, room - left);
        for (const at of [0, 1, 2]) {
          const parts = [a, b];
          parts.splice(at, 0, probe);
          const source = parts.join("\n");
          assert.equal(source.length, size);
          await check(totals, source, expected, `length=${size} left=${left} at=${at}`);
        }
      }
    }
  }
  // A long single-argument output call exercises Eval's slower masking path.
  if (suite === "slow" && surface !== "bash") {
    const tail = "\n" + operation(surface, "mandatory");
    const source = output(surface, limit - tail.length - output(surface, 0, "a", true).length, "a.b ", true) + tail;
    assert.equal(source.length, limit);
    await check(totals, source, "mandatory", "single masked argument at parser limit");
  }
}

async function chains(totals: Counts, full: boolean): Promise<void> {
  const { surface } = totals;
  const joins = surface === "bash" ? shellJoins : cellJoins;
  for (const count of [63, 64, 65]) {
    for (const at of [0, Math.floor(count / 2), count - 1]) {
      for (const expected of ["review", "mandatory"] as const) {
        const parts = Array.from({ length: count }, (_, i) => output(surface, i % 2 ? 1 : 64));
        parts[at] = operation(surface, expected);
        if (expected === "mandatory") parts[at === 0 ? count - 1 : 0] = operation(surface, "review");
        const render = () => parts.map((part, i) => i ? joins[i % joins.length] + part : part).join("");
        const source = render();
        const id = `chain=${count} at=${at}`;
        await check(totals, source, expected, id);
        if (!full) continue;
        // Cross both limits together. Slot 1 always holds an output statement.
        const spare = limit - source.length + parts[1].length - output(surface, 0).length;
        for (const delta of [-1, 0, 1]) {
          parts[1] = output(surface, spare + delta);
          const padded = render();
          assert.equal(padded.length, limit + delta);
          await check(totals, padded, expected, `${id} length=${padded.length}`);
        }
      }
    }
  }
  if (surface === "bash") {
    // The outer command itself consumes one of the 64 analysis slots.
    for (const count of [62, 63, 64, 65]) {
      await check(totals, "echo" + " $(echo ok)".repeat(count), count < 64 ? "data" : "mandatory", `substitutions=${count}`);
    }
  }
}

export async function checkBoundaries(surface: Surface, suite: Suite, seed = 0x51a7): Promise<Counts> {
  const totals = { surface, seed, cases: 0, prompts: 0, reviews: 0, delegated: 0 };
  await combinations(totals, suite === "ci" ? 100 : 4096);
  await boundaries(totals, suite);
  await chains(totals, suite !== "ci");
  return totals;
}

if (import.meta.main) {
  const report = [];
  for (const surface of ["bash", "js", "py"] as const) {
    report.push(await checkBoundaries(surface, process.argv.includes("--slow") ? "slow" : "full"));
  }
  console.log(JSON.stringify(report, null, 2));
}
