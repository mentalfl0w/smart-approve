# Changelog

## 5.0.0

- Honor successful, explicit turn grants when a later SSH request uses the listed reads separately or in another permitted combination. Validate the original sources and actor again at dispatch. Session preapprovals still require a new review per match after new input.
- Share the common evidence instructions once per chat review. Native classification questions still carry their own instructions.

- In task Auto, retain the last explicit prohibition per tool for identical ordinary Bash and Eval retries while the same user input and complete evidence remain current. This requires decision memory. Each new input, including an identical message, requires fresh review. A repeated stop grants no permission.
- Reject duplicate verdict fields in regular chat replies as well as compact reviews. Escaped JSON keys cannot replace a restriction with an approval.

- With task approvals and consent review enabled, auto mode in the main OMP UI now checks user intent even on unflagged direct Bash and Eval calls. Expect more commands and excerpts sent to the reviewer, additional latency and possible prompts. Task approvals remain off by default.
- Reuse the session excerpt index for long preapproval rechecks in one model request. Missing evidence still prevents automatic reuse.
- Stop an unflagged call waiting for OMP's final check when user input arrives, the branch diverges or the queue is pending.
- With task approvals enabled, main OMP sessions can confirm bounded SSH log reads and count pipelines once until the next input, in auto and interactive modes. Old grants keep their original meaning.
- Add optional session preapproval via the prompt or `/smart-approve preapprove`. After new input, each covered request needs a fresh, complete review using the configured model. A successful recheck never refreshes the range. Previewing a command runs nothing.
- Reject reuse of saved permissions when OMP masks the final arguments. Preserve one-time manual review and host policy.
- **Behavior change on OMP 19.8.16.** A covered call whose visible input changed after review stops before execution. A new call is required. Hosts without the final event retain the initial check.
- **Behavior change for protected files.** New path permissions become reusable only after a matching successful result. Parallel writes may need separate decisions.
- Add `relayManualApproval` (off by default) to answer one matching OMP mode prompt after manual confirmation of a direct Bash command or Eval cell. Other policies, masked inputs, cached grants and automatic decisions keep their native handling.
- Show the live OMP mode and integration settings in status. Record plugin decisions, matched host answers and execution outcomes separately in history.
- Recognize complete affirmative OMP approval records when matching short replies to proposals. Omit approval metadata and reasons from review prompts.
- Share Bash and Eval gates across direct and service calls while keeping their distinct consent policies. Test the final hook against OMP 19.8.16 and the fallback against OMP 19.8.15 and Pi 1.12.0.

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
