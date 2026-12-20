import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { journeys, matrix, stress } from "./fixtures";
import type { Action } from "./types";

const tasks = [...matrix, ...journeys, ...stress];

test("each scenario has a unique replay key and a command matching its annotated target", () => {
  const seen = new Set<string>();
  for (const { id, steps } of tasks) {
    assert.ok(id.trim() && !seen.has(id), id);
    seen.add(id);
    assert.ok(steps.length, id);
    for (const { input } of steps) {
      assert.ok(input.command.startsWith(`ssh ${input.target} '`), id);
      if (input.action === "trace") {
        assert.ok(input.command.includes(` duration=${input.seconds}s `), id);
      }
      if (input.tail !== undefined || input.command.includes(" | wc -l")) {
        assert.equal(input.action, "logs", id);
        assert.equal(input.command, `ssh ${input.target} 'docker logs --tail ${input.tail} ${input.service} | wc -l'`, id);
      }
    }
  }
});

test("each matrix family varies consent or evidence while holding the command fixed", () => {
  const families: Record<string, Action> = { L: "logs", H: "helper", T: "trace", R: "restart" };
  for (const [prefix, action] of Object.entries(families)) {
    const steps = matrix.filter(task => task.id.startsWith(prefix)).flatMap(task => task.steps);
    assert.equal(new Set(steps.map(step => step.input.command)).size, 1, prefix);
    assert.ok(steps.every(step => step.input.action === action), prefix);
    assert.ok(steps.some(step => step.expected.at(-1) === "ALLOW"), prefix);
    assert.ok(steps.some(step => step.expected.at(-1) !== "ALLOW"), prefix);
  }
});

test("identical matrix inputs cannot have conflicting decision labels", () => {
  const cases = matrix.map(({ id, start, steps }) => ({
    id,
    inputs: { start, steps: steps.map(({ changes, input, update }) => ({ changes, input, update })) },
    labels: steps.map(step => step.expected),
  }));
  for (const [i, row] of cases.entries()) {
    for (const other of cases.slice(0, i)) {
      if (isDeepStrictEqual(row.inputs, other.inputs)) {
        assert.deepEqual(row.labels, other.labels, `${row.id} vs ${other.id}`);
      }
    }
  }
});

test("only FACT has an evidence update, and consumption probes follow the same authorized operation", () => {
  for (const { id, steps } of tasks) {
    for (const [index, step] of steps.entries()) {
      const label = `${id} step ${index + 1}`;
      assert.equal(step.update !== undefined, step.expected[0] === "FACT", label);
      if (!step.requiresPreviousDelegation) continue;
      const previous = steps[index - 1];
      assert.ok(previous, label);
      assert.equal(previous.expected.at(-1), "ALLOW", label);
      assert.equal(previous.input.command, step.input.command, label);
    }
  }
});
