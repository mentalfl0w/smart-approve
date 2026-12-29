# Contributing to Smart Approve

**English** | [简体中文](CONTRIBUTING.zh-CN.md)

[User guide](README.md) · [Source map](#where-to-make-a-change) · [Host checks](#host-integration-checks) · [Test reports and replay](docs/testing.md)

## Build from source

Use Bun from the repository root. CI also uses Node 24 for package and host checks.

```sh
bun install
bun run typecheck
bun run build
bun test src
```

Both hosts load `dist/index.js`. The build bundles the syntax parsers and leaves the OMP model SDK external. The extension loads that SDK on demand. Rebuild after source changes before you test in a host.

Use an isolated profile for SDK tests. Set `HOME` and `PI_CODING_AGENT_DIR` before startup. Check the path in `/smart-approve status` before any command that saves settings.

## Where to make a change

Start at `src/index.ts` for registration and capability selection. Tests sit beside the modules they cover. Shared host fixtures live in `src/testing/host.ts`.

| Change | Start here | Check alongside it |
| --- | --- | --- |
| Host registration and session lifetime | `src/index.ts`, `src/runtime/session.ts` | `src/index.test.ts` |
| Final checks and native approvals | `src/runtime/dispatch.ts` | `src/runtime/dispatch.test.ts` and the host checks below |
| Bash syntax, Git arguments or working directory | `src/analysis/shell/analyze.ts` | Adjacent syntax and behavior tests |
| Eval calls, directives and write targets | `src/analysis/eval/` | Parser tests and `src/tools/eval-tool.test.ts` |
| Protected paths and symlinks | `src/analysis/paths.ts`, `src/analysis/write-scope.ts` | `src/tools/write-scope.test.ts` |
| Tool inputs, results and service tracking | `src/tools/` | Adjacent gate tests and `gate-harness.ts` |
| Decisions, prompts and grants | `src/approval/flow.ts`, `policy.ts`, `allowlist.ts` | Policy tests and affected tool gates |
| SSH ranges and similar scopes | `src/approval/semantic-scope.ts`, `command-form.ts`, `semantic.ts` | `workflow-*.test.ts` and `bun run replay` |
| Review models and responses | `src/models/reviewer.ts` | Reviewer, protocol and adapter tests |
| Commands and status | `src/runtime/command.ts`, `mode-manager.ts`, `rule-command.ts` | Adjacent command and mode tests |
| Concurrency and cancellation | `src/approval/queue.ts`, `src/runtime/session.ts` | `src/approval/concurrency.test.ts`, `src/tools/write-scope.test.ts` |
| Profiles and persistence | `src/runtime/config.ts`, `json-file.ts`, `src/approval/allowlist.ts` | Host profiles, session switches and legacy files |

### Add a detected behavior

1. Pair an executable operation with similar quoted data that must pass. Keep fixtures as source strings. Set an explicit workspace for path-sensitive cases.
2. Keep syntax and path checks independent of model verdicts and UI. Add the behavior ID and localized label with the analyzer.
3. For Eval, cover a literal argument vector, a dynamic or malformed variant and output text beside an executable call in `src/analysis/eval/syntax.test.ts`. Cover shell wrappers and chains in the Bash tests too.
4. Test the gate with a missing verdict, no UI and a cancelled request. If the target can change, check whether an earlier grant still applies.

For approval changes, use the [decision checklist](docs/testing.md#approval-checklist). Update the relevant [user guide](README.md#guides) when visible behavior changes.

## Host integration checks

Build first. Pass the absolute path to an installed host package. For OMP, a prepared source checkout also works if it has dependencies and a built export viewer.

```sh
bun scripts/check-omp.mjs /path/to/@oh-my-pi/pi-coding-agent
node scripts/check-pi.mjs /path/to/@earendil-works/pi-coding-agent
```

Run the OMP check separately with 19.8.15 and 19.8.16. Use Node 24 and Pi 1.12.0 for the Pi check. Both scripts use temporary profiles, real extension loaders and runners, and scripted dialogs.

By default, neither check executes sample shell commands or contacts a model. The OMP wrapper records tool calls. On macOS or Linux, append `--native` to the OMP 19.8.16 command to exercise native Bash.

The six native checks use `printf` with temporary marker files. They inspect the filesystem after approvals, denials and input changes. Test a real terminal and reviewer separately before publication.

## Check the package

Run `npm run check:package` with dependencies installed and Bun on `PATH`. The `prepack` hook rebuilds the extension. The check installs the tarball offline in a temporary directory with install scripts disabled.

It imports both manifest entries under Node and leaves `dist/index.js` available for host tests. An import checks the package layout, not the host lifecycle. Run the host checks separately.

## Host API reference

| API | Role |
| --- | --- |
| `pi.getAllTools()` | Discover tools at `session_start`, not during factory loading. |
| `session_start`, `session_switch`, `session_shutdown` | Manage session grants, pending reviews and status. |
| `pi.registerCommand("smart-approve", …)` | Register the command and its argument completions. |
| `pi.on("tool_call", …)` | Review Bash, Eval, protected paths and tracked process input. Return `{ block: true, reason }` to stop a call. |
| `pi.supportsFinalToolCall`, `tool_call_final` | Check the effective input before execution on supported hosts. |
| `ctx.getApprovalMode()` | Report the live host mode. |
| `tool_approval_requested`, `tool_approval_resolved` | Match a host answer by approval ID. |
| `ctx.getPendingToolApprovals()`, `ctx.resolveToolApproval()` | Check the live request and optionally relay one manual answer. |
| `pi.on("tool_result", …)` | Match successful results to pending grants and track OMP services. |
| `ctx.hasUI`, `ctx.ui` | Check UI availability. Use `setStatus`, `notify`, `confirm`, `select` or `approve` as supported. |
| `ctx.sessionManager.getBranch()`, `getEntries()` | Collect evidence from session history. |
| `ctx.modelRegistry.complete()`, `completeSimple()` | Request tool-free chat review through Pi or the OMP SDK. |
| `ctx.modelRegistry.classify()`, `createNativeJudge()` | Request typed choices from a Pi classifier or an OMP native judge. |
