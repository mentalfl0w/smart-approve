# Decision memory and grants

**English** | [简体中文](grants.zh-CN.md)

[Smart Approve](../README.md)

A grant records an explicit human choice. A matching call can skip a prompt only while the grant still applies. **Allow once** never creates a grant. Neither does an automatic verdict.

**Default policy:** [Consent review](review.md#consent-review) does not let ordinary saved rules bypass direct Bash or Eval review. Eligible Bash reads can have short-lived grants. Eval offers no new grants under this policy.

The exact and similar command options below describe the legacy policy when `consentReview` is `false`. Direct file tools, service input and [task grants](tasks.md) have separate rules.

- [Choices and lifetimes](#choices-and-lifetimes)
- [Similar scopes](#similar-scopes)
- [Independent SSH reads](#independent-ssh-reads)
- [SSH log-count pipelines](#ssh-log-count-pipelines)
- [Why am I being asked again?](#why-am-i-being-asked-again)
- [Manage and promote rules](#manage-and-promote-rules)
- [Suggestions from manual approvals](#suggestions-from-manual-approvals)
- [Exact grants and storage](#exact-grants-and-storage)

## Choices and lifetimes

The dialog shows only eligible choices. A new grant from a tool prompt needs a matching successful result. A concurrent call can ask again before that result arrives. Eval never offers permanent approval.

| Choice | Lifetime and storage |
|---|---|
| Allow once | Current call only; nothing is stored. |
| Allow for this session | Memory only; ends on session switch or shutdown. |
| Allow this scope for the session without further review | The confirmed operation and bounds stay in memory for the session. |
| Allow these reads separately or together until your next input | Independent SSH reads and limits stay in memory until new input or loss of branch continuity. |
| Allow this pipeline until your next message | One SSH log-count pipeline and its displayed limit stay in memory until new input or loss of branch continuity. |
| Always allow | An exact grant persists in `smart-approve-allow.json` in the active profile. |
| Deny | The operation is blocked. |

Within a session, prompts appear one at a time. Identical operations eligible for ordinary remembered approval wait for the first human decision before model review. Unrelated calls can use the model in parallel.

OMP can use `ui.approve` for one-time and session-only prompts. Permanent grants use a selector to show the stored scope. Selectors carry OMP's `approval` flag and Pi's `blockedKind` hint.

Without a selector, a basic `confirm` prompt offers only two choices. Cancellation closes supported dialogs. The plugin discards late answers on older hosts.

Legacy exact and similar grants skip review only while the host can link the approval to the same input. New input, a changed branch or a restart can require a fresh review.

The recheck includes later restrictions. A prohibition blocks the call. A confirmation condition or incomplete evidence requires a person. Without a UI, the call stops.

A favorable recheck or one-time approval covers only that operation. It does not renew the scope, remove a condition or restore a revoked rule. A temporary hold leaves the rule intact. A lower task limit still applies.

To remove a rule, [revoke it](#manage-and-promote-rules). A natural-language restriction depends on the available record and reviewer.

## Similar scopes

An exact Bash or Eval grant binds the tool, exact command or code, and working directory. Eval also binds the language. A command in another project therefore needs review. An eligible exact grant is checked after user-imposed log limits and before model analysis.

Critical operations, detected destructive or remote mutations, and sensitive writes do not reuse ordinary exact grants. An operation with a target that cannot be resolved statically is reviewed without remembered approval. Examples include unresolved directories, dynamically dispatched host tools, unresolved write targets, and `%run` or `%load` source that can change.

For an additional protected path, a grant binds the tool, working directory, approved path, and resolved destination. It can cover later changes to the same file even when the content differs. Choose **Allow once** to review the next edit separately.

**Allow this exact command for the session** covers an identical request. **Allow this scope for the session without further review** can cover bounded variations. A match skips model analysis and the prompt, even when analysis is off. Choose **Allow once** if your decision depends on the reason for the command or its output.

The first menu shows at most five choices. Open **More approval options…** for permanent exact approval, notes and fixed scopes.

Choose **Add a note and allow this scope…** to save the session grant and allow the pending call. Cancellation denies the call. The notification gives the revocation command.

A reviewer can suggest a note or search terms, but notes cannot restrict or expand access. Smart Approve never sends stored rules or rule IDs to the reviewer. A model response cannot select a grant. In interactive mode, you decide every uncovered request; auto mode follows its own policy.

### Variable arguments and search terms

An ordinary scope covers the entire operation. In these standalone examples, only the indicated argument can vary. For SSH, use one literal single-quoted remote command. The executable, connection, user, port, directory, and other arguments stay fixed.

| Example | Authorized variation |
|---|---|
| `ssh node-a 'docker logs --tail 20 web'` | 1–20 lines from `web`, using `-n` or `--tail` before or after the container. |
| `ssh node-a 'journalctl -n 50'` | 1–50 lines, with forms such as `-n 10` or `--lines=10`. |
| `curl -q --max-time 5 https://status.example.invalid/health` | 1–5 whole seconds, using `--max-time` or `-m` for this URL. |
| `ssh node-a 'journalctl -u web --grep ready -n 20'` | Only the chosen search terms; the service and line count remain fixed. |

**Choose search terms for this session…** starts with the current term only. Enter 1–16 space-separated terms, including that term. Each starts with an ASCII letter and contains at most 32 ASCII letters or digits. Suggested terms are never preselected. Matching compares the complete argument, including case; it does not filter log content. These lists require an editor, stay in session memory, and cannot be promoted. Ordinary review can still disclose a submitted search term to the reviewer.

Limits apply per call. For an unambiguous increase to a standalone operation, **Raise the limit and allow…** can appear. Check the target, old and new values, and storage level. If the note includes the old number, the shortcut requires an editor to update it. Confirmation replaces the grant with a new ID. **Allow once** keeps the old limit; other grants stay independent.

## Independent SSH reads

Choose **Allow these reads separately or together until your next input** for the first two calls. The third call can then run exactly as submitted without another model or human review. You can also grant the group first and reuse individual reads.

```sh
ssh node-a 'docker ps'
ssh node-a 'journalctl -n 50'
ssh node-a 'docker ps; journalctl -n 10'
```

Under default consent review, look for this choice in interactive mode after a low-risk, in-scope verdict. [Task scopes](tasks.md#current-turn-and-session-preapproval) extend eligible choices to auto mode in the main OMP UI.

The legacy policy can also offer the choice when auto mode asks a person. No model verdict creates a grant. In legacy interactive mode, find the ordinary scope choice under **More approval options…**.

Reuse requires the same UI session, project, directory, reviewer selector, SSH connection arguments and tool timeout. An omitted timeout differs from zero.

Supported reads are `docker ps`, `docker stats --no-stream NAME`, bounded `docker logs`, and bounded `journalctl`. Each target and per-call limit stays bound. Use a literal single-quoted payload. Separate reads with a semicolon and one space. Reads can appear in any order and repeat across calls, but at most once per operation and target in one call. Output is combined, and the last command's status can mask earlier failures.

The plugin rechecks every source grant before returning from its approval hook. Revocation during plugin review cancels that review. On OMP 19.8.16, the final check runs after the host prompt. On older hosts, revocation during that prompt is too late to recall a call. New input clears turn reads. The history and queue requirements in [SSH log-count pipelines](#ssh-log-count-pipelines) also apply. Use `/smart-approve rules` to find grants and `/smart-approve revoke r1` to revoke one. Turn grants cannot be promoted.

Ordinary exact and scope grants keep their own lifetimes and never combine. A session log limit takes precedence without deleting them; see [Task scopes](tasks.md). The check binds command arguments. It cannot detect a changed SSH alias, executable, or container behind the same name.

### Additional outputs for a raw container log read

The extra outputs below describe the legacy interactive policy. Do not assume an ordinary read grant covers a different output.

For a single raw read such as `ssh ops@node-a.invalid 'docker logs --tail 50 web'`, the turn choice can explicitly list additional outputs. Confirming that choice also allows a remote `wc -l` count or a bounded `head` or `tail` preview, optionally preceded by `grep -i WORD`. The word can vary within the syntax below. Each preview must fit the requested source window. Standard error can contain raw logs.

After separate approvals for 50 `web` lines and 20 `api` lines, the following call needs no further review:

```sh
ssh ops@node-a.invalid 'docker logs -n 10 web | wc -l; docker logs --tail 20 api | grep -i error | head -5'
```

Only a turn grant that explicitly lists these outputs permits their combination. Read each approved container at most once per call. A count-only approval does not permit raw output. Existing grants keep their original scope.

For `--tail N` and `-n N`, extra spaces or tabs between arguments and double quotes around individual literal arguments are accepted. The gate forwards the original command unchanged. `docker logs --tail=N NAME` is also eligible alone or with ` | wc -l`, using that exact spacing and an unquoted name. The compact form does not extend to grouped reads or previews.

This additional-output choice requires an explicit SSH login, no extra connection flags, and an omitted timeout. It excludes task mode, strict log review, review-all, and linked children. Session limits still apply.

### Bounded pipelines as reads

A bounded log pipeline can count as one read under the same turn choice. After approving the first two calls, the third can reuse both grants:

```sh
ssh ops@node-a.invalid 'docker logs --tail 50 web | grep -i error | head -n 20'
ssh ops@node-a.invalid 'docker stats --no-stream web'
ssh ops@node-a.invalid 'docker stats --no-stream web; docker logs --tail 30 web | grep -i error | head -n 10'
```

The producer must be a supported bounded Docker log or journal read. The final stage must be `head` or `tail`, with a positive count in an approved spelling such as `-20` or `-n 20`. An optional `grep -i WORD` before it fixes one ASCII alphanumeric word. It starts with a letter and has at most 32 characters. Use exactly one space on each side of the pipe. The rule keeps a filter fingerprint and omits the search term from its description.

Both counts can vary from 1 to their respective limits within a single grant. Existing source aliases still apply. A smaller source window can show different lines. Standard error can contain raw logs.

Keep each pipeline intact. A directly approved filtered pipeline fixes its filter. Changing the filter, moving it across the SSH boundary, or redirecting output requires another decision. A group cannot read the same source twice, even through different filters. Existing fixed approvals and the separate `wc -l` range do not authorize a new combination.

## SSH log-count pipelines

The legacy interactive menu offers a separate range for this pipeline. For the opt-in choices in both modes, see [task preapproval](tasks.md#current-turn-and-session-preapproval).

```sh
ssh ops@node-a.invalid 'docker logs --tail 50 web | wc -l'
```

**Allow this exact command for the session** covers only that spelling. A fixed grant saved in 3.1 also stays fixed. **Allow this pipeline until your next message, --tail 1–50** permits `--tail 10` without a prompt or reviewer. Only the number can change. Use a positive integer of at most six digits without leading zeros.

A request for 51 lines, a switch to `-n`, a different SSH connection or container, or removal of `wc -l` falls outside the range. **Allow once** does not change the limit. A one-line request can reuse a range but cannot create a new 1–1 range. A larger range needs another explicit choice. The prompt shows the highest applicable limit; each grant can be revoked separately.

The requested timeout must match exactly. An omitted timeout differs from zero. Container names `node` and `python` are eligible in the complete pipeline, but a launcher makes it ineligible. Named services and calls with `pty: true`, `async: true`, or a nonempty `notify` pattern cannot create or reuse a range. Existing exact and fixed grants keep their previous behavior. A valid reviewer activity can still record the SSH username, host, and operation names in local history.

A host input event or delivered user message cancels pending decisions, including queued reviews and late model answers. It also clears pipeline ranges, even for a clarification. Exact and fixed grants still apply within any session log limit. Already dispatched operations can continue.

A range requires an observed input, a linked user message on the active branch, and a host-reported empty queue. Withdrawing input does not restore a cleared range. The next delivered input can start a fresh range without waiting for withdrawn messages. Hosts without input events or a verifiable session index retain the existing choices. Tree navigation and compaction clear the range. Direct SDK calls can skip input events.

If the queue changes from empty to pending during review, Smart Approve discards the old answer. A pending queue suspends recognized log reads, even on a grant hit. Matched rules are checked again before control returns to the host. Input invisible to both the queue and session history cannot be detected.

The range cannot be promoted. Use `/smart-approve rules` to find its ID and `/smart-approve revoke r1` to revoke it. The pipe sends standard output to `wc -l`; standard error can still contain log text. Executable names and SSH aliases can resolve differently over time.

## Why am I being asked again?

The dialog explains when a scope is unavailable or does not cover the call. A host supplied by a variable, for example, cannot reuse a literal SSH target's scope. When the limit is unambiguous, the dialog can show the requested and approved values. It reports reviewer availability separately. A confirmed scope can still match locally when model analysis is off.

For eligible read lists, the prompt identifies the first read outside current turn grants. Only explicitly authorized [independent SSH reads](#independent-ssh-reads) can combine grants. Keep dependent pipelines together. Other eligible workflows require an exact match of operators, order, and arguments. A read grant never covers an added write. Smart Approve reviews the whole flagged call; it does not run only approved steps.

Under the legacy policy, auto mode checks exact grants and turn reads. Ordinary similar scopes and fixed pipeline ranges require interactive mode. [Task preapproval](tasks.md) has separate rules.

Scope checks need decision memory, a public session ID, a resolvable workspace and a selection UI. Only direct Bash calls qualify. Mandatory reviews, Eval, named services, service input and protected file operations cannot use these scopes.

Loops, redirects, heredocs, substitutions, mixed local and remote calls, unresolved directories, and unsupported SSH options fall back to ordinary review. The prompt also explains when decision memory is off, the host supplies no session ID, or the selection menu is unavailable.

## Manage and promote rules

Run `/smart-approve rules` to see IDs, scopes, notes, model selectors, and usage since load. Related reads appear together but retain separate grants. Run `/smart-approve revoke r1` to remove one. Switching, branching, clearing, or ending the session discards its session grants.

| Level | Coverage |
|---|---|
| Session (`r…`) | This session and effective command directory. |
| Project (`p…`) | The same canonical workspace root and relative working directory. |
| Global (`g…`) | The same relative working directory in any project in the active profile. |

For an eligible rule, run `/smart-approve promote r1`, choose a wider scope, and confirm it. For an opaque fingerprint, re-enter the command for verification and display. The example is neither executed nor saved as command text. Keep secrets out of notes.

Promotion preserves the configured selector, such as `@tiny`, and relative directory. A grant issued in `test` does not cover `production` or `test/child`. Edits and promotions replace the old ID. Before use, the plugin rechecks persistent grants under the writer lock without rewriting the file on a hit.

After an upgrade from model-mediated rules, those rules remain inactive but can be inspected or revoked. Confirm a new scope at the next request to enable local reuse. Only newly confirmed command forms carry `version: 2`. Exact grants are unaffected.

## Suggestions from manual approvals

During existing reviews, the chat reviewer can label recurring activities such as `read-container-logs`. Only explicit human approvals of eligible interactive Bash calls at the workspace root count, and only with a valid label. Search-term lists, automatic decisions, remembered matches, denials, and cancellations do not count. Subdirectory rules can still be promoted manually.

Equivalent read labels such as `inspect-pipeline-job-logs` and `read-pipeline-job-logs` share counts within the same scope and reviewer. Only local read/inspect normalization and existing legacy aliases group labels. The reviewer receives no activity history and cannot merge counters or grant permissions.

| Suggestion | Minimum history |
| --- | --- |
| Project | 3 approvals in at least 2 sessions in one project |
| Global | 5 approvals across at least 3 projects for the same activity, scope and model |

Even with a global suggestion, you can choose only the current project.

Use `/smart-approve suggestions` or inspect the suggestion in the next matching approval menu. **Not now** snoozes it for 30 days. **Never suggest this again** suppresses it indefinitely. Saving a rule always needs confirmation and does not approve the pending command.

During approval, the current command supplies the form. A complete draft goes straight to confirmation after scope selection. For different wording, edit a session rule and promote it. From the suggestions list, enter a matching example command and a note in the editor. Check the full operation before confirming. The example is never executed. Without an editor, confirm during a matching review. History retains no command or draft.

The active profile stores confirmed notes, command fingerprints, variable constraints, displayed Docker container or journal service names, and accepted-suggestion hashes in `smart-approve-rules.json`. A stale dialog cannot reuse an accepted suggestion after revocation, even if the history update failed.

`smart-approve-history.json` stores activity labels, executable and SSH scopes including usernames and hosts, selectors, suppression settings, and counts keyed by hashes of workspace paths and session IDs. History stays local. Its display field never stores complete commands, URLs, or search keywords. If a service name is sensitive, use exact approval or allow once.

Turn off `rememberDecisions` to stop learning and reusing rules. To clear activity counts and suppression settings, close the hosts and delete the history file. Confirmed rules and accepted-suggestion hashes remain intact.

## Exact grants and storage

Permanent exact grants live in `smart-approve-allow.json` in the [active profile](configuration.md#profile-files). Version 2 Bash entries hash exact command text. For example, a saved entry looks like this:

```json
{
  "permanent": [
    {
      "tool": "bash",
      "version": 2,
      "key": "16f880284c51ff513ff5465f0082c75d9c7ebb186e65e98b4fa362534044846a",
      "cwd": "/home/user/myproject",
      "timestamp": "2026-07-23T05:00:00.000Z"
    }
  ]
}
```

Older normalized Bash grants remain on disk but need fresh approval because they lost whitespace. Ordinary file grants remain valid.

For a symlink or symlinked parent, a file grant includes both the requested absolute path and resolved destination. A legacy grant that identifies only the alias must be renewed. Eval session grants also include resolved paths of literal writes.

For reviewed direct writes and literal Eval writes, Smart Approve checks the destination again before accepting a new model or human approval. If it changed during review, the operation stops without saving a grant. The check cannot make a later host write atomic or detect replacement at the same path.

Session grants expire on shutdown or session switch, including new, fork and resume. A session switch also cancels pending approvals and resets the session pause.

**To revoke one permanent exact grant**, remove its entry from `smart-approve-allow.json`. Deleting the file revokes all permanent exact grants in the profile. Neither action removes separate session grants.

Running sessions read the file again on the next check. If a grant disappears during a multi-file review, submit the operation again.

An unreadable or invalid grant file supplies no approvals, and Smart Approve leaves it untouched. If saving permanent approval fails, the operation is allowed once and the UI warns you. Smart Approve saves all targets of one decision together.

Configuration and grant updates use a temporary `.lock` file beside the destination. If a crash leaves a stale lock and saves keep failing, close all hosts using that profile. Then remove the stale lock. Keep the original JSON file.
