# Working on Smart Approve

Use Bun for builds and tests. From a fresh checkout, run these commands at the repository root.

```sh
bun install
bun run typecheck
bun run build
bun test src
```

Both host manifests point at `dist/index.js`. The build bundles the syntax parsers. OMP's model SDK stays external and loads on demand. Run the build after editing source when testing the plugin in a host.

Before publishing, run `npm run check:package` with Bun on your path and dependencies installed. The `prepack` hook rebuilds the entry. The check installs the actual tarball offline into a temporary directory with install scripts disabled, then imports both manifest entries under Node. It leaves the checkout's `dist/index.js` available for host testing. A local import checks the package layout only. Exercise both host loaders separately.

## Where to make a change

| Change | Start here | Check alongside it |
|---|---|---|
| Host registration or session switching | `src/index.ts` and `src/runtime/session.ts` | `src/index.test.ts` |
| Bash words, redirects, Git or cwd | `src/analysis/shell/analyze.ts` | Adjacent syntax and behavior tests |
| Eval calls, magic directives or write targets | `src/analysis/eval/source.ts`, `analyze.ts` and `write-review.ts` | Adjacent analyzer tests and `src/tools/eval-tool.test.ts` |
| Tool-specific parameters or delegation | `src/tools` | Corresponding tool tests and `gate-harness.ts` |
| Interactive or headless decisions | `src/approval/flow.ts` and `policy.ts` | Policy tests and the affected gate tests |
| SSH pipeline ranges | `src/approval/semantic-scope.ts`, `command-form.ts` and `semantic.ts` | `src/approval/workflow-*.test.ts` and `bun run replay` |
| Model selection and SDK calls | `src/models/reviewer.ts` | Reviewer, protocol and adapter tests |
| Slash command and status | `src/runtime/command.ts` and `src/runtime/mode-manager.ts` | `src/runtime/command.test.ts` and `src/runtime/mode-manager.test.ts` |
| Concurrent reviews and cancellation | `src/approval/queue.ts` and `src/runtime/session.ts` | `src/approval/concurrency.test.ts` and `src/tools/write-scope.test.ts` |
| Configuration and persistence | `src/runtime/config.ts`, `src/approval/allowlist.ts` and `src/runtime/json-file.ts` | Both host profiles, session switches and legacy files |

Host-level tests share `src/testing/host.ts`. Use an isolated profile for SDK tests. Set `HOME` and `PI_CODING_AGENT_DIR` before starting the process and check the path reported by `/smart-approve status` before exercising commands that save settings.

## Adding a behavior

Start with a pair of examples. Include the operation you want to flag and a similar piece of data that should pass. A quoted shell example in a document and an executable command make a useful pair. Keep fixtures as source strings. Give tests an explicit workspace when the distinction between a project path and a temporary directory matters.

For Eval parser work, add fixtures to `src/analysis/eval/syntax.test.ts`. Include a literal argument vector, a dynamic or malformed variant and a cell that combines output text with a separate executable call. Shell wrappers and command chains should also exercise the shared Bash tests.

Keep syntax and path checks independent of model verdicts and UI. Add the behavior identifier and localized label alongside the analyzer. Then test what the gate does with a missing model verdict, a headless caller and a cancelled request. When a target can change between calls, check whether a previous grant is still meaningful.

## Reviewing changes to the approval flow

- A remembered grant represents an explicit human choice. File approvals also bind the destination recorded in `src/analysis/write-scope.ts`. Use `src/tools/write-scope.test.ts` to check changes during and after approval. An automatic approval and an allow-once choice never create grants.
- Keep context, prompt evidence and the display text separate. Direct protected-file requests omit edits and conversation excerpts by default. Test the fields received by the review adapter.
- In interactive mode, one user-confirmed scope must cover the entire operation before skipping review. Never combine independent grants or let a reviewer select one. Exercise both the scope boundary and the actual number of prompts and delegated calls in `src/approval/semantic.test.ts`.
- A missing model, partial positive reply, timeout or mismatched identity cannot create a new automatic approval. Use an in-memory provider to exercise this path without credentials.
- Only the host executes native tools. Test that an approved call delegates exactly once, that a cancelled call never delegates, and that the original native result is preserved.

## Replaying compound Bash approvals

Run `bun run replay` to print a JSON array of synthetic tasks from [issue #21](https://github.com/mentalfl0w/smart-approve/issues/21). The same assertions run under `bun test src`. The Bash gate receives command strings in a temporary workspace. A stub reviewer always recommends approval, the simulated operator declines every prompt after setup, and the host only records delegations. No sample command runs.

Compare rows by task. Keep setup separate from repeats and boundary controls. A second menu is part of the same decision. Count a match only when the gate uses a confirmed rule. Share aggregate counts or sanitized fixtures only.

- **A** starts two fresh sessions with the same 50-line pipeline. Compare `A.fixed-10` with `A.range-10`. Only the explicit range should skip the prompt and reviewer. Both sessions must ask at 51 and when the count stage is removed.
- **B** compares two independent calls with a single SSH call containing a remote list and with two SSH calls joined locally. The production gate never combines separate grants. Run `bun test src/approval/workflow-pair.test.ts` for the offline pairing experiment. It checks revocation and replacement without delegating calls or recording matches.
- **C** keeps the GitLab pipeline fixed. Changing page size, redirecting output or adding a write triggers review of the whole call.
- **D** verifies a literal host matches before replacing it with a variable. The reviewer cannot supply the missing host identity.
