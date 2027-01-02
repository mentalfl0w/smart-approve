# Smart Approve

**English** | [简体中文](README.zh-CN.md)

Smart Approve checks tool calls in **oh-my-pi (OMP)** and **Pi** before they run. By default, routine calls pass without a prompt. You decide whether to allow flagged operations.

For example, a workspace `git status` normally passes. A `curl` request can trigger review. Privilege escalation always needs a person while Smart Approve is active.

## Install

Run the command for your host in a terminal. This installs the published release.

| Host | Command |
| --- | --- |
| OMP | `omp plugin install smart-approve` |
| Pi | `pi install npm:smart-approve` |

Restart the host. To use this checkout instead, [build the extension](CONTRIBUTING.md#build-from-source) and load `dist/index.js`.

## Check your setup

Run `/smart-approve status` in the host. Check `enabled`, `mode`, `coverage` and the path to `smart-approve.json`. This command does not contact a model.

- On **OMP**, the default reviewer prefers `openai-codex/gpt-6.1-terra` with low reasoning when the default route already uses Codex and Terra is registered. Otherwise it uses `@tiny`. An explicit selection wins. Check `/smart-approve status` before enabling auto mode.
- On **Pi**, run `/smart-approve model @current` to use the session model. For a specific reviewer, use `/smart-approve model provider/model-id`.
- To **keep reviews local**, run `/smart-approve analysis off` before the first review. Local checks and manual approval stay active.

**Privacy:** A reviewer can receive the full command, Eval cell or process input, plus conversation excerpts. Direct protected file reviews omit edits and excerpts by default. [Check what the reviewer receives](docs/review.md#what-the-reviewer-receives).

## Choose who decides

| Goal | Command | Result |
| --- | --- | --- |
| Decide yourself (default) | `/smart-approve interactive` | The model can advise you. A recommendation alone cannot approve a new request. |
| Let a model decide ordinary reviews | `/smart-approve auto` | Eligible calls can proceed or stop without a prompt. Critical operations still need you. |
| Skip advice on manual decisions | `/smart-approve analysis auto-only` | Only automatic reviews use the model. This does not switch modes. |
| Restore model advice | `/smart-approve analysis on` | Manual reviews can use the model again. |

If a review needs a person and no UI is available, the call stops. A missing verdict never grants permission. [See the decision rules](docs/review.md#automatic-decisions).

**`/smart-approve off` pauses all Smart Approve checks, even for critical operations.** Use `/smart-approve on` to resume. Switching modes does not end a pause.

## What does it cover?

Smart Approve checks native Bash commands, Eval cells, protected file edits and input to tracked OMP services. It inspects the submitted input, not everything the process can do. It is not a sandbox.

The host still enforces its own permissions. A Smart Approve approval cannot override a host denial. Use `/smart-approve history` to distinguish a review decision from a host answer or tool result.

## Guides

| I want to… | Read |
| --- | --- |
| Find a command, change a default or locate my profile | [Commands and configuration](docs/configuration.md) |
| Understand a prompt, a denial or a missing verdict | [Review decisions and privacy](docs/review.md) |
| Check protected paths, critical operations or host limitations | [Tool coverage](docs/coverage.md) |
| Reuse an approval, revoke a rule or understand a repeat prompt | [Grants and rules](docs/grants.md) |
| Limit SSH log reads, preapprove a range or restrict a restart | [Task-scoped approvals](docs/tasks.md) |

## Upgrading to 5.0

Keep your configuration and grant files. On OMP 19.8.16, a change to the reviewed input before execution stops the call. Submit a fresh call. New file grants require a matching successful result.

See [what changed in 5.0](CHANGELOG.md#500), [how to handle two OMP prompts](docs/coverage.md#omp-manual-approval-relay) and [migration notes for older profiles](docs/configuration.md#older-profiles).

## Development and license

[Build, test and contribute](CONTRIBUTING.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
