// Run with Node 24 after building, passing the path to @earendil-works/pi-coding-agent.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const host = resolve(process.argv[2] ?? "node_modules/@earendil-works/pi-coding-agent");
const { version } = JSON.parse(readFileSync(join(host, "package.json"), "utf8"));
const temp = mkdtempSync(join(tmpdir(), "smart-approve-pi-"));
try {
  Object.assign(process.env, { HOME: temp, USERPROFILE: temp, PI_CODING_AGENT_DIR: temp, LC_ALL: "en_US" });
  const load = file => import(pathToFileURL(join(host, "dist/core", file + ".js")).href);
  const { loadExtensions } = await load("extensions/loader");
  const { ExtensionRunner } = await load("extensions/runner");
  const { SessionManager } = await load("session-manager");
  for (const reviewAll of [false, true]) {
    writeFileSync(join(temp, "smart-approve.json"), JSON.stringify({
      reviewAll, relayManualApproval: true, llmAnalysis: false, rememberDecisions: false,
    }));
    const loaded = await loadExtensions([resolve("dist/index.js")], temp);
    assert.deepEqual(loaded.errors, []);
    const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, temp, SessionManager.inMemory(temp), {});
    const errors = [], prompts = [];
    runner.onError(e => errors.push(e.error));
    runner.bindCore({ getAllTools: () => [{ name: "bash" }] }, {
      getModel: () => undefined, getSignal: () => undefined, isIdle: () => true, hasPendingMessages: () => false,
    });
    runner.setUIContext({ setStatus() {}, notify() {}, async confirm() {
      prompts.push("confirm");
      return prompts.length === 1;
    } }, "tui");
    await runner.emit({ type: "session_start", reason: "startup" });
    for (const toolCallId of ["allow", "deny"]) {
      const call = { toolCallId, toolName: "bash", input: { command: "echo original" } };
      const result = await runner.emitToolCall({ ...call, type: "tool_call" });
      assert.equal(!!result?.block, reviewAll && toolCallId === "deny");
      if (!result?.block) await runner.emitToolResult({ ...call, type: "tool_result", content: [], isError: false });
    }
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    assert.equal(prompts.length, reviewAll ? 2 : 0);
    assert.deepEqual(errors, []);
  }
  console.log(`Pi ${version}: 4 call checks passed`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
