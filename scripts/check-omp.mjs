// Run bun run build, then bun scripts/check-omp.mjs /path/to/@oh-my-pi/pi-coding-agent
// Accepts an installed package or a prepared packages/coding-agent checkout. Add --native for temporary file checks with OMP Bash.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const host = resolve(process.argv[2] ?? "node_modules/@oh-my-pi/pi-coding-agent");
const { version } = JSON.parse(readFileSync(join(host, "package.json"), "utf8"));
assert.ok(["19.8.15", "19.8.16"].includes(version), "Use the pinned OMP versions for this comparison");
const legacy = version === "19.8.15";
const native = process.argv.includes("--native");
if (native) assert.ok(!legacy && process.platform !== "win32", "Use OMP 19.8.16 on macOS or Linux for --native");
const root = process.cwd();
const plugin = resolve("dist/index.js");
const temp = mkdtempSync(join(tmpdir(), "smart-approve-omp-"));
const profile = join(temp, "agent");
try {
  delete process.env.PI_PROFILE;
  delete process.env.OMP_PROFILE;
  Object.assign(process.env, { HOME: temp, USERPROFILE: temp, PI_CODING_AGENT_DIR: profile, LC_ALL: "en_US" });
  mkdirSync(profile);
  const load = file => import(pathToFileURL(join(host, "src", file + ".ts")).href);
  const { Settings } = await load("config/settings");
  const { resolveApprovalFromContext } = await load("tools/approval");
  const { SessionManager } = await load("session/session-manager");
  const { loadExtensions } = await load("extensibility/extensions/loader");
  const { ExtensionRunner } = await load("extensibility/extensions/runner");
  const { ExtensionToolWrapper } = await load("extensibility/extensions/wrapper");
  const BashTool = native && (await load("tools/bash")).BashTool;
  if (native) process.chdir(temp);
  const rewrite = join(temp, "rewrite.js");
  const replacement = native ? "printf revised > other.txt" : "echo revised";
  writeFileSync(rewrite, `export default pi => { pi.on("tool_call", () => ({input: {command: "${replacement}"}})) }`);
  const both = ["plugin", "host"], once = ["plugin"], linked = legacy ? both : once;
  const cases = [
    { name: "unflagged", review: false, mode: "yolo", prompts: [] },
    { name: "normal", mode: "yolo", prompts: once },
    { name: "rewrite", rewrite: true, mode: "yolo", prompts: once },
    { name: "unflagged rewrite", review: false, rewrite: true, mode: "yolo", prompts: [] },
    { name: "default", prompts: both },
    { name: "relay", relay: true, prompts: linked },
    { name: "relay rewrite", relay: true, rewrite: true, prompts: both },
    { name: "explicit policy", relay: true, policy: true, prompts: both },
    { name: "host only", relay: true, review: false, prompts: ["host"] },
    { name: "loop", loop: true, mode: "yolo", prompts: once },
    { name: "loop relay", loop: true, relay: true, prompts: linked },
    { name: "loop rewrite", loop: true, rewrite: true, mode: "yolo", prompts: once },
    { name: "host denies", deny: "host", prompts: both },
    { name: "nested", parent: "outer", mode: "yolo", prompts: once },
    { name: "restriction", restricted: true, mode: "yolo", relay: true, prompts: both },
    { name: "tool policy", toolPolicy: true, relay: true, prompts: both },
    { name: "masked", masked: true, relay: true, prompts: both },
    { name: "write mode", mode: "write", relay: true, prompts: linked },
    { name: "operator denies", relay: true, deny: "plugin", prompts: once },
  ];
  const selected = native ? cases.filter(c =>
    ["default", "relay", "explicit policy", "rewrite", "host denies", "operator denies"].includes(c.name)) : cases;
  for (const c of selected) {
    const settings = Settings.isolated({
      "tools.approvalMode": c.mode ?? "always-ask",
      ...(c.policy && { "tools.approval": { bash: "prompt" } }),
      ...(c.restricted && { "tools.restrictedFolders": [join(temp, "protected")] }),
    });
    writeFileSync(join(profile, "smart-approve.json"), JSON.stringify({
      llmAnalysis: false, rememberDecisions: false, reviewAll: c.review !== false,
      ...(c.relay && { relayManualApproval: true }),
    }));
    const loaded = await loadExtensions(c.rewrite ? [plugin, rewrite] : [plugin], temp);
    assert.deepEqual(loaded.errors, []);
    const sessionManager = SessionManager.inMemory();
    const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, temp, sessionManager, {}, undefined, settings);
    runner.setApprovalModeReader?.(() => resolveApprovalFromContext({ settings }).approvalMode);
    const errors = [], prompts = [], runs = [], notices = [];
    runner.onError(event => errors.push(event.error));
    const ui = {
      setStatus() {},
      notify(message) { notices.push(message); },
      async approve(_prompt, opts) {
        const who = opts?.toolCallId ? "host" : "plugin";
        prompts.push(who);
        return who === c.deny ? "deny" : "once";
      },
    };
    runner.initialize({ getAllTools: () => [{ name: "bash" }] },
      { getModel: () => undefined, isIdle: () => true, hasPendingMessages: () => false, getSkills: () => [] },
      undefined, Object.create(ui), "tui");
    await runner.emit({ type: "session_start" });
    const wrapper = new ExtensionToolWrapper(native ? new BashTool({
      cwd: temp, hasUI: true, settings, getSessionFile: () => null, getSessionId: () => sessionManager.getSessionId(),
      getSessionSpawns: () => "*", backgroundLifecycle: "interactive", isToolActive: name => name === "bash",
    }) : {
      name: "bash", label: "bash", description: "Record arguments only",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      approval: c.toolPolicy ? () => ({ tier: "exec", policy: "prompt" }) : "exec",
      approvalRestrictionPaths: () => [join(temp, "protected", "file")],
      async execute(_id, params) {
        runs.push(params.command);
        return { content: [{ type: "text", text: "done" }] };
      },
    }, runner);
    const signal = new AbortController().signal;
    let input = { command: native ? "printf ok > proof.txt" : "echo original" };
    if (c.loop) {
      // Mirror AgentSession's pre-dispatch markers so the wrapper won't emit a second early event.
      runner.markLoopToolCall("call", "bash");
      runner.markToolCallEmitted("call", "bash");
      const early = await runner.emitToolCall({ type: "tool_call", toolName: "bash", toolCallId: "call", input }, signal);
      assert.ok(!early?.block, c.name);
      input = early?.input ?? input;
    }
    const run = wrapper.execute("call", input, signal, undefined, {
      settings, sessionManager, parentToolCallId: c.parent,
      toolSecrets: c.masked ? {
        prepareArguments: v => ({ ...v }), sanitizeText: t => t,
        sanitizeArguments: v => ({ ...v, command: "echo placeholder" }), transformResult: v => v,
      } : undefined,
    });
    const changed = !legacy && c.rewrite;
    if (c.deny || changed) await assert.rejects(run, changed ? /input changed/i : /denied/i, c.name);
    else await run;
    assert.deepEqual(prompts, c.prompts, c.name);
    if (native) {
      const file = join(temp, "proof.txt");
      assert.equal(await Bun.file(join(temp, "other.txt")).exists(), false, c.name);
      if (changed || c.deny) assert.equal(await Bun.file(file).exists(), false, c.name);
      else {
        assert.equal(readFileSync(file, "utf8"), "ok", c.name);
        rmSync(file);
      }
    } else assert.deepEqual(runs, changed || c.deny ? [] : [c.rewrite ? replacement : "echo original"], c.name);
    if (!legacy && c.name === "relay") {
      const command = runner.getRegisteredCommands().find(cmd => cmd.name === "smart-approve");
      await command.handler("status", runner.createCommandContext());
      assert.match(notices.at(-1), /Host approval mode: always-ask/);
      await command.handler("history", runner.createCommandContext());
      assert.match(notices.at(-1), /OMP · Allowed · Extension/);
    }
    await runner.emit({ type: "session_shutdown" });
    assert.deepEqual(errors, [], c.name);
  }
  if (!native && !legacy) {
    // Real runner and session, no SSH connection or model provider.
    const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
    writeFileSync(join(profile, "smart-approve.json"), JSON.stringify({
      taskScopedApprovals: true, mode: "auto", model: "fixture/model",
    }));
    const loaded = await loadExtensions([plugin], temp);
    assert.deepEqual(loaded.errors, []);
    const session = SessionManager.inMemory();
    const model = { id: "model", provider: "fixture", api: "openai-completions", kind: "chat" };
    let prompts = 0, reviews = 0, runs = 0;
    const registry = { find: () => model, complete: async () => {
      reviews++;
      return { role: "assistant", model: model.id, provider: model.provider, stopReason: "stop",
        content: [{ type: "text", text: '{"risk":"low","authorization":"in_scope"}' }] };
    } };
    const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, temp, session, registry, undefined, settings);
    const errors = [];
    runner.onError(event => errors.push(event.error));
    runner.initialize({ getAllTools: () => [{ name: "bash" }] },
      { getModel: () => undefined, isIdle: () => true, hasPendingMessages: () => false, getSkills: () => [] },
      undefined, { setStatus() {}, notify() {}, async select(_title, choices) {
        prompts++;
        return choices.find(c => c.startsWith("Preapprove this range"));
      }, async confirm() { prompts++; return false; } }, "tui");
    await runner.emit({ type: "session_start" });
    const wrapper = new ExtensionToolWrapper({
      name: "bash", label: "bash", description: "Record only", approval: "exec",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      async execute() { runs++; return { content: [{ type: "text", text: "recorded" }] }; },
    }, runner);
    const user = async text => {
      await runner.emitInput(text, undefined, "interactive");
      const message = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
      session.appendMessage(message);
      await runner.emit({ type: "message_start", message });
    };
    const call = n => wrapper.execute("read-" + n,
      { command: `ssh reader@queue.invalid 'journalctl -n ${n}'` },
      new AbortController().signal, undefined, { settings, sessionManager: session });
    await user("Review the queue service journal.");
    await call(80);
    await call(40);
    assert.deepEqual([runs, prompts, reviews], [2, 1, 0]);
    await user("Compare the most recent journal entries.");
    await call(20);
    await call(10);
    assert.deepEqual([runs, prompts, reviews], [4, 1, 2]);
    await user("No more log reads.");
    await assert.rejects(call(5));
    assert.deepEqual([runs, prompts, reviews], [4, 1, 2]);
    await user("Check the working tree status.");
    await wrapper.execute("local-status", { command: "git status" },
      new AbortController().signal, undefined, { settings, sessionManager: session });
    assert.deepEqual([runs, prompts, reviews], [5, 1, 3], "one review and no prompt for unflagged Bash");
    assert.deepEqual(errors, []);
    await runner.emit({ type: "session_shutdown" });
    console.log("OMP task approvals: bounded reads, rechecks, stop and unflagged Bash review passed");
  }
  console.log(`OMP ${version}: ${selected.length} ${native ? "native Bash" : "approval"} checks passed`);
} finally {
  process.chdir(root);
  rmSync(temp, { recursive: true, force: true });
}
