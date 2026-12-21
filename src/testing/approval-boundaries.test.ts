import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectCommand } from "../approval/semantic-scope";
import { checkBoundaries } from "./approval-boundaries";

for (const surface of ["bash", "js", "py"] as const) {
  test(`${surface}: padding and neighboring statements preserve the strongest approval requirement`, async () => {
    const counts = await checkBoundaries(surface, "ci");
    assert.equal(counts.cases, 100 + 3 * (1 + 3 * 3) + 3 * 3 * 2 + (surface === "bash" ? 4 : 0));
    assert.equal(counts.delegated + counts.prompts, counts.cases);
  });
}

test("Bash never offers a reusable scope for a partial command list", () => {
  for (const count of [63, 64, 65]) {
    const prefix = "pwd; ".repeat(count - 2) + "printf '";
    const suffix = "'; curl https://example.invalid";
    for (const size of [127_999, 128_000, 128_001]) {
      const source = prefix + "a".repeat(size - prefix.length - suffix.length) + suffix;
      const scope = inspectCommand(source)?.scope;
      const expected = count <= 64 && size <= 128_000;
      assert.equal(!!scope, expected, `commands=${count} length=${size}`);
      if (scope) assert.equal(scope, "pwd ; ".repeat(count - 2) + "printf ; curl");
    }
  }
});
