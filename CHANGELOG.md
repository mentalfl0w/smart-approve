# Changelog

**English** | [简体中文](CHANGELOG.zh-CN.md)

## 5.1.0

- **Reviewer:** OMP prefers registered GPT-6.1 Terra with low reasoning on the Codex route. Explicit model settings take precedence. Check `/smart-approve status`; model availability and pricing can differ.
- **Automatic Bash consent:** Review pipeline stages, independent prohibitions, pending confirmations, action depth and effects in one request. Custom reviewers must return the [new fields](docs/review.md#custom-reviewers) for these calls. Incomplete positive replies cannot grant consent.
- **Context:** Prioritize recent messages and frequently referenced objects without increasing the history budget. Ambiguous workspace references with relevant constraints can require confirmation.
- **Notifications:** Ordinary automatic Bash and Eval approvals are quiet. Eligible Bash denials give recovery guidance to the agent. A declined prompt tells the agent not to ask again unless the user reopens the request.

## 5.0.0

**Upgrade:** Keep existing settings and grant files. Check `/smart-approve status` for the host mode, final check and manual relay. `/smart-approve history` now separates plugin decisions, host answers and execution outcomes.

### Host integration

- **Changed on OMP 19.8.16:** If visible input changes after review, the final check stops the call. Submit a new call. An unflagged call also stops if user input arrives, the branch diverges or the queue becomes pending.
- Hosts without the final event keep the initial check. Integration checks cover OMP 19.8.16 and the fallback on OMP 19.8.15 and Pi 1.12.0.
- **Changed for protected files:** New path grants require a matching successful result. Parallel writes can need separate decisions.
- Masked final arguments prevent grant reuse. One-time manual review and native policy still apply.
- Optional [manual approval relay](docs/coverage.md#omp-manual-approval-relay) answers one matching OMP mode prompt after fresh manual confirmation. `relayManualApproval` defaults to `false`.
- Direct and service calls now share Bash and Eval checks but keep distinct consent policies.

### Task-scoped approvals

- [Task scopes](docs/tasks.md) remain off by default. With consent review enabled, task auto mode in the main OMP UI also checks routine direct Bash and Eval calls. Expect more requests, conversation excerpts, latency and possible prompts.
- Main OMP sessions can approve bounded SSH log reads and count pipelines until the next input in both modes. Existing grants keep their meaning.
- Explicit turn grants can cover the listed SSH reads separately or in permitted combinations after successful execution. The plugin checks the sources and actor again at dispatch.
- Use the prompt or `/smart-approve preapprove` to preapprove a range for the session. The preview executes nothing. After new input, each match needs a fresh, complete review. A successful recheck does not renew the range.
- With decision memory, task auto mode retains the last explicit prohibition per tool for identical ordinary Bash and Eval retries. The same input and complete evidence must remain current. Even identical new input requires fresh review. A repeated stop grants no permission.

### Review evidence

- Preapproval rechecks reuse the session excerpt index in one model request. Missing evidence still prevents automatic reuse.
- Complete affirmative OMP approval records can help match short replies to proposals. Review prompts omit approval metadata and reasons.
- Chat reviews share evidence instructions once per request. Native classification questions retain separate instructions.
- Regular and compact chat reviews reject duplicate verdict fields, including escaped duplicates.

## 4.4.0

- Pair short replies with completed proposals across OMP prediction and title metadata. User messages and proposals now share the configured character budget without separate per-message or reply-count limits.
- Recheck remembered scopes after new input or session restore. A fresh decision covers only the requested operation; it does not renew a broader rule.

- Keep a session-only index of selected older excerpts when conversation history exceeds its budget. The existing review request categorizes them; there is no background review or extra model request. Original wording comes from the host, and the index is not a complete record of consent.
- In auto mode, direct Bash and Eval consent reviews can approve a clear later request despite an older image or unresolved reference. Older omissions are advisory only when the reviewer gives an affirmative `in_scope` verdict. Known retained limits that do not fit require a person. Incomplete evidence cannot turn uncertainty into approval.
- Current unreadable input or broken ancestry, a missing input queue or session, withheld context, and an unavailable model cannot automatically allow a call. Legacy scope validation and protected-content sharing remain unchanged.

## 4.3.0

- Enable explicit confirmation and prohibition by default for reviewed direct Bash and Eval calls. Static routing and mandatory checks are unchanged.
- Preserve same-turn consent for eligible Bash reads without reusing approvals for Eval cells under the new policy. Set `consentReview: false` to restore the legacy policy.

## 4.2.0

- Add the opt-in `experimentalBashConsent` setting for direct OMP Bash calls that reach review. It distinguishes one-time confirmation from prohibition. The default approval policy does not change.
- Require a structured reply on the official Codex Chat route in the trial. A malformed reply cannot authorize execution.
- Reuse eligible local reads and bounded SSH read grants only after explicit same-turn approval and a successful result. New input and revoked grants prevent reuse. Static pass-through and host rewrites after `tool_call` are outside this trial.

## 4.1.0

- Use `/smart-approve history` to see the last 20 reviews in the current session. Notifications and history distinguish model explanations from local policy decisions. Chat reviewers now receive a request for reasons even when they approve. Choice-only reviewers need no changes.
- Auto mode can accept `low` + `unclear` for a small set of local reads that pass static checks. High-risk operations with `in_scope` or `unclear` now require confirmation. Without a UI, they remain blocked.
- Critical operations and direct changes to built-in sensitive files require fresh approval. Old grants no longer cover them. Truncated protected edits also require confirmation. Detected destructive and remote mutations cannot reuse ordinary grants.
- **Review privacy:** Reviewers now receive working directories, available workspace roots, behavior labels and relevant write targets. Recent replies retain their related proposals before older messages. Set `contextMaxChars` to zero to omit conversation excerpts, or `llmAnalysis` to `false` to disable model review.
- Distinguish timeouts, unavailable models, invalid responses and request failures. A missing explanation does not invalidate an otherwise complete verdict.

## 4.0.0

- **Breaking change for custom reviewers.** Replace `recommend` with `authorization` (`in_scope`, `out_of_scope`, `unclear`). All backends require both authorization and a risk below the configured threshold for automatic approval. A partial answer can veto but cannot approve.
- Keep one review deadline across Pi classification, OMP judgment and chat. A failed model lookup stops review. Existing configuration, model selectors and grant formats are unchanged.
- Preserve user corrections and pair short replies with completed assistant proposals on the active branch. Review prompts omit internal detection labels. Set `contextMaxChars` to zero to omit conversation history.
- Defer Eval binding and task cancellation scans until an object-form tool write needs them.

### Also included since 3.1.0

- Show terminal controls and Unicode direction changes as visible escapes in approvals. Mark continuation lines in commands, code and paths without changing execution or grant matching.
- Keep native Bash and Eval on OMP and Pi. OMP retains its deny and prompt policies. Save new Bash and Eval grants only on matching successful results and track named services from native results.
- Review the input visible in `tool_call`. OMP can apply other extensions’ replacements after this check. Smart Approve no longer adds a capability marker to the Eval tool description.
- Approve bounded SSH reads for the current turn. A disclosed raw Docker log grant can cover counts and filtered previews. Combine separately approved sources within their individual limits.
- Approve a range for an SSH log-count pipeline without granting access to raw logs. Existing fixed approvals keep their original scope.
- Narrow or stop log reads with a session instruction. The optional `taskScopedApprovals` setting allows a single eligible read to continue across supported follow-ups. It defaults to off.
- Apply session limits to the total source lines requested before filtering, including supported spacing, double quotes and the compact `--tail=N` spelling. Unknown bounds on recognized reads remain blocked.
- Recheck pending approvals before handing control to the host and explain why a call needs another review. Linked children still need their own permissions.

See the [usage guide](README.md) for supported commands and host requirements.
