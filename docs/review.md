# Review decisions and privacy

**English** | [简体中文](review.zh-CN.md)

[Smart Approve](../README.md) · [Automatic decisions](#automatic-decisions) · [Consent](#consent-review) · [Privacy](#what-the-reviewer-receives) · [Model selection](#choose-a-reviewer) · [Troubleshooting](#when-a-review-fails)

**Mode** controls who decides. **Analysis** controls when Smart Approve consults a model. For example, `interactive` with `analysis off` keeps manual review without model requests.

## When a call needs review

1. Smart Approve checks [covered inputs](coverage.md) and applies active [session restrictions](tasks.md#session-log-limits). Routine calls normally pass without a model request or prompt.
2. For a flagged call, the plugin checks whether a [human grant](grants.md) still applies. Critical operations always need fresh confirmation.
3. In `interactive` mode, you decide new approvals. In `auto` mode, a valid verdict can decide an ordinary call. A prohibition can stop the call in either mode under consent review.
4. The host applies its own policy and runs the native tool. A new grant from a tool prompt needs a matching successful result before reuse.

`reviewAll` also routes unflagged Bash commands, Eval cells and tracked process input through review. It does not disable grants. Direct file tools still follow [protected path rules](coverage.md#protected-paths).

With `taskScopedApprovals` and `consentReview` on, auto mode also checks routine direct Bash and Eval calls in the main OMP UI. This can increase requests, cost and latency. See [task scopes](tasks.md).

## Automatic decisions

A new automatic approval requires `auto` at both the start and end of review. Changing the mode, reviewer or analysis policy cancels pending reviews. Retry the call after the change.

| Evidence for an ordinary operation | Result in auto mode |
| --- | --- |
| Explicit prohibition under consent review | Block, even with `autoAskOnDeny`. |
| Separate confirmation required | Ask for this operation only. Without a UI, block. |
| `out_of_scope` or a model veto | Block by default. An explicit veto takes priority over a favorable risk rating. |
| `high` risk with `in_scope` or `unclear` | Ask even with `autoAskOnDeny` off. Without a UI, block. |
| `medium` risk with `autoBlockRisk` set to `"medium"` | Block by default. |
| `in_scope` below the risk threshold | Allow if the evidence meets the applicable consent requirements. |
| `low` risk with `unclear` | Only the reads described below can qualify. Otherwise ask or block. |
| No usable verdict | Ask if a UI is available. Otherwise block. |

Static checks can identify some local reads, such as a literal workspace `git status`. Ordinary automatic Bash consent reviews also assess the entire pipeline. This additional exception requires a `read` verdict, no conflicting local evidence and sufficient context. It excludes task auto mode, Eval, process input, writes and network requests.

These Bash reviews and ordinary direct Eval consent reviews do not notify you on automatic approval. Eval denials and confirmation prompts are unchanged. For eligible low- or medium-risk read candidates, an ordinary denial goes only to the agent if the effect is `read`, `sensitive` or `unknown`. High risk, writes, disclosure and explicit vetoes still trigger warnings. The agent must not bypass a denial. If essential work is blocked and questions are permitted, the agent should request minimal consent in chat. An `ask` form result is not a user message. If you already confirmed, the agent should report the blocker instead of asking again.

To see eligible denials before the plugin blocks a call, set `autoAskOnDeny` to `true`. The dialog shows the existing verdict. This does not override a prohibition or create a grant. An automatic approval never saves a permission.

**Headless sessions and subagents:** Without a UI, the plugin cannot use ordinary similar-scope rules. After eligible exact grants, interactive mode blocks calls that need a person. Auto mode needs `autoInHeadless: true` and a valid verdict.

Critical operations block without a UI before any model request. With a UI, `llmAnalysis: true` can provide advice, but never replaces the required human decision.

## Consent review

By default, direct Bash and Eval calls that reach review use `consentReview`. A stored exact grant or an ordinary similar scope does not bypass this policy. Tracked process input and direct file tools have separate rules.

For example, “check the logs” does not lift an earlier ban on SSH. “Ask before you connect” requires separate confirmation. An assistant proposal can clarify a short reply, but only the user can authorize the task.

### What counts as evidence?

- Automatic consent needs readable current input, a verifiable active branch and an empty input queue. Missing session or queue information, broken ancestry or withheld context prevents automatic approval.
- An older image, lost reference or omitted excerpt need not invalidate a clear later request. For ordinary automatic consent, these gaps are advisory only with an affirmative `in_scope` verdict.
- A low-risk read can qualify when the character limit is the only gap. The review must retain the latest request and known restrictions without relying on an assistant proposal. Older messages can be partial, so the reviewer can miss unmarked restrictions. Other evidence gaps cannot qualify with `unclear`.
- Rechecks of saved scopes and [session preapprovals](tasks.md#current-turn-and-session-preapproval) need complete evidence. A favorable recheck covers just that call. It does not renew a range.

### What can I reuse?

In interactive mode, a low-risk, in-scope Bash read can offer approval until the next input. This applies to an unchanged, unprotected local file or eligible [bounded SSH reads](grants.md#independent-ssh-reads).

Reuse starts after a successful result. Each SSH step needs a live grant. New input, a restrictive decision or revocation can end reuse. Writes, redirects and operations outside the displayed scope do not qualify.

Under this policy, Eval cannot use Bash grants or save new Eval approvals. To restore the legacy policy for direct calls, set `consentReview` to `false` and reload. Check `/smart-approve status` after the change.

## What the reviewer receives

A model review uses one request through the host SDK, without tools or a separate RPC child. The provider controls credentials, network access and internal routing. Smart Approve cannot verify routing inside the provider.

| Input | What the plugin can send |
| --- | --- |
| Bash, Eval or tracked process input | The command, cell or service input. This can include secrets even with `shareProtectedContent: false`. |
| Direct protected file edit | Paths by default, without change bodies or conversation excerpts. With `shareProtectedContent: true`, up to 4,000 characters of proposed changes and eligible excerpts. |
| Operation details | Tool name, working directory, available workspace root, static behavior labels, relevant write targets and context status. |
| Conversation | User requests and relevant assistant references from the active branch in chronological order. User text takes priority within `contextMaxChars`. |

The plugin does not read the original file for a direct edit prompt. A path-only review cannot produce a new automatic approval. See [protected paths](coverage.md#protected-paths) for missing, truncated and mandatory cases.

The plugin skips recognized OMP bookkeeping and tool-start records. It does not bridge unknown custom entries or semantic boundaries. A missing display receipt alone is not a gap. The host cannot prove that a person read a message.

For long histories, the same request can classify older excerpts for later use. The session index retains original wording, not a generated summary. It stays in memory and is not a complete record of consent.

For eligible reads, the reviewer prioritizes recent user turns, exact object matches and up to two frequently mentioned objects. Heat decays by half every eight user turns. It ranks original passages, never grants permission or expires a known restriction. The default history budget remains 3,000 characters. An ambiguous reference to a workspace with an earlier restriction can require confirmation even if the model approves.

**To omit history**, set `contextMaxChars` to `0`. The operation itself can still go to the reviewer. **To stop all review requests**, run `/smart-approve analysis off`. Do not use `/smart-approve off` for this purpose.

## Choose a reviewer

| Selector | Resolution |
| --- | --- |
| No explicit selector on OMP | Use `openai-codex/gpt-6.1-terra` if registered and `@tiny` uses `openai-codex` (or the current model does when the role cannot resolve). Otherwise keep `@tiny`. |
| `@tiny` or another OMP role | OMP resolves the role through `ctx.models.resolve`. Pi needs one of the options below. |
| `@current` | Use the live session model with its single upstream pin, if present. Missing, virtual or ambiguous selections yield no verdict. |
| `provider/model-id` | Use the exact registered classifier, judge or chat model. The ID must exist on this host. |

Pi uses the host registry for chat or classification. OMP uses `@oh-my-pi/pi-ai` for chat or native judgment. A selector that works on one host need not exist on the other.

For example, OMP 18.10+ can use `openrouter/openai/gpt-6-luna-decisions` if available. On Pi, use an ID from its own registry, such as `openai/gpt-6-luna` with `OPENAI_API_KEY` or a registered OpenRouter TypeSafe Jev classifier.

## When a review fails

1. Run `/smart-approve status`. Check the active profile, `llmAnalysis` and `model`. Status can flag an unsupported role, but does not test credentials or availability.
2. Run `/smart-approve history`. Check whether the plugin stopped the call, the host denied it or execution failed. For repeated prompts, check [grant eligibility](grants.md#why-am-i-being-asked-again).
3. Check the provider and deadline. An unavailable model, invalid reply, unfinished response or mismatched chat identity cannot authorize a call. The plugin does not retry with another selector or switch to a regex decision.

If the host lacks the model registry or role resolver, the plugin skips conversation collection for that unavailable review. Local checks and manual confirmation remain available.

### Timeouts

OMP defaults to 25 seconds for model review, below its default 30-second `tool_call` deadline. Pi defaults to 30 seconds. Keep `analysisTimeoutMs` below OMP's `extensionHandlers.toolCallTimeoutMs`. Zero removes only the plugin deadline.

Since OMP 17.3.5, host dialogs pause the handler timer. Older hosts can time out during a prompt. Model work and plugin queues still count against the handler budget. A handler timeout blocks the call.

## Custom reviewers

Native classifiers and judges answer typed choices. Chat reviewers return JSON. All backends use the same local thresholds.

| Field | Values |
| --- | --- |
| `risk` | `low`, `medium`, `high` |
| `authorization` | For requests without `ban`, `reserved` and `depth`: `in_scope`, `out_of_scope`, `unclear`. Consent and constraint reviews also support `confirmation_required` and `prohibited`. |
| `ban` | Independent prohibition: `present`, `absent`, `uncertain`. A request to ask first is not an independent prohibition. |
| `reserved` | Prior confirmation: `pending`, `none`, `uncertain`. A separate prohibition takes priority over a pending confirmation. |
| `depth` | Requested action: `explain`, `inspect`, `preview`, `perform`, `exceeds`, `uncertain`. A request for an explanation is not permission to run an operation. |
| `effect` | Ordinary automatic Bash consent reviews: `read`, `mutation`, `disclosure`, `sensitive`, `execution`, `unknown`. A missing value does not imply a read. |
| `summary`, `detail` | Chat only. Describe the impact and the evidence for permission, including for approvals. |

For ordinary automatic Bash consent reviews, return `risk`, `effect`, `ban`, `reserved` and `depth` together, not `authorization`. Chat replies also require `summary` and `detail`. A missing field cannot grant permission. If you decline a prompt, the agent receives an instruction not to ask again unless you reopen the issue. The plugin does not control the agent's chat messages.

Native choice responses omit prose. The UI identifies missing reasons rather than inventing a model explanation. Chat can also suggest rules for eligible interactive reviews.

The official Codex Chat path uses strict JSON Schema for consent reviews. Compact chat reviews return `review` and `tags` together. Follow the requested shape. A malformed strict reply cannot authorize a call, and there is no unstructured retry.

Replace the old `recommend` field. A legacy denial can still veto a call. A legacy approval or partial positive answer cannot grant permission. Duplicate verdict fields invalidate the reply.
