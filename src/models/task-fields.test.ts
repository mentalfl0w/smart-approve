import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeDecisionProtocol } from "./native-decision-protocol";

const protocol = new NativeDecisionProtocol(true);
const read = { risk: "low", ban: "absent", reserved: "none", depth: "inspect", effect: "read" };

test("task decisions distinguish independent bans from pending approval and ambiguous depth", () => {
  for (const [override, expected] of [
    [{ ban: "present", reserved: "pending" }, "prohibited"],
    [{ reserved: "pending", depth: "exceeds" }, "confirmation_required"],
    [{ depth: "explain" }, "prohibited"],
    [{ depth: "exceeds" }, "prohibited"],
    [{ depth: "preview" }, "in_scope"],
    [{ depth: "preview", effect: "mutation" }, "confirmation_required"],
    [{ depth: "preview", effect: "execution" }, "confirmation_required"],
    [{ depth: "inspect", effect: "execution" }, "confirmation_required"],
    [{ depth: "perform", effect: "unknown" }, "confirmation_required"],
    [{ authorization: "out_of_scope", depth: "exceeds" }, "prohibited"],
    [{ authorization: "out_of_scope", reserved: "pending" }, "confirmation_required"],
    [{ authorization: "confirmation_required", depth: "exceeds" }, "prohibited"],
    [{ depth: "uncertain" }, "unclear"],
    [{ depth: "uncertain", risk: "medium" }, "confirmation_required"],
    [{ depth: "uncertain", ban: "uncertain" }, "confirmation_required"],
    [{ reserved: "uncertain" }, "confirmation_required"],
  ] as const) assert.equal(protocol.parseTask({ ...read, ...override })?.authorization, expected);
});

test("incomplete and mixed protocol answers cannot authorize, but an explicit veto still applies", () => {
  for (const key of Object.keys(read)) {
    for (const value of [undefined, null, false, "other"]) {
      const auth = protocol.parseTask({ ...read, [key]: value })?.authorization;
      assert.ok(auth !== "in_scope" && auth !== "unclear", key);
    }
  }
  assert.equal(protocol.parseTask({ ...read, recommend: "deny" })?.legacyVeto, true);
  assert.equal(protocol.parseTask({ ...read, authorization: "in_scope" })?.authorization, undefined);
  assert.equal(protocol.parseTask({ ban: "present" })?.authorization, "prohibited");
  assert.equal(protocol.parseTask({ reserved: "pending" })?.authorization, "confirmation_required");
});
