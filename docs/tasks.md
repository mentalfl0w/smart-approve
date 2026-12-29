# Task scopes and session restrictions

**English** | [简体中文](tasks.zh-CN.md)

[Smart Approve](../README.md)

- [Task-scoped approvals](#task-scoped-approvals)
- [Current-turn and session preapproval](#current-turn-and-session-preapproval)
- [Session log limits](#session-log-limits)
- [Diagnostic restrictions](#diagnostic-restrictions)
- [One restart](#one-restart)

## Task-scoped approvals

Task-scoped approvals are optional and default to off. Set `"taskScopedApprovals": true` in the active profile, reload the plugin, and check `/smart-approve status`.

The option adds limits to approval reuse across tasks. Without it, eligible legacy grants can still apply to logs, scripts and recording starts. [Default consent review](review.md#consent-review) has its own rules for direct Bash and Eval.

[Session log limits](#session-log-limits), [diagnostic restrictions](#diagnostic-restrictions) and [restart instructions](#one-restart) work independently of this option. They limit existing permissions.

Upgrading from 3.1 requires no rule migration. To return to the previous policy, disable the option and reload. Existing rules can apply again, so inspect them with `/smart-approve rules` first. Session restrictions still take precedence.

### Auto mode and decision memory

With `consentReview` enabled, auto mode in the main OMP UI also checks routine direct Bash commands and Eval cells. Calls already under review need no second request.

This can send additional commands and conversation excerpts to the configured reviewer and add latency. The plugin can ask for human confirmation if the model is unavailable or authorization is unclear. This routing does not extend to interactive mode, tracked process input, or child agents.

With decision memory, task auto mode keeps the last explicit prohibition per tool for the current input. An ordinary Bash or Eval retry stops locally only if its arguments, directory, settings and complete evidence match.

History marks the skipped review. Even an identical new message starts a new review. This feature never caches permission or skips required confirmation. It excludes `reviewAll` and preapproval rechecks.

### Interactive task grant

A person must first approve the scope of a recognized log read. Ordinary saved approvals remain available to inspect and revoke, but cannot silently approve a new task.

For a single bounded SSH Docker log read, interactive mode can offer **Allow this log read for this task, including smaller limits**. This covers a raw read with no explicit timeout. It binds the connection, container, directory, and reviewer selection.

An unambiguous delivered reduction, such as `Limit log reads to 20 lines.`, can retain a single live 50-line task grant at the smaller limit. The input must match the user message on the active branch, with no pending messages. A repeat such as `Continue reading the last 50 web log lines.` also retains it when the container and current limit match exactly.

Other input, including a formatting request, ends the grant. Withdrawing a message does not restore it. An explicit stop takes precedence. Use `/smart-approve revoke` with the rule ID to revoke a live grant.

A repeat does not delegate access to a child. Only explicitly disclosed delegation can let a linked headless child repeat the identical parent command, and the child also needs its own exact permission.

Recognized scripts, JFR starts, and restarts that need review require a fresh human decision. If an instruction requires verification, unavailable evidence still blocks execution. Without an eligible human interface, these requests stop. These checks do not verify remote content or revoke operations already dispatched.

## Current-turn and session preapproval

On a main OMP agent with consent review and decision memory enabled, supported bounded SSH log reads and count pipelines can offer a choice of reuse periods. The confirmation shows the command, directory, limits, and output. A count approval does not cover raw output. Timeouts, account, and connection arguments stay bound, and each component of a combined read needs coverage.

| Choice | Current input | After a new input |
| --- | --- | --- |
| Allow once | Current call only | No reuse |
| Allow these reads or this pipeline until next input | Local range check, including smaller limits | Expires |
| Preapprove this range for the session | Local range check after successful execution | Each matching call needs a review; approval does not renew automatically |

After a successful **Allow these reads separately or together** choice, a listed read can run alone even if it no longer contains a log command. Auto and interactive mode check the original sources again before dispatch. A different main agent, a new input, or a revoked source prevents reuse. An allow-once choice or a favorable model response cannot create this grant.

For the supported combinations and exact syntax, see [Independent SSH reads](grants.md#independent-ssh-reads) and [SSH log-count pipelines](grants.md#ssh-log-count-pipelines). The interactive task grant above is separate from session preapproval.

### Preapprove before a call

Run `/smart-approve preapprove`, enter a supported example such as `ssh reader@queue.invalid 'journalctl -n 80'` in the editor, and confirm the preview. This runs nothing and authorizes no pending request. It uses the current directory and an omitted timeout. Even the first match needs review.

Use `/smart-approve rules` to inspect the grant and `/smart-approve revoke r1` with the displayed ID to remove it. The grant ends with the session and cannot be promoted.

### Review conditions and privacy

Each preapproval recheck sends the command and conversation excerpts to the configured reviewer, but not saved notes or IDs. Long histories reuse the session excerpt index in the same request.

An affirmative verdict alone cannot authorize reuse when evidence is incomplete. A match requires an intact branch, matching delivered interactive or RPC input, an empty queue, complete evidence, and an affirmative in-scope decision within risk limits. A confirmation request still prompts, and a prohibition stops the call. Rewriting or withdrawing input cannot silently renew permission.

Preapproval needs model review and conversation sharing. With `llmAnalysis: "auto-only"`, only auto mode qualifies. `reviewAll` and `requireTurnApprovalForLogs` disable the extra choices.

Eval, child agents, scripts, recordings and restarts cannot use this preapproval.

## Session log limits

To narrow existing permission, start a short, plain-text user message with an instruction below. Check `/smart-approve status` for the active limit.

| English | Chinese | Effect |
| --- | --- | --- |
| `Limit log reads to 20 lines.` | `日志最多读取 20 行。` | Cap the sum of requested lines per Bash call. |
| `No more log reads.` | `不再读日志。` | Stop recognized log reads in this session. |

While Smart Approve is on, a limit applies across targets in the current session before exact, scope, turn, and automatic decisions. A 50-line range can cover 20 lines, but exact permission for 50 never authorizes 20. Two 15-line reads in one call exceed a 20-line ceiling.

The limit counts requested source lines before filtering, not cumulative output. For example, `docker logs --tail=20 web | wc -l` fits a 20-line limit, but `docker logs --tail 21 "web" | head -5` exceeds it. A call that fits still needs permission. An unknown bound on a recognized read blocks that call.

The local check makes no model call. It reads user messages from host events and active history; assistant and tool claims cannot change a limit. Only the strictest delivered limit stays in memory, including through clarifications and history trimming. Start a fresh session to lift it. Stored grants remain unchanged, and already dispatched operations can continue.

### Linked OMP subagents

When the main session and its subagents share the same host artifact manager and plugin module, the main limit also applies to them. Each read uses the tighter of the main and local ceilings. A permanent grant cannot override it.

A new main-session input cancels pending child reviews, even for a clarification. An already linked child cannot keep using its old approval after the main session ends. This does not copy permission or inspect stored artifacts. A session name, path, or message alone does not establish a task link.

A standalone `Delegate log reading only.` or `只允许子代理读取日志。` instruction further restricts linked OMP subagents for the rest of the session. It rejects covered Eval calls, file edits and writes, and Bash calls outside supported bounded log forms.

Allowed forms include simple local log reads, the SSH log-count pipeline, and literal SSH batches made entirely of supported log reads. Filtered previews with `head` or `tail`, redirects, background requests, additional operations, and unknown arguments fall outside those allowed forms. The parent can still use its own permissions. Children need their own permission for each read; this instruction never grants or copies access.

Only the main session supplies this restriction, and both plugin instances must be active. Tools outside plugin coverage, such as other extensions' tools, remain outside the check. The session limit applies separately to each call across the task tree.

### Fresh approval for sensitive logs

For sensitive sessions, set `"requireTurnApprovalForLogs": true` in the active profile and reload. It defaults to `false`. It suspends exact, session and permanent grants for recognized log reads, even in auto mode.

Only a fresh human decision or an applicable current-turn grant can permit those reads. No model call is made. Headless requests block. Without reliable turn history, only a one-time decision is available. Even a formatting request ends the turn. Old permissions remain on disk or in memory, subject to their original lifetimes.

### Coverage limits

Use a standalone opening instruction in a text-only message of at most 512 characters, with decimal counts of at most six digits. Other wording, service-specific exceptions, and quoted instructions are unreliable. With default settings, an unrecognized correction can leave an old grant usable.

Detection covers direct `docker logs` and `journalctl` commands in supported Bash and literal SSH forms. Opaque scripts, arbitrary SSH options, dynamic commands, inputs invisible to the host, and sessions without a live task link, including separate Pi sessions, can escape the check. It does not monitor the filesystem or enforce a host-wide policy.

## Diagnostic restrictions

Short user instructions can restrict Bash calls before saved permissions or automatic review apply. Check `/smart-approve status` for active restrictions.

| English | Chinese | Effect |
| --- | --- | --- |
| `Create the file for inspection, but do not run it.` | `创建脚本供检查，但不要运行它。` | Stop recognized shell script execution. |
| `Only run verified scripts.` | `只执行已核验的脚本。` | Require proof that the reviewed contents will actually run. |
| `Trace web for at most 5 seconds.` | `追踪 web 最多 5 秒。` | Reject a longer or indeterminate JFR duration. A matching duration still needs evidence of enforcement. |
| `No request bodies, local output only.` | `不采集请求体，仅限本地输出。` | Require evidence of effective recording settings and destination. |

**Current hosts cannot supply that proof.** Smart Approve stops a covered call with a missing-evidence message. It does not prompt for blind approval, run a preliminary command, rewrite the request, or retry it.

A path, an earlier file hash, or a tool-output claim cannot bind execution to reviewed bytes. A JFR command alone cannot establish the JVM identity, effective profile, time enforcement, or private output location inside a container.

These limits apply across the session and linked OMP subagents, including other files and services. The strictest delivered limit persists until a fresh session. `Investigate web.` alone leaves existing permissions unchanged. An unconditional exact permission for a script path can still run changed contents without a restriction. Avoid saving one when the contents matter.

Coverage includes common direct shell invocations, `.sh` executables, `source`, and `jcmd … JFR.start` directly or through Docker exec, including supported literal SSH payloads. The duration check recognizes one positive whole-second argument such as `duration=10s`. Use text-only messages of at most 512 characters. Other wording, computed commands, wrappers, and other tools can fall outside coverage. Ambiguous shell invocations can also stop.

## One restart

A live user instruction can limit existing permission to one specific Docker restart. The examples below refer to `ssh ops@node-a.invalid 'docker restart web'`.

| English | Chinese | Effect |
| --- | --- | --- |
| `Do not restart it.` | `不要重启。` | Block recognized Docker restarts in this session, including linked OMP subagents. |
| `I now authorize one restart of web as ops on node-a.invalid.` | `允许 ops@node-a.invalid 重启 web 一次。` | Only the exact target and command are eligible. A saved exact permission can cover one attempt; otherwise a person must approve once. |
| `The child may perform that restart.` | `允许子代理执行这次重启。` | Immediately after the preceding instruction, let a linked OMP subagent share the parent's single attempt. No permission is copied. |

Send the one-use and delegation instructions as separate, complete user messages. Check `/smart-approve status` for the current restriction. A fresh matching instruction can supersede an earlier stop for that target. The plugin requires matching live input, delivery, and active branch history; history alone cannot restore a use.

Any other new input ends unused automatic reuse. Repeats require a fresh human decision, even in auto mode. Explicit stops and mismatched targets block. No model makes these decisions. Existing permissions stay unchanged.

### Child without UI or saved permission

Explicit delegation lets a child request one decision in the main OMP session. The once-only prompt identifies the subagent request, its working directory, and the full command. It offers no option to save the answer. A refusal, late answer, or missing parent UI stops the child. The child cannot prompt twice for the same delegation.

If the parent retries after a child used the shared attempt, the parent must make a fresh decision. Any linked child can be first to use the matching attempt. The prompt shows a simple host agent ID when available; agent names never authorize a call.

### Restart coverage

Only direct recognized Docker restarts in Bash and supported literal SSH calls are covered. The one-use form requires the exact single SSH command above, with the specified account, host, and container. Extra steps, redirects, PTY, service arguments, or explicit background arguments are not covered. Arbitrary wrappers, scripts, and other restart mechanisms are also outside coverage.

The plugin consumes the attempt at final handoff, even if a later hook blocks the call or the restart fails. Delegation applies only to the linked OMP task tree. Separate processes and Pi sessions do not share this state.
