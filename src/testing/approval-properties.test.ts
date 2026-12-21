import assert from "node:assert/strict";
import { test } from "node:test";
import { checkApprovals } from "./approval-properties";

// Each runner checks every decision before aggregation. Equivalent launches
// should also cost the same number of reviews and operator decisions.
test("Bash and both Eval languages preserve the same approval boundaries", async () => {
  const bash = await checkApprovals("bash");
  for (const language of ["js", "py"] as const) {
    assert.deepEqual(await checkApprovals(language), bash, language);
  }
});
