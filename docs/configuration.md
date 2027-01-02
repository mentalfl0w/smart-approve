# Commands and configuration

**English** | [简体中文](configuration.zh-CN.md)

[Smart Approve](../README.md) · [Commands](#commands) · [Settings](#settings) · [Profile files](#profile-files) · [Older profiles](#older-profiles)

Run `/smart-approve status` before you edit a profile. The `config` line identifies the active file. The status bar shows `interactive`, `auto` or `off`.

## Commands

Enter commands in the host, not in a shell. The command menu offers argument completion.

### Inspect a session

| Command | What to look for |
| --- | --- |
| `/smart-approve status` | Active profile, coverage, mode, model, context budget, file sharing, task restrictions and host capabilities. No model request. |
| `/smart-approve history` | The last 20 entries in this session, newest first. Compare plugin decisions, OMP answers and execution outcomes. |
| `/smart-approve rules` | Session, current project and global rules, with IDs and usage. |

In `coverage`, `proc-input=tracked` means shell, Python and JavaScript. `shell-only` means Eval coverage is off. `false` means the host has no tracked process input path.

History excludes ordinary pass-through calls. It stores display text in memory, not raw commands or conversation excerpts. A session switch or shutdown clears it. Review shortened model text before you share it. Secret masking is not exhaustive.

### Change review behavior

| Command | Effect |
| --- | --- |
| `/smart-approve` | Toggle between interactive and auto mode. |
| `/smart-approve interactive` | Ask a person about new approvals. |
| `/smart-approve auto` | Allow the model to decide eligible operations. |
| `/smart-approve model @current` | Follow the live session model. |
| `/smart-approve model provider/model-id` | Use an exact registered ID. On OMP, you can also specify a role such as `@tiny`. |
| `/smart-approve analysis on` | Enable automatic review and advice for manual decisions. This does not select auto mode. |
| `/smart-approve analysis auto-only` | Skip model advice when only a person can decide. |
| `/smart-approve analysis off` | Keep local checks and manual approval. Send no review requests. |

Changes to the mode, model or analysis policy cancel pending reviews, including open dialogs. Retry the call under the new settings. Saving a selector does not test the provider.

These commands save only the changed keys. If a save fails, a mode change stays local. A failed model or analysis change leaves the previous value active.

### Pause or resume

**A pause bypasses every Smart Approve check, including critical operations.** Native host policies still apply. The plugin continues to track running services so it can check input again after you resume.

| Command | This session | Default for new sessions |
| --- | --- | --- |
| `/smart-approve off` | Pause | Unchanged |
| `/smart-approve on` | Resume | Unchanged |
| `/smart-approve off --persist` | Pause after interactive confirmation | Disabled |
| `/smart-approve on --persist` | Resume | Enabled |

A mode change does not resume review. Without a public session ID, a pause lasts for the current extension session. The command remains available even if `enabled` is `false`.

`--persist` does not change other active sessions. A headless session cannot disable review persistently. If the save fails, the UI warns you and only this session changes.

### Manage rules

Use IDs from `/smart-approve rules` instead of the examples below. Not every rule supports every action.

| Command | Effect |
| --- | --- |
| `/smart-approve preapprove` | Preview an eligible [SSH read range](tasks.md) without execution. |
| `/smart-approve suggestions` | Review recurring activities for the current project and model. |
| `/smart-approve promote r1` | Save an eligible session rule for this project or all projects. |
| `/smart-approve edit p1` | Review new wording before you replace a rule. |
| `/smart-approve revoke g2` | Remove a rule, including pending matches. |

For exact file or command approvals, see [grants and rules](grants.md). A saved exact approval is not the same as a rule ID.

## Settings

All fields in `smart-approve.json` are optional. Merge the settings you need into the existing JSON object. Reload the plugin after manual edits. Use `/smart-approve status` to check the result.

For example, this profile uses the current model for automatic decisions only. It asks you to review model denials when policy permits.

```json
{
  "mode": "auto",
  "model": "@current",
  "llmAnalysis": "auto-only",
  "autoAskOnDeny": true
}
```

### Which calls enter review?

| Field | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Start new sessions with Smart Approve active. |
| `reviewAll` | `false` | Review every covered Bash command, Eval cell and tracked process input with a subject. Eligible grants can still apply. |
| `coverage.eval` | `true` | Check native Eval and tracked Python and JavaScript service input. Set `"coverage": { "eval": false }` to disable these checks. |
| `protectedPaths` | [Built-in patterns](coverage.md#protected-paths) | A valid array **replaces** configurable matches. Even with `[]`, direct file tools still check built-in sensitive paths and system targets. |
| `consentReview` | `true` | Use [consent review](review.md#consent-review) for direct Bash and Eval calls that reach review. `false` selects the legacy policy. |
| `taskScopedApprovals` | `false` | Enable [task limits and preapproval](tasks.md). In the main OMP UI, auto mode with consent review also checks routine direct Bash and Eval calls. |
| `requireTurnApprovalForLogs` | `false` | Require human approval in the current turn for [recognized log reads](tasks.md#session-log-limits) in either mode. |

### Who can approve?

| Field | Default | Effect |
| --- | --- | --- |
| `mode` | `"interactive"` | Choose `"interactive"` or `"auto"`. See [automatic decisions](review.md#automatic-decisions). |
| `autoBlockRisk` | `"high"` | Prevent automatic approval at or above this risk. Use `"medium"` to exclude medium risk too. |
| `autoAskOnDeny` | `false` | In auto mode, ask a person about eligible model denials. An explicit prohibition still stops the call. |
| `autoInHeadless` | `false` | Allow valid automatic decisions on ordinary operations without a UI. Does not enable auto mode. |
| `rememberDecisions` | `true` | Allow eligible approvals to be saved and reused. Set to `false` to disable reuse without deleting the files. |
| `relayManualApproval` | `false` | [Forward one manual confirmation](coverage.md#omp-manual-approval-relay) to a matching OMP mode prompt on supported hosts. |

### What goes to a model?

| Field | Default | Effect |
| --- | --- | --- |
| `model` | Automatic on OMP; otherwise `"@tiny"` | Prefer registered Codex Terra Low on the Codex route. Set `"@tiny"` explicitly to keep role resolution. Pi requires `"@current"` or an exact `"provider/model-id"`. |
| `llmAnalysis` | `true` | `true` includes advice, `"auto-only"` skips advice and `false` disables review requests. |
| `shareProtectedContent` | `false` | Include the proposed edit and allow excerpts for direct protected file reviews. Does not redact commands or Eval cells. |
| `contextMaxChars` | `3000` | Total conversation budget in characters. `0` omits history, not the operation itself. This can prevent automatic consent decisions. |
| `analysisTimeoutMs` | OMP `25000`, Pi `30000` | Total review deadline in milliseconds, including lookup and authentication. `0` disables only the plugin deadline. |

Use nonnegative safe integers for both limits. `analysisTimeoutMs` cannot exceed `2147483647`. See [review privacy and timeouts](review.md#what-the-reviewer-receives).

## Profile files

OMP normally uses `~/.omp/agent/` and honors the agent directory supplied by the host. Pi normally uses `~/.pi/agent/` and respects `PI_CODING_AGENT_DIR`, including `--agent-dir`. Smart Approve does not copy files between profiles.

| Relative path | Contents |
| --- | --- |
| `smart-approve.json` | Settings and saved command preferences |
| `smart-approve-allow.json` | Permanent exact grants |
| `smart-approve-rules.json` | Project and global rules |
| `smart-approve-history.json` | Manual approval counts and suggestion choices, **not** the `/smart-approve history` display |
| `logs/smart-approve.log` | Diagnostic log |

If the file is unreadable or a setting is invalid, Smart Approve disables model review, decision memory and manual relay. Check the field names in `status`, repair the file and reload. Unknown keys survive saves.

A malformed `protectedPaths` list keeps the built-in patterns and valid positive additions. A missing configuration file uses the defaults.

## Older profiles

- **4.x:** Keep your settings and grants. Check the [5.0 changes](../CHANGELOG.md#500) before you combine extensions that rewrite input.
- **3.x:** Update [custom reviewers](review.md#custom-reviewers) to return `risk` and `authorization` instead of `recommend`.
- **2.x:** Check the model selector and protected file settings. The `@tiny` → `@smol` → `@default` fallback chain no longer runs. Use `analysisTimeoutMs` instead of `rpcIdleTimeoutMs`.

`experimentalBashConsent`, `coverage.hub`, `rpcIdleTimeoutMs` and `autoFallback` no longer affect decisions. Use `consentReview` for the Bash and Eval consent policy.
