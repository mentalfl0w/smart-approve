import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "unbash";
import { simpleCommand } from "../analysis/shell/syntax";
import { withTemporaryHome } from "../testing/host";
import type { ManagedRule } from "./rule-types";
import { SemanticRules } from "./semantic";
import { inspectCommand } from "./semantic-scope";

// Issue #21 B, offline experiment only. Never delegate or consume a grant.
// The production gate still requires one grant covering the complete call.
test("a hypothetical opt-in SSH pair expires with either selected session grant", async () => {
  await withTemporaryHome(async home => {
    const rules = new SemanticRules(home);
    const session = "pair", model = "@tiny";
    const ssh = (body: string) => `ssh ops@node-a.invalid '${body}'`;
    const ps = ssh("docker ps");
    const logs = (n: number) => ssh(`journalctl -n ${n}`);
    const bundle = ssh("docker ps; journalctl -n 10");

    function live(input: string) {
      const ev = inspectCommand(input, home, home);
      if (!ev?.scope || !ev.form || ev.critical) return;
      return rules.review(session, home, { scope: ev.scope, form: ev.form }, model, home).match;
    }

    function seed(input: string) {
      const ev = inspectCommand(input, home, home);
      assert.ok(ev?.scope && ev.form && !ev.critical);
      rules.add(session, home, ev.scope, model, "Read for diagnostics", ev.form, home);
      const entry = live(input);
      assert.ok(entry && entry.level === "session");
      return entry;
    }

    function eligible(input: string, selected?: readonly [ManagedRule, ManagedRule]): boolean {
      if (!selected || selected.some(entry => entry.level !== "session") ||
          selected[1].forms?.[0].limit?.option !== "--lines") return false;
      const full = inspectCommand(input, home, home);
      const payload = simpleCommand(input)?.suffix.at(-1);
      if (!full?.form || full.critical || payload?.type !== "Word") return false;
      const connection = input.slice(0, payload.pos).trimEnd();
      if (full.scope !== connection + " :: docker ; journalctl") return false;
      // Inspect the remote list, never a local separator between two SSH calls.
      const right = parse(payload.value).commands[1]?.command;
      if (right?.type !== "Command") return false;
      const count = right.suffix[1];
      if (count?.type !== "Word") return false;
      const journal = `journalctl -n ${count.text}`;
      if (input !== `${connection} 'docker ps; ${journal}'`) return false;
      return live(`${connection} 'docker ps'`) === selected[0] &&
        live(`${connection} '${journal}'`) === selected[1];
    }

    const pair = [seed(ps), seed(logs(50))] as const;
    assert.equal(live(bundle), undefined);
    assert.equal(eligible(bundle), false);
    assert.ok(eligible(bundle, pair));
    assert.ok(eligible(bundle.replace("10", "50"), pair));
    for (const input of [`${ps}; ${logs(10)}`, bundle.replace(";", " |"), bundle.replace(";", " &&"),
      bundle.replace("10", "51"), bundle.replace("node-a", "node-b"), ssh("journalctl -n 10; docker ps")]) {
      assert.equal(eligible(input, pair), false, input);
    }

    assert.ok(rules.revoke(session, pair[1].rule.id, home));
    assert.equal(eligible(bundle, pair), false);
    assert.equal(live(ps), pair[0]);
    assert.equal(live(logs(10)), undefined);
    const replacement = seed(logs(50));
    assert.equal(live(logs(10)), replacement);
    assert.equal(eligible(bundle, pair), false);
    const renewed = [pair[0], replacement] as const;
    assert.ok(eligible(bundle, renewed));
    assert.ok(rules.revoke(session, pair[0].rule.id, home));
    assert.equal(eligible(bundle, renewed), false);
    assert.equal(live(logs(10)), replacement);
    assert.ok([...pair, replacement].every(entry => entry.uses === 0));
  });
});
