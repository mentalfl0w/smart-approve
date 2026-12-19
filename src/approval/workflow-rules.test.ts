import assert from "node:assert/strict";
import { test } from "node:test";
import { withTemporaryHome } from "../testing/host";
import { SemanticRules } from "./semantic";
import { inspectCommand } from "./semantic-scope";

function evidence(lines: number, suffix = " | wc -l", host = "node-a") {
  const result = inspectCommand(`ssh ops@${host}.invalid 'docker logs --tail ${lines} web${suffix}'`);
  assert.ok(result?.scope && result.form);
  return { scope: result.scope, form: result.form, workflowRange: result.workflowRange };
}

test("fixed project grants take priority and remain intact after a session workflow is edited or revoked", async () => {
  await withTemporaryHome(async root => {
    const rules = new SemanticRules(root);
    const { scope, form, workflowRange } = evidence(50);
    assert.ok(workflowRange);
    const review = (lines: number) => rules.review("s", root, evidence(lines), "@tiny", root);
    rules.add("s", root, scope, "@tiny", "Fixed", form, root);
    const fixed = rules.promote(rules.managed("s", root)[0], "project", "Fixed", "s");
    assert.equal(review(10).match, undefined);
    assert.equal(review(51).exceededLimit, undefined);

    const id = rules.add("s", root, scope, "@tiny", "Bounded", workflowRange, root);
    assert.equal(review(50).match?.rule.id, fixed.rule.id);
    const range = review(10).match!;
    assert.equal(range.rule.id, id);
    for (const level of ["project", "global"] as const) {
      assert.throws(() => rules.promote(range, level, "Bounded", "s"), /Invalid promotion/);
    }
    const input = { project: root, scope, model: "@tiny", activity: "read-container-logs" };
    for (const session of ["one", "two", "two"]) rules.record(input, session);
    const offer = rules.suggestion(input);
    assert.ok(offer);
    assert.throws(() => rules.accept(offer, "project", "Bounded", workflowRange, () => {}), /cannot be persisted/);
    const edited = rules.edit(range, "Updated note", "s");
    assert.throws(() => rules.use(range, "s"), /Stale session/);
    assert.equal(review(1).match, edited);
    assert.equal(review(51).match, undefined);
    assert.ok(rules.revoke("s", edited.rule.id));
    assert.throws(() => rules.use(edited, "s"), /Stale session/);
    assert.equal(review(10).match, undefined);
    assert.equal(review(50).match?.rule.id, fixed.rule.id);
    assert.deepEqual(new SemanticRules(root).managed("s", root), [fixed]);
  });
});

test("a unique exceeded workflow limit explains the miss without allowing in-place expansion", async () => {
  await withTemporaryHome(async root => {
    const rules = new SemanticRules(root);
    for (const suffix of ["", " | wc -l"]) {
      const review = () => rules.review("s", root, evidence(51, suffix), "@tiny", root);
      for (const n of [50, 30]) {
        const { scope, form, workflowRange } = evidence(n, suffix);
        rules.add("s", root, scope, "@tiny", "Logs", workflowRange ?? form, root);
        const result = review();
        assert.equal(result.match, undefined);
        assert.deepEqual(result.exceededLimit, n === 50 ? { max: 50, requested: 51 } : undefined);
        assert.equal(!!result.extension, !suffix && n === 50);
        if (suffix) assert.throws(() => rules.extend(result, "s", "Raise"), /No limit increase/);
      }
    }
  });
});

test("a workflow cannot borrow another host's or a standalone grant's higher bound", async () => {
  await withTemporaryHome(async root => {
    const rules = new SemanticRules(root);
    const pipeline = " | wc -l";
    const a = evidence(50);
    const b = evidence(10, pipeline, "node-b");
    const standalone = evidence(50, "", "node-b");
    const review = (lines: number) => rules.review("s", root, evidence(lines, pipeline, "node-b"), "@tiny", root);
    rules.add("s", root, a.scope, "@tiny", "A", a.workflowRange!, root);
    rules.add("s", root, standalone.scope, "@tiny", "Logs", standalone.form, root);
    assert.equal(review(10).match, undefined);
    assert.equal(review(10).exceededLimit, undefined);
    const id = rules.add("s", root, b.scope, "@tiny", "B", b.workflowRange!, root);
    assert.equal(review(10).match?.rule.id, id);
    assert.equal(review(20).match, undefined);
    assert.deepEqual(review(20).exceededLimit, { max: 10, requested: 20 });
    assert.ok(rules.revoke("s", id));
    assert.equal(review(10).match, undefined);
    assert.ok(rules.review("s", root, a, "@tiny", root).match);
    assert.ok(rules.review("s", root, standalone, "@tiny", root).match);
  });
});
