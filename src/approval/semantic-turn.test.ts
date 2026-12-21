import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { withTemporaryHome } from "../testing/host";
import { SemanticRules } from "./semantic";
import { inspectCommand } from "./semantic-scope";

function reads(body: string, hostTimeout?: number) {
  const { scope, form, turnReads } = inspectCommand(`ssh ops@node-a.invalid '${body}'`);
  assert.ok(scope && form && turnReads);
  return { scope, form, turnReads: { ...turnReads, hostTimeout } };
}

test("turn-only matching ignores old grants and binds every source to the execution context", async () => {
  await withTemporaryHome(async root => {
    const rules = new SemanticRules(root);
    const cwd = join(root, "work");
    const logs = reads("journalctl -n 50", 5);
    const ps = reads("docker ps", 5);
    const pair = reads("docker ps; journalctl -n 10", 5);
    const review = (command = pair) => rules.review("s", cwd, command, "@tiny", root, true);
    rules.add("s", cwd, logs.scope, "@tiny", "Fixed", logs.form, root);
    rules.promote(rules.managed("s", root)[0], "project", "Fixed", "s");
    assert.ok(rules.review("s", cwd, logs, "@tiny", root).match);
    assert.equal(review(logs).match, undefined);
    rules.add("s", cwd, ps.scope, "@tiny", "This turn", ps.turnReads, root);
    assert.equal(review().firstUncoveredRead, 2);
    rules.add("s", cwd, logs.scope, "@tiny", "This turn", logs.turnReads, root);
    const sources = review().readMatches!;
    assert.equal(sources.length, 2);
    assert.equal(review(reads("docker ps")).firstUncoveredRead, 1);
    assert.equal(rules.review("other", cwd, pair, "@tiny", root).readMatches, undefined);
    assert.equal(rules.review("s", cwd, pair, "@current", root).readMatches, undefined);
    assert.equal(rules.review("s", cwd, pair, "@tiny", cwd).readMatches, undefined);
    assert.equal(rules.review("s", root, pair, "@tiny", root).readMatches, undefined);
    assert.throws(() => rules.promote(sources[0], "project", "No", "s"));
    assert.ok(rules.revoke("s", sources[1].rule.id));
    rules.add("s", cwd, logs.scope, "@tiny", "This turn", logs.turnReads, root);
    assert.throws(() => rules.useReads(sources, "s"));
    assert.deepEqual(sources.map(source => source.uses), [0, 0]);
    const current = review().readMatches!;
    rules.useReads(current, "s");
    assert.deepEqual(current.map(source => source.uses), [1, 1]);
    rules.expireWorkflows("s");
    rules.add("s", cwd, pair.scope, "@tiny", "Both", pair.turnReads, root);
    const reordered = review(reads("journalctl -n 5; docker ps", 5)).readMatches!;
    assert.equal(reordered.length, 1);
    rules.useReads(reordered, "s");
    assert.equal(reordered[0].uses, 1);
  });
});
