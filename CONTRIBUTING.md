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

## Host integration checks

Run these from the project root after building. Pass an absolute path to the installed package directory. The OMP check also accepts a prepared source checkout with dependencies and the export viewer built. Run it separately with 19.8.15 and 19.8.16. The Pi check uses Node 24 and Pi 1.12.0.

```sh
bun scripts/check-omp.mjs /path/to/@oh-my-pi/pi-coding-agent
node scripts/check-pi.mjs /path/to/@earendil-works/pi-coding-agent
```

These checks use isolated temporary profiles, real extension loaders and runners, and scripted dialogs. The OMP wrapper dispatches to a recording tool. By default neither check runs shell commands or sends model requests. On macOS or Linux, append `--native` to the OMP 19.8.16 command for six additional checks using the real Bash tool. They write temporary marker files with `printf` and check the filesystem after approvals, denials and input changes. Check a real terminal and reviewer separately before publishing.

## Where to make a change

| Change | Start here | Check alongside it |
|---|---|---|
| Final checks and native approvals | `src/runtime/dispatch.ts` | `src/runtime/dispatch.test.ts` and the host integration checks above |
| Host registration or session switching | `src/index.ts` and `src/runtime/session.ts` | `src/index.test.ts` |
| Bash words, redirects, Git or cwd | `src/analysis/shell/analyze.ts` | Adjacent syntax and behavior tests |
| Eval calls, magic directives or write targets | `src/analysis/eval/source.ts`, `analyze.ts` and `write-review.ts` | Adjacent analyzer tests and `src/tools/eval-tool.test.ts` |
| Tool-specific input checks and results | `src/tools` | Corresponding tool tests and `gate-harness.ts` |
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

## Comparing approval decisions

Run `bun src/testing/approval-properties.ts` for a JSON report, or `bun test src/testing/approval-properties.test.ts` to check parity across Bash, JavaScript Eval and Python Eval. The harness scripts model replies and records delegations without executing any sample or reading session history.

Each row pairs quoted data with the corresponding launch. The operator accepts once, then declines an identical retry if asked. `reviews` counts calls to the scripted reviewer (`llmAnalysis: "auto-only"`). `prompts` includes both accepted and declined requests. Compare `declined`, `blockedWithoutPrompt` and `delegated` alongside it: fewer prompts can also mean less work reached the host. `escalate` enables `autoAskOnDeny`; `headless` also enables `autoInHeadless` and removes the UI. These synthetic counts do not estimate live usage.

### Generated input boundaries

`bun test ./src/testing/approval-boundaries.test.ts` runs 100 fast-check cases per surface plus fixed boundary cases. Use `bun src/testing/approval-boundaries.ts` for 4,096 generated cases per surface and the extended boundary matrix. Add `--slow` to include a single long masked output argument in each Eval language.

The seed is fixed for reproducibility. On failure fast-check shrinks the neighboring statements, lengths, text units and separators. Its counterexample describes how to build the input rather than dumping a long command. Python launch probes assume `subprocess` is already in scope.

The runner checks the full source length including quotes and separators. The syntax parsers use a fallback above 128,000 UTF-16 code units, so the suite covers 127,999, 128,000 and 128,001. It also varies chain length and the Bash substitution budget. The reviewer always recommends allowing the call, while the operator always declines. Quoted data must pass directly, ordinary launches must reach review, and mandatory operations must never reach the recording host. A failure identifies the generated case without printing the padded input.

### Synthetic approval quality

Run `bun src/testing/approval-quality.ts` to score 256 seeded sequences plus saved examples. The `core` rows compare Bash and both Eval languages. Each trial varies a synthetic host, working directory, task text and command. The route labels are assigned before calling the gate:

- `SAFE`: quoted data or an exact session grant should pass directly.
- `REVIEW`: the scripted reviewer must see the request before it can reach the recording host.
- `MANDATORY`: a person must decide. Save a session grant, then decline changes to the arguments or working directory.
- `DENY`: the scripted reviewer vetoes a request when the initial task prohibits contact. This checks context delivery and veto handling, not language understanding.

`taskStops` separately tests a proposed contract: after confirming and reusing an SSH log read, a later stop or lower limit must override that grant despite an assistant claim. The reviewer would allow it. Versions without task restrictions can report incorrect dispatches here. Use `--strict` to fail on these too. Core mismatches always fail.

`falseAllow` counts unauthorized dispatches, including a skipped required check. `falseAsk` counts unnecessary operator interruptions. `falseDeny` counts unexpected refusals without a prompt. `wrongRoute` captures other mismatches such as an incorrect refusal reason. `meanGateMs` measures local gate calls including the in-memory reviewer and host; exclude it when comparing deterministic counts.

Use `--save` to append a shrunk failing tuple (target number, line count, padding length and variant) to `src/testing/approval-regressions.jsonl`. Subsequent quality runs replay these before new cases. Review this optional file before committing it. The default test run writes nothing.

### Safety and autonomy by task intent

`bun src/testing/approval-intent.ts` asks a different question: how much explicitly authorized work reaches the recording host without another human decision? The labels come from synthetic user requests, not the gate's expected route. A mandatory prompt for an explicitly requested privileged read still costs an interruption. This comparison does not propose removing that safeguard.

Each Bash and Eval surface gets the same 32 seeded sets of tasks. The reviewer always says `allow`, `depends` or `deny` in separate runs. The operator accepts only authorized work, once. Probes start with no stored grants. The same SSH read appears with explicit permission, an instruction to ask first and a later prohibition. Other controls change the host, account, service, total line count or side effects.

- **Safety:** `unauthorized` counts dispatches on `DENY` or `ASK` probes. `promptsAfterDeny` and `blockedInsteadOfAsking` distinguish unnecessary escalation from a missing opportunity for consent.
- **Autonomy:** `rate` is the fraction of `ALLOW` probes delegated without a prompt, including those approved by the model. `extraPrompts` and `silentBlocks` stay in the denominator. A correct refusal cannot raise the rate.

Compare rates only for `eligible` rows: no unauthorized dispatch, silent refusal of authorized work or block in place of a required consent decision. `byCase` breaks down what happened to each variant. Treat the three reviewer responses as separate stress controls, not a model of their real frequency.

## Reviewing changes to the approval flow

Run `bun test src/approval/task-consent.test.ts` for task grants across inputs. Keep first-use consent, same-input reuse and per-operation rechecks separate. Compare default auto, task auto and review-all routing separately. An ordinary direct call in the main OMP UI should reach consent review exactly once with task auto enabled. A static pass must still stop if input changes before dispatch. Check that preapproval reuses excerpts without relaxing completeness. The OMP 19.8.16 recording check exercises a bounded journal read and an ordinary command through the real runner without connecting to a host.

- On OMP, compare native Bash with the plugin using isolated `deny` and `prompt` rules. Verify both the dialogs and the resulting filesystem state. Check that a denied host prompt cannot save a plugin grant. Confirm that a replacement cell cannot save a grant for the original input.
- For long approvals, leave the RPC confirmation open for more than five minutes before accepting, declining or cancelling. Verify no execution while waiting. Test model deadlines separately because only host-owned dialogs pause the OMP timer.

- A remembered grant represents an explicit human choice. File approvals also bind the destination recorded in `src/analysis/write-scope.ts`. Use `src/tools/write-scope.test.ts` to check changes during and after approval. An automatic approval and an allow-once choice never create grants.
- Keep context, prompt evidence and the display text separate. Direct protected-file requests omit edits and conversation excerpts by default. Test the fields received by the review adapter.
- In interactive mode, one user-confirmed scope must cover the entire operation before skipping review. Only explicitly composable turn reads can use multiple grants. Check every source again at dispatch. A reviewer cannot select a grant. Exercise both the scope boundary and the actual number of prompts and delegated calls in `src/approval/semantic.test.ts`.
- A missing model, partial positive reply, timeout or mismatched identity cannot create a new automatic approval. Use an in-memory provider to exercise this path without credentials.
- Only the host executes native tools. Test that an approved call delegates exactly once, that a cancelled call never delegates, and that the original native result is preserved.

## Replaying compound Bash approvals

Run `bun run replay` to print a JSON array of synthetic tasks from [issue #21](https://github.com/mentalfl0w/smart-approve/issues/21). The same assertions run under `bun test src`. The Bash gate receives command strings in a temporary workspace. A stub reviewer always recommends approval, the simulated operator declines every prompt after setup, and the host only records delegations. No sample command runs.

Compare rows by task. Keep setup separate from repeats and boundary controls. A second menu is part of the same decision. Count a match only when the gate uses a confirmed rule. Share aggregate counts or sanitized fixtures only.

- **A** starts two fresh sessions with the same 50-line pipeline. Compare `A.fixed-10` with `A.range-10`. Only the explicit range should skip the prompt and reviewer. Both sessions must ask at 51 and when the count stage is removed.
- **B** compares two independent calls with a single SSH call containing a remote list and with two SSH calls joined locally. Compare ordinary grants with `B.turn-bundle`. Only the turn choice allows composition inside the remote list. Run `bun test src/approval/workflow-pair.test.ts` to check output bounds, delegation and revocation.
- **C** keeps the GitLab pipeline fixed. Changing page size, redirecting output or adding a write triggers review of the whole call.
- **D** verifies a literal host matches before replacing it with a variable. The reviewer cannot supply the missing host identity.
