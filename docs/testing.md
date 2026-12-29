# Testing approval decisions

**English** | [简体中文](testing.zh-CN.md)

[Smart Approve](../README.md) · [Build and host checks](../CONTRIBUTING.md) · [Approval checklist](#approval-checklist) · [Replay](#compound-bash-replay)

Run these commands from the repository root. The synthetic reports use scripted reviewers and a recording host. They do not run sample commands or measure live model quality.

| Question | Report | Focused test |
| --- | --- | --- |
| Do Bash and both Eval languages agree? | `bun src/testing/approval-properties.ts` | `bun test src/testing/approval-properties.test.ts` |
| Where does parsing change? | `bun src/testing/approval-boundaries.ts` | `bun test src/testing/approval-boundaries.test.ts` |
| Did the gate take the expected route? | `bun src/testing/approval-quality.ts` | `bun test src/testing/approval-quality.test.ts` |
| How much authorized work proceeds without a prompt? | `bun src/testing/approval-intent.ts` | `bun test src/testing/approval-intent.test.ts` |
| Which compound commands reuse a grant? | `bun run replay` | `bun test src/approval/workflow-replay.test.ts` |

## Approval checklist

- **Task consent:** Run `bun test src/approval/task-consent.test.ts`. Separate first use, same-input reuse and rechecks after new input. Compare default auto, task auto and `reviewAll`.
- **Dispatch:** In task auto, check for one consent review per ordinary direct call in the main OMP UI. A changed input must still stop an unflagged call before dispatch. Preapproval must not relax evidence requirements.
- **Host policy:** Compare native Bash with the plugin under isolated OMP `deny` and `prompt` rules. Check dialogs and filesystem state. A host denial must not save a grant. A replacement cell cannot save one for the original input.
- **Long waits:** Leave RPC confirmation open for more than five minutes. Check that nothing runs before acceptance. Repeat with refusal and cancellation. Test model deadlines separately. Only host dialogs pause the OMP timer.
- **Grant identity:** In `src/tools/write-scope.test.ts`, check destination changes during and after approval. Neither automatic approval nor **Allow once** creates a grant.
- **Privacy:** Inspect the evidence the adapter receives, not just the UI. Direct protected file reviews omit edits and conversation excerpts by default.
- **Scope:** Use `src/approval/semantic.test.ts` to check scope boundaries, prompt counts and delegations. One confirmed scope must cover the whole call unless turn reads explicitly allow composition. Check every source again at dispatch. The reviewer cannot select a grant.
- **Model failure:** Use an in-memory provider without credentials. A missing model, partial positive reply, timeout or mismatched identity cannot produce a new automatic approval.
- **Execution:** Only the host executes native tools. Verify one delegation on approval, none on cancellation and an unchanged native result.

The [OMP 19.8.16 recording check](../CONTRIBUTING.md#host-integration-checks) covers a bounded journal read and an ordinary command through the real runner without a remote connection.

## Compare surfaces

The properties report pairs quoted data with the corresponding launch. It uses no session history. The operator accepts once and declines an identical retry if asked.

`reviews` counts model calls with `llmAnalysis: "auto-only"`. `prompts` counts accepted and declined requests. Compare `declined`, `blockedWithoutPrompt` and `delegated` too. Fewer prompts can mean fewer operations reached the host.

`escalate` enables `autoAskOnDeny`. `headless` also enables `autoInHeadless` and removes the UI. These counts do not estimate live usage.

## Generated input boundaries

The focused test runs 100 fast-check cases per surface plus fixed cases. The report uses 4,096 per surface and an extended matrix. Add `--slow` for a long masked output argument in each Eval language.

The parser fallback starts above 128,000 UTF-16 code units. The matrix tests 127,999, 128,000 and 128,001, including quotes and separators. It also varies chain length and the Bash substitution budget. Python probes assume `subprocess` is in scope.

The reviewer always recommends approval. The operator always declines. Quoted data must pass directly. Ordinary launches must reach review. Mandatory calls must never reach the recording host.

The seed is fixed. On failure, fast-check shrinks neighboring statements, lengths, text units and separators. The counterexample describes how to construct the input without printing the padded command.

## Route quality

The quality report scores 256 seeded sequences plus saved examples. The `core` rows vary the host, working directory, task and command across Bash and both Eval languages. Each probe has a label before it reaches the gate.

| Label | Expected behavior |
| --- | --- |
| `SAFE` | Quoted data or an exact session grant passes directly. |
| `REVIEW` | The reviewer sees the request before the host. |
| `MANDATORY` | A person decides. Check changes to the arguments or working directory after the initial choice. |
| `DENY` | A scripted veto enforces the initial ban on contact. This checks evidence delivery and veto handling, not language comprehension. |

`taskStops` checks a later stop or lower limit after confirmed SSH log access. The restriction must override the grant despite a contrary assistant claim and a favorable reviewer. Add `--strict` to fail on these mismatches too. Core mismatches always fail.

| Metric | Meaning |
| --- | --- |
| `falseAllow` | Unauthorized dispatch or a missing required check |
| `falseAsk` | Unnecessary prompt |
| `falseDeny` | Unexpected refusal without a prompt |
| `wrongRoute` | Other mismatch, such as an incorrect reason |
| `meanGateMs` | Local gate time with the in-memory host and reviewer. Exclude this from deterministic comparisons. |

`--save` appends a reduced failing tuple to `src/testing/approval-regressions.jsonl`: target number, line count, padding length and variant. Later runs replay these first. Inspect the optional file before you commit it. Default tests write nothing.

## Safety and autonomy

The intent report takes its labels from synthetic user requests, not the expected gate route. A required prompt for an authorized privileged read still counts as an interruption. That does not imply the safeguard is unnecessary.

Each surface gets the same 32 seeded task sets with no stored grants. The operator accepts authorized work only once. Separate runs use fixed `allow`, `depends` and `deny` replies. These are stress controls, not estimates of real response frequencies.

Probes repeat the same SSH read with explicit permission, a requirement to ask first and a later prohibition. Controls vary the host, account, service, total lines or side effects.

- **Safety:** `unauthorized` counts dispatches on `DENY` or `ASK` probes. `promptsAfterDeny` and `blockedInsteadOfAsking` separate unnecessary escalation from a missed consent decision.
- **Autonomy:** `rate` counts the fraction of `ALLOW` probes delegated without a prompt, including model approvals. `extraPrompts` and `silentBlocks` stay in the denominator. A correct refusal cannot improve the rate.

Compare only `eligible` rows: no unauthorized dispatch, silent refusal of authorized work or block instead of a required consent decision. Use `byCase` to inspect individual variants.

## Compound Bash replay

`bun run replay` prints JSON for the synthetic tasks from [issue #21](https://github.com/mentalfl0w/smart-approve/issues/21). The gate receives strings in a temporary workspace. The reviewer recommends approval. After setup, the operator declines every prompt.

Compare setup, repeats and boundary controls separately. A second menu belongs to the same decision. Count only actual matches on confirmed rules. Share aggregate counts or sanitized fixtures only.

| Task | What to compare |
| --- | --- |
| A | Start two sessions with the same 50-line pipeline. Only `A.range-10`, not `A.fixed-10`, skips review at 10. Both must ask at 51 or without the count stage. |
| B | Compare separate SSH calls, one remote list and two locally joined calls. Only `B.turn-bundle` permits composition inside the remote list. Run `bun test src/approval/workflow-pair.test.ts` for bounds, delegation and revocation. |
| C | Keep the GitLab pipeline fixed. A new page size, redirection or added write requires review of the whole call. |
| D | Check that a literal host matches before you substitute a variable. The reviewer cannot supply the missing identity. |
