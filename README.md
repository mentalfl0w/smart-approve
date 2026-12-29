# smart-approve

Smart Approve reviews risky tool calls in **oh-my-pi (OMP)** and **Pi**. By default, routine calls pass through without a prompt. Interactive mode asks you to decide unless a confirmed grant applies. Auto mode can use a model verdict for ordinary flagged operations. Critical operations require human approval.

## Quick start

This guide covers **Smart Approve 5.0.0**. To run this version from source, [build the checkout](CONTRIBUTING.md) and load `dist/index.js` in your host. For the latest published release, run `omp plugin install smart-approve` for OMP or `pi install npm:smart-approve` for Pi. Restart your host after installation.

**[New in 5.0](CHANGELOG.md)** — On OMP 19.8.16, Smart Approve checks the final input again immediately before execution. Use `/smart-approve status` to see the host mode, final check and manual confirmation settings. Use `/smart-approve history` to distinguish plugin decisions, OMP answers and tool results. Existing settings and saved grants keep their formats.

1. Run `/smart-approve status` to check which tools are covered and where the active profile lives.
2. OMP uses `@tiny` by default. On Pi, use `/smart-approve model @current` to opt into the current session model, or `/smart-approve model provider/model-id` for a specific reviewer. The plugin never silently switches providers.
3. Pick the amount of model assistance you want. Leave the default for advice in interactive reviews, or choose one of the options below.

| Goal | Command | What happens |
|---|---|---|
| Keep all reviews local | `/smart-approve analysis off` | Uncovered calls need human approval. No review prompts go to a model. |
| Spend only on automatic decisions | `/smart-approve analysis auto-only` | Human decisions skip the model. Use `/smart-approve auto` to allow eligible automatic decisions. |
| Include model advice in manual reviews | `/smart-approve analysis on` | Restores the default. Critical operations still need human approval. |

**`analysis off` keeps the gate active. `/smart-approve off` pauses all protections in the session.** Model requests may include the full command or Eval cell and conversation excerpts. See [review privacy](#4-protected-paths-and-eval-file-writes) before choosing a reviewer.

## Coverage

Covered execution surfaces:

| Tool | Mechanism | Dangerous-op handling |
|---|---|---|
| `bash` | OMP and Pi: native Bash with a `tool_call` check | command analysis + model review + user decision or valid auto verdict |
| `eval` | Native Eval on either host: `tool_call` gate when present | static subprocess, host-tool invocation, and protected-file-write analysis + model review |
| `write` / `edit` / `apply_patch` / `ast_edit` | `tool_call` target matching | system-sensitive targets and path-only reviews require your confirmation |
| `write proc://<name>` (OMP) | `tool_call` check for tracked interactive services | shell input always gated; Python/JavaScript also gated when Eval coverage is enabled; reviewed by the same flow |

Operations with nothing flagged for review require no Smart Approve prompt by default. Enabling [task-scoped approvals](#task-scoped-approvals) also checks user intent on ordinary direct Bash and Eval calls in the main OMP UI in auto mode. Set `reviewAll: true` to send every covered Bash/Eval/proc call with a subject through the review flow even when static analysis flags nothing; static behaviors remain evidence, critical operations still require human confirmation, and existing grants or confirmed scopes still apply.

Both hosts keep native Bash and Eval. OMP still applies its own tool policies, including `bash.patterns`. A Smart Approve decision cannot override a native denial. A new grant for a command, cell, service input or protected file requires a successful `tool_result` matching the original call and input. A missing call ID, missing result, failure, or changed input leaves it unsaved. Concurrent calls may therefore ask separately.

### Upgrading from 4.x

Keep your profile and rules. If another extension changes a covered tool’s arguments after Smart Approve reviews them, OMP 19.8.16 now stops that call. An unflagged call waiting for dispatch also stops if a new user message arrives, the active history diverges or input is queued. Submit a fresh call after the change. The final check makes no model request and opens no dialog. Pi and older OMP hosts retain the earlier check.

The two approval systems ask independently by default. To let one human confirmation satisfy the same OMP mode prompt, add this option to the active `smart-approve.json` and reload the plugin.

```json
{ "relayManualApproval": true }
```

For example, a direct Bash command you confirm in Smart Approve can satisfy an OMP `always-ask` prompt with **once**. This applies to a fresh manual answer in either plugin mode. It never grants a session exception to OMP. A model verdict, an existing grant or an unflagged command leaves the OMP prompt intact.

The option requires OMP’s final check, a UI, and one matching live, unmasked, mode-triggered request. It covers direct Bash commands and Eval cells (code and optional language) in the main session. Extra options such as a working directory or service name keep the host prompt. Nested calls, files, user and tool policies, restricted folders, provider checks and ambiguous requests stay with OMP. Set the option to `false` to keep both prompts.

Smart Approve reviews the Bash command or Eval cell visible in `tool_call`. See [Known boundaries](#known-boundaries-honest-scope) before combining extensions that rewrite tool inputs.

Approval dialogs show terminal controls, Unicode bidi controls and Unicode line separators as visible escapes. A leading `│` marks each continuation line of the displayed operation. Execution and grant matching use the original input.

Smart Approve preserves the native Bash schema. OMP 19.8.16 exposes `timeout`, `pty`, `notify`, `name` and `ready`. It can move work to the background automatically. Other hosts may expose an explicit `async` flag.

## How it works

1. The tool gate checks the input visible at review time against [log limits](#session-log-limits), [diagnostic restrictions](#diagnostic-restrictions) and [restart restrictions](#one-restart). Other unflagged calls pass through unless `reviewAll` or [task consent review](#task-scoped-approvals) applies. Eligible operations can reuse an explicit human grant.
2. Each critical operation requires a new human decision. A headless session blocks it before calling the model.
3. For other operations sent to review, the shared approval flow applies the mode and UI rules below. Missing evidence or a failed model call cannot produce a new automatic approval.
4. The host applies its own permissions and runs the native tool.

## Modes and runtime switching

An automatic verdict can decide a call only when the review starts and finishes in `auto`. Both modes check [turn reads](#independent-ssh-reads) locally before calling the reviewer. Interactive mode also checks [ordinary scopes](#allow-similar-for-this-session). Changing modes cancels pending reviews, including open approval dialogs. Retry the operation under the new mode.

| Mode | Dangerous operations |
|---|---|
| `interactive` (default) | You decide unless an exact grant or a confirmed scope covers the call. Even a low-risk recommendation cannot approve a miss. |
| `auto` | A valid model verdict decides ordinary flagged operations by default. Set `autoAskOnDeny: true` to ask you when it would block. Critical operations and missing verdicts still ask when a UI is available |

Direct writes to built-in sensitive paths require a fresh confirmation. For additional protected paths, a person can grant access by path. [Sharing the proposed change](#4-protected-paths-and-eval-file-writes) makes a complete, ordinary protected edit eligible for automatic approval.

Recursive deletes outside the session root and outside temp/cache directories, privilege escalation, sensitive working directories, writes to system-sensitive files/devices, system-path permission changes, and `/etc/shadow`/`/etc/sudoers` references in Bash commands or spawned Eval arguments require human authorization in every mode. Old grants cannot skip this check. Other flagged calls such as ordinary `curl` requests follow the mode policy above.

Context collection skips known OMP bookkeeping, including recognized tool-start records, without sending their IDs, arguments or other payloads to the reviewer. Unknown custom entries and semantic boundaries are not bridged. A missing separate display receipt alone is not treated as missing context; the host does not prove that a person read a message. User text and assistant references share the same `contextMaxChars` budget.

Headless/subagent sessions cannot use semantic rules. After exact grants are checked, interactive mode blocks flagged operations without a UI. Auto mode requires `autoInHeadless` and a valid verdict for ordinary calls. Unapproved critical operations always block without a UI.

A stored scope is not proof that it still applies. Legacy exact and similar grants skip review only while the host can link the saved approval to the same input. New input, a changed branch or a restart can require a fresh review. The existing reviewer checks the operation once, including later restrictions. An explicit prohibition blocks it; a confirmation condition or incomplete evidence requires a person or blocks without a UI. A favorable review or a one-time approval covers only this operation. It does not renew the scope, cancel an independent condition or recreate a revoked rule. A temporary hold leaves the saved rule intact; a lower task limit still caps matching requests. Use the rule management commands to change or revoke stored permissions. Natural-language constraints depend on the available record and reviewer; they are not a substitute for revocation.

Use the host's command menu for argument completion. Mode, model and analysis changes persist in the active profile. Changing the mode, reviewer or analysis policy cancels pending reviews. Saving a model selector does not contact the provider or verify its availability. A failed save leaves the previous reviewer and analysis setting active.

```
/smart-approve              # toggle interactive <-> auto
/smart-approve auto         # switch to auto
/smart-approve interactive  # switch to interactive
/smart-approve off           # pause review in this session
/smart-approve on            # resume review in this session
/smart-approve off --persist # also disable review by default (interactive confirmation required)
/smart-approve on --persist  # also enable review by default
/smart-approve status        # inspect the active profile and coverage
/smart-approve rules         # session, current project and global rules with usage
/smart-approve suggestions   # review recurring activities for this project and model
/smart-approve promote r1    # save a session rule for a project or all projects
/smart-approve edit p1       # review the new wording before replacing a rule
/smart-approve revoke g2     # remove a rule, including pending matches
/smart-approve model @current
/smart-approve model provider/model-id
/smart-approve analysis on
/smart-approve analysis auto-only
/smart-approve analysis off
```

**While review is off, all Smart Approve gates are bypassed, including critical operations.** The plugin keeps tracking running services so it can review their input again when you resume. Changing between `auto` and `interactive` preserves the pause.

Plain `on` and `off` leave `smart-approve.json` untouched. On hosts without a public session ID, a pause lasts for the current extension session. Use `--persist` to apply the change to this session and set the default for future sessions. Other active sessions retain their state. A headless request to disable review persistently is refused. If a mode or pause save fails, the UI warns you and the change stays local. The command remains available even when the saved default is `enabled: false`.

Run `/smart-approve status` to find the active configuration file, model selector, review-all routing (`reviewAll`), conversation limit (`contextMaxChars`) and protected-file sharing setting (`shareProtectedContent`). Checking status makes no model request. If the host lacks an OMP role resolver, status explains how to change `@tiny`. Interactive sessions also show this hint on startup when review and model analysis are enabled. If the host lacks a model registry or cannot resolve the configured role, Smart Approve skips conversation collection and follows the missing-verdict policy.

The coverage line reports `proc-input=tracked` for shell/Python/JavaScript, `shell-only` when Eval coverage is disabled, and `false` when the host exposes no tracked `write proc://` path.

The current mode is shown as a persistent status-bar chip, or `off` while disabled. The command writes only the changed keys back to `smart-approve.json` — every other user-edited field is preserved.

Auto-mode decision rules:

- An `in_scope` operation below `autoBlockRisk` can proceed. A complete `low` + `unclear` verdict can also approve a narrow set of statically recognized local reads, such as a literal `git status` in the workspace. This exception does not cover Eval, process input, writes, or network requests. Missing fields cannot authorize a call.
- `high` with `in_scope` or `unclear` needs your confirmation even when `autoAskOnDeny` is off. Without a UI it blocks. An explicit veto or `out_of_scope` takes priority. Setting `autoBlockRisk` to `medium` also blocks medium risk by default.
- To keep automatic approvals but review denials, set `"mode": "auto"` and `"autoAskOnDeny": true` in `smart-approve.json`. The dialog shows the existing verdict and operation, and offers the usual approval choices. Eligible decisions you choose to remember still apply to the same operation; this setting does not broaden them. Without a UI, a model-based denial still blocks.
- For other unclear or unusable answers, a UI session asks for confirmation unless a veto applies. A headless session blocks. Cancellation invalidates the pending review. There is no automatic regex fallback.
- Automatic model approvals are **not** written to the allow-list. Only decisions the operator chooses to remember are saved.
- Force-push to `main`/`master`/`production`/`prod`/`release`/`trunk` is a reviewed behavior, not a silent regex block. Critical behaviors always require the user's confirmation.

See the [project layout](#project-layout) and [contributor guide](CONTRIBUTING.md) for the code behind these steps.

## Model risk analysis

Chat reviewers must provide a short `summary` and `detail` for every decision, including approval. The explanation should identify both the impact and the evidence for permission. Missing prose does not change an otherwise valid verdict. Native choice-only reviewers cannot supply prose. In either case, the UI identifies missing reasons instead of attributing a policy explanation to the model.

Use `/smart-approve history` to see the last 20 reviews in this session, newest first. These are authorization decisions, not proof that a tool succeeded. Unflagged pass-through calls are not reviews. The list is in memory only and clears on session switch or shutdown. It does not store raw commands or conversation excerpts. Model text is shortened and common secrets are masked on a best-effort basis; check it before sharing.

Set `"llmAnalysis": "auto-only"` to skip advisory calls. Interactive reviews, path-only file reviews and critical operations then go straight to a person, without collecting conversation excerpts. Ordinary auto reviews still use the model and the same risk threshold. A headless session still needs `autoInHeadless` enabled to use any model verdict.

When enabled for an operation, the extension sends a single review prompt without tools through the host SDK. The plugin creates no RPC child. The host provider still controls network access, credentials and internal routing.

| Selector | Resolution |
|---|---|
| `@current` | Use the live model object, including any single upstream pin. Missing, virtual or ambiguous selections produce no verdict. |
| `provider/model-id` | Look up the exact registered classifier, judge or chat model. |
| `@tiny` (default) and other OMP roles | Use `ctx.models.resolve`. OMP applies the configured role preferences. On Pi, choose `@current` or an exact ID explicitly. |

Pi uses `ctx.modelRegistry.complete` or `classify`. OMP uses `@oh-my-pi/pi-ai` with the registry resolver and model headers. Older hosts lacking these capabilities can still use local rules and manual confirmation. A missing capability, unavailable model, nonterminal response or mismatched chat provider/model yields no verdict. Smart Approve never retries with another selector. Provider-internal routing cannot be independently verified.

**Migration from 2.x**. Review your model selector, especially on Pi. The old `@tiny` → `@smol` → `@default` retry chain has been retired. `rpcIdleTimeoutMs` is ignored and preserved when other settings are saved. `analysisTimeoutMs` now covers the entire review. A partial positive response never authorizes an operation.

### Migration from 3.x

Keep your configuration and grant files. Custom classifiers and judges must answer two typed choices, `risk` (low, medium, high) and `authorization` (in_scope, out_of_scope, unclear). Chat reviewers return the same fields in a JSON object. Replace the former `recommend` field. A legacy denial can still veto an operation. A legacy approval cannot authorize one.

Reviewers receive the tool, proposed operation, working directory, workspace root when available, static behavior labels, relevant write targets and context availability. Eligible conversation excerpts follow the active branch in chronological order. A recent assistant proposal can clarify a reply but cannot grant permission. Only user requests can authorize a task.

Native classifier and judge responses contain choices only. Chat can also suggest rules in interactive reviews. The plugin applies the same local risk thresholds to all three paths. It does not retry a failed review on a different backend.

For example, OMP 18.10+ can use `openrouter/openai/gpt-6-luna-decisions`. Pi requires a registered classifier model, such as `openai/gpt-6-luna` with `OPENAI_API_KEY` or OpenRouter's TypeSafe Jev classifier. Use the exact `provider/model-id` exposed by that host; Pi's current OpenRouter classifier catalog does not list the OpenAI Decisions model.

If a selected native model is unavailable, returns invalid answers, times out, or is cancelled, analysis returns no verdict; it is not silently sent through a different chat model. In interactive mode the dialog says the model has no usable verdict and the user still decides. In auto mode, a UI session asks the user; without a UI the operation is blocked. `autoFallback` no longer changes this.

OMP defaults to a 25-second model review so a missing verdict can be handled before its default 30-second `tool_call` deadline. Pi defaults to 30 seconds. If you set `analysisTimeoutMs` explicitly, keep it below the handler timeout configured in OMP (`extensionHandlers.toolCallTimeoutMs`). A value of `0` disables the plugin deadline. Provider and host limits still apply. OMP 17.3.5 added timeout pauses for host dialogs. On older releases a long wait for confirmation may time out. Model work and plugin-side queueing still count against the active handler budget. A timed-out OMP handler blocks the call.

## Features

### 1. Behavior-based detection (bash)

For simple commands, unbash provides the original word boundaries. A complete quoted here-document on a standalone `cat` is data. Pipelines, expandable here-documents and incomplete syntax retain the conservative checks.

Matches executable names, parsed arguments, and filesystem targets instead of searching arbitrary command text. Git messages, grep patterns, quoted output, and comments do not become dangerous commands merely because they contain a risk keyword.

| Command | Behavior detected | How |
|---|---|---|
| `git push origin +main` | force-push | `+`refspec, not just `--force` |
| `git push -f origin main` | force-push to protected branch | reviewed behavior (branch-aware) |
| `git branch -d feature` | branch-delete | every local delete needs review: `-d` checks the branch's configured upstream, not `HEAD`, so `-c branch.<name>.remote`/`.merge` can make it discard commits `HEAD` cannot reach |
| `git branch -D feature` | branch-delete | forced delete (`-D`, or `-d`/`--delete` with `-f`/`--force`) |
| `git branch -r -d origin/feature` | branch-delete-remote | remote-tracking refs get their own label |
| `git clean -fd` | git-clean | Recognizes `--dry-run` and `-n` in short-option groups such as `-nd`. File names after `--` and exclusion patterns do not count as flags. |
| `git reset --hard` | hard-reset | `--hard` flag |
| `git worktree remove` | worktree-remove | subcommand parsing |

Command-specific checks preserve destructive Git, container, and filesystem rules. Narrow shell-syntax checks cover fork bombs and code piped to an interpreter; `$(...)`, backtick, and process-substitution bodies are analyzed separately as executable code.

### 2. eval code analysis

The Eval gate prepares the cell once for process, host-tool and file analysis. Lezer parses JavaScript/TypeScript and Python. A small Babel helper decodes JavaScript string escapes. For supported calls such as `Bun.spawn(["pwd"])` and `subprocess.run(["pwd"])`, the analyzer passes literal argument vectors to the shell rules. A recognized vector is checked once with its original argument boundaries. Literal examples printed by `console.log` or `print` are data. Launching `echo` or `printf` still triggers subprocess review. Unknown calls keep unrelated assignments in the text scan. Parse errors and inputs over 128,000 characters fall back to text scanning.

Static analysis decides what evidence to hand the model. When a target cannot be determined statically — a computed path, an unresolved working directory, `%run`/`%load`, or dynamic MCP dispatch — the cell is still reviewed; it is not auto-approved or skipped. Without a valid model verdict, a UI session asks the user and a headless session blocks.

- **OMP helpers**: `sh()` in either kernel and JS tagged `sh` templates trigger process review. Dynamic commands and JS `%load` source files cannot reuse remembered approvals.
- **JS/Bun**: ``Bun.$`…` ``, `Bun.spawn`, `Bun.spawnSync`, `Bun.shell`, `child_process` imports, and Node `exec`/`spawn` APIs
- **Python**: `subprocess` (including `run`, `Popen`, `check_call`, and `check_output`), `asyncio.create_subprocess_*`, `os.system`/`os.popen`, `os.exec*`/`os.spawn*`, `os.fork`/`os.forkpty`, `os.posix_spawn*`, and `multiprocessing.Process` (including bare `Process` when multiprocessing is imported)
- Literal executable arguments to `os.exec*`/`os.spawn*`/`os.posix_spawn*` are parsed for launch-head and interpreter-flag checks; computed executable targets remain a static-analysis limit.
- Launch-head and interpreter-flag classification reuses the Bash command analyzer, including wrapper/quoting semantics; dangerous-argument matching remains Eval's separate joined-argument rule set.
- When code shows actual process-spawn intent, launch executables and interpreter inline flags are checked on the parsed command head, while dangerous arguments are checked across the joined argument stream: `sudo`/`doas` privilege escalation, `rm -rf` outside the project and temp/cache dirs, `chmod`/`chown` on system paths, `dd` to a device or system path, and `/etc/shadow`/`/etc/sudoers` references require your confirmation. High-risk executables (`ssh`, `curl`, …), interpreter inline flags, ordinary `chmod`/`chown`, project-scoped deletes, and `/etc/passwd` reads add reviewable behaviors instead.
- Python cells: `!cmd` and `var = !cmd` shell escapes plus `%%bash` count as spawn intent; their literal shell text (with backslash continuations folded as the runner does) goes through the same launch-head, dangerous-argument, and destructive-payload checks. `%%writefile` targets enter Eval write-path checks and its body is treated as file content, not shell text. `%cd` targets enter cwd checks in source order with `chdir`.
- `%run` and `%load` execute external file source that cannot be inspected statically; they are routed to model review instead of claiming static coverage, and no remembered decision is offered because the file can change.
- Literal `process.chdir`/`os.chdir`/`Dir.chdir`/`%cd` targets are resolved against the effective base; a target inside a sensitive system directory requires your confirmation unless the session root contains it (the legacy outside-session exception). Lexical and canonical candidates cover symlinked `~/.ssh`/`~/.gnupg`. Computed chdir targets are not resolved; relative writes after a dynamic working directory require review, and such a cell does not offer a remembered decision.
- A leading `cd <path>` inside `!cmd`/`%%bash` is resolved against the effective base cwd; sensitive targets require your confirmation. Unresolved expansion or a target that is not an existing directory leaves the shell cwd unknown and routes later relative operations to review; no remembered decision is offered. Later absolute sensitive targets are still checked.
- Destructive payloads combined with spawn intent always require your confirmation. A plain spawn such as `Bun.spawn(["ls"])` stays reviewable.
- OMP package-manager magic cells (`%pip install`, `%bun add`) count as spawn intent and stay reviewable; their package specifiers are not scanned as shell commands.
- Eval approvals can be remembered for the current session only. OMP native kernel state, output truncation, cancellation, and cell results remain with the native Eval tool.

### 3. Process-launch behavior analysis

The Bash analyzer classifies launch and flag shapes as follows:

- reviewable: high-risk executables (`osascript`, `ssh`, `scp`, `nc`/`netcat`/`ncat`, `socat`, `telnet`, `openssl`, `curl`, `wget`), interpreters used with `-c`, `-e`, `-i`, `--eval`, or `--command`, ordinary `chmod`/`chown`, and every command matched by a VS Code auto-approve deny rule;
- critical: `rm -rf` variants (including `rm -r -f` and long forms) outside the session root and temp/cache dirs, `dd` to a device or system path, `chmod`/`chown` on system paths, `sudo`/`doas`, sensitive working directories outside the session root, `mkfs`, shutdown/reboot, raw block-device writes, root deletion, fork bombs, remote fetch-and-execute, and `/etc/shadow`/`/etc/sudoers` references.

Smart Approve checks each shell segment against the negative rules from VS Code's terminal auto-approve table (MIT, see `THIRD_PARTY_NOTICES.md`). A match adds the internal behavior ID `auto-approve-denied` for review. The reviewer sees “Command matches a terminal review rule” and assesses the requested operation and its effects. A match alone neither authorizes nor blocks execution. Critical behaviors still require human confirmation. Project-scoped deletes stay reviewable; temp/cache contents and ordinary `rmdir` stay zero-interruption.

Force-push to a protected branch is reviewed by the model, distinct from these critical behaviors. Eval subprocess code (including Python `!` escapes and `%%bash`) receives static process-intent, sensitive-working-directory, and destructive-payload checks. Reviewable operations use the model: interactive mode shows the analysis and lets the user decide; auto mode applies a valid verdict to ordinary operations, always asks the user for critical ones, and blocks headless without a UI.

### 4. Protected paths and Eval file writes

`write`, `edit`, `apply_patch`, and `ast_edit` tool calls are checked against configured glob patterns:

- `.env`, `.env.*` (`.env.example` explicitly allowed)
- `**/.ssh/**`, `**/.ssh/*`, `**/.kube/config`, `**/.aws/credentials`, `**/.aws/config`
- `**/.git-credentials`, `**/.netrc`, `**/.npmrc`, `**/.pypirc`
- `**/id_rsa`, `**/id_ed25519`, `**/*.pem`, `**/*.key`, `**/*.p12`, `**/*.kdbx`
- `**/auth.json`, `**/.config/gh/hosts.yml`, `**/.config/gcloud/**`

**Review privacy.** Direct file reviews omit change bodies and conversation excerpts by default. A path-only review is advisory even in `auto` mode. Set `shareProtectedContent` to `true` only if you accept sending up to 4,000 characters of the proposed change and session excerpts. Truncated changes require a fresh human decision, as do direct edits to built-in sensitive paths, even when an older grant exists. Missing or unreadable changes cannot receive a new model approval. The plugin does not read the original file for the prompt. Bash and Eval reviews still send the command or cell, which may itself contain sensitive data. Set `llmAnalysis` to `false` for local checks and manual review.

Matching is **symlink-aware** for file paths. `apply_patch` targets are extracted from patch headers; `edit` uses the host's derived `path`/`paths`; `ast_edit` checks explicit `paths` before its staged preview.

OMP Eval's `write(path, content)` helper writes directly from the retained runtime and does not emit a `write` tool call. Smart Approve checks literal targets for `write`, `Bun.write`, `writeFile`, and `open(..., "w"/"a"/"x")`. A protected literal target goes through the same review flow as file tools: model analysis first, then the interactive dialog or a valid auto verdict. A computed target is also reviewed, not automatically allowed; headless calls without a valid verdict are blocked.
- OMP Eval's `tool.write({ path, content })` object form checks literal filesystem paths against protected-path rules. `agent://`, `xd://`, and `out://` targets are not filesystem paths; `xd://` host-tool invocations are reviewable and go through model analysis. Computed/unknown targets or unsupported object shapes are still reviewed rather than skipped. `proc://` writes are reviewed as unresolved non-file targets, except for the verified Task Group pool-cancel form.
- Eval MCP calls are reviewed before the cell runs: direct `tool.mcp__<name>(...)` (JS and Python, including a static computed member such as `tool["mcp__x"]`), `mcp.evalNamespaces` globals such as `server.method(...)`, and static `tool.write({ path: "xd://mcp__..." })` dispatches. Statically identified MCP calls go through model analysis. Without a valid verdict, a UI session asks the user and a headless session blocks. A tool or namespace member that cannot be resolved statically (`tool[name]`, `server[method]`) or a direct host bridge call (`__omp_call_tool__`, `_bridge_call`) is also routed to review; headless calls without a valid verdict are blocked.

### 5. Decision memory

The interactive dialog lists the scopes available for each operation. Eval omits permanent approval.

Within a session, prompts appear one at a time. When identical operations require human review and support remembered grants, the next request waits for the first decision before calling the model. A session or permanent grant can cover it. Allowing once, denying or cancelling leaves the next request subject to its own review. Unrelated operations can still run model analysis in parallel.

When available, OMP's native `ui.approve` handles one-time and session-only prompts. Operations that offer permanent grants keep the selector so the stored scope stays explicit. Selectors carry OMP's `approval` flag and Pi's `blockedKind` permission hint. Cancellation closes supported dialogs and discards late answers on older hosts.

| Option | Storage | Lifetime |
|---|---|---|
| Allow once | None | Current call only |
| Allow for this session | In memory | Cleared on session switch or shutdown |
| Allow this scope for the session without further review | Confirmed operation and bounds in memory | Cleared on session switch or shutdown |
| Allow these reads separately or together until your next input | Independent SSH reads and their limits in memory | Ends on new input or loss of branch continuity |
| Allow this pipeline until your next message, --tail 1–50 | One SSH log-count pipeline with the displayed limit | Ends on new input or loss of branch continuity |
| Always allow | `smart-approve-allow.json` in the active host profile | Persists across restarts |
| Deny | — | Blocks the operation |

For additional protected paths, a remembered grant covers the tool, working directory and approved path with its resolved destination. Future changes to the same file can reuse that grant even if their contents differ. Choose **Allow once** to review the next edit separately.

Bash and Eval keys include the tool, exact command or code (including Eval language), and working directory. Paths resolve relative to that directory, so the same command in a different project still triggers review. When the UI doesn't support `select`, it degrades to a simple `confirm` (two-way).

Eligible exact grants are checked after user-imposed log limits and before model analysis. Critical operations, detected destructive or remote mutations, and sensitive writes do not reuse ordinary exact grants. Operations whose actual target depends on runtime state (an unresolved working directory, a dynamically dispatched host tool, a write target that cannot be resolved statically, or `%run`/`%load` source that can change) are still reviewed but do not offer a remembered decision, and existing remembered entries do not cover them.

#### Allow similar for this session

Suppose you need the latest 20 lines from one container. **Allow this exact command for the session** covers an identical request. **Allow this scope for the session without further review** can also cover 10 lines from that container. Both choices skip model analysis and the approval prompt on a match, even with analysis off. Choose **Allow once** if the decision depends on why the command is running or what the output might contain.

Check the displayed scope before approving. A reviewer may suggest a note or search terms. **Notes cannot restrict or expand access.** Smart Approve never sends stored rules or rule IDs to the reviewer. A model response cannot select a grant. In interactive mode, you decide every uncovered request. Auto mode keeps its own policy.

The first menu shows at most five choices. **More approval options…** includes permanent exact approval, note editing and the scope option for fixed operations. Submitting **Add a note and allow this scope…** saves the session grant and allows the pending call. Cancelling denies it. The notification includes the revocation command.

#### What can change on reuse?

Ordinary scopes require one grant for the **entire operation**. The following standalone commands offer a variable argument. For SSH, put the remote command in one literal single-quoted argument. The executable, connection (including user and port), directory and other arguments stay fixed.

| Example | What the user can authorize |
|---|---|
| `ssh node-a 'docker logs --tail 20 web'` | 1–20 lines from `web` using `-n` or `--tail` before or after the container. |
| `ssh node-a 'journalctl -n 50'` | 1–50 lines using forms such as `-n 10` or `--lines=10`. |
| `curl -q --max-time 5 https://status.example.invalid/health` | 1–5 whole seconds with `--max-time` or `-m` for this URL. |
| `ssh node-a 'journalctl -u web --grep ready -n 20'` | Only the search terms you enter, with the same service and line count. |

**Choose search terms for this session…** starts with the current term only. Enter 1–16 space-separated terms including that term. Each must start with an ASCII letter and contain up to 32 ASCII letters or digits. Suggested terms are never preselected. Matching compares the complete argument, including case. It does not filter log content. These lists require an editor, stay in session memory and cannot be promoted. A command submitted for ordinary review can still disclose its search term to the reviewer.

Limits apply per call. For standalone commands, **Raise the limit and allow…** appears for an unambiguous increase on the same operation. Check the target, old and new values and storage level. If the note includes the old number, the shortcut requires an editor to update it. Confirming replaces that grant with a new ID. **Allow once** preserves the old limit. Other grants remain independent.

#### Independent SSH reads

Choose **Allow these reads separately or together until your next input** on the first two calls below. The third call then runs once, exactly as submitted, with no further model or human review. You can also grant the group first and reuse individual reads. The ordinary scope option remains under **More approval options…** in interactive mode.

```sh
ssh node-a 'docker ps'
ssh node-a 'journalctl -n 50'
ssh node-a 'docker ps; journalctl -n 10'
```

- This choice works in interactive mode and on an existing human fallback in auto mode. A model verdict never creates a grant. Both modes reuse the grant in the same UI session, project and directory, with the same reviewer selector, SSH connection arguments and tool timeout. An omitted timeout differs from zero.
- The supported reads are `docker ps`, `docker stats --no-stream NAME`, bounded `docker logs` and bounded `journalctl` as shown above. Each target and per-call limit stays bound. Use a literal single-quoted payload and separate reads with a semicolon and one space. Reads can appear in any order and repeat across calls, at most once per operation and target in a call. Output is combined and the last command's status can mask earlier failures.
- The plugin checks each source grant again before returning from its approval hook. Revoking a source during plugin review cancels that review. On OMP 19.8.16 the final check runs after the host prompt. On older hosts a revocation during that prompt is too late to recall a call. Any new input clears turn reads. The separate [task option](#task-scoped-approvals) below can keep a single raw read across specific follow-ups. The same host history and queue requirements as for pipeline ranges apply. Use `/smart-approve rules` to see the grants and `/smart-approve revoke r1` to revoke one. Turn grants cannot be promoted.
- Ordinary exact and scope grants retain their own lifetimes and never combine. A [session log limit](#session-log-limits) takes precedence over those permissions without deleting them. The check binds command arguments. It cannot detect a changed SSH alias, executable or container behind the same name.

For a single raw read such as `ssh ops@node-a.invalid 'docker logs --tail 50 web'`, the turn option lists additional outputs. Confirming that choice also permits a remote `wc -l` count or a bounded `head` or `tail` preview, optionally preceded by `grep -i WORD`. The word can vary within the syntax below. Each preview must fit within the requested source window. Standard error may contain raw logs.

You can combine these outputs once per separately approved container on the same SSH connection. For example, after confirming 50 lines for web and 20 for api, this call needs no further review.

```sh
ssh ops@node-a.invalid 'docker logs -n 10 web | wc -l; docker logs --tail 20 api | grep -i error | head -5'
```

For `--tail N` and `-n N`, extra spaces or tabs between arguments and double quotes around individual literal arguments are accepted. The gate forwards the original command unchanged. The compact spelling `docker logs --tail=N NAME` is also eligible on its own or with ` | wc -l` using the exact spacing shown and an unquoted name. It does not extend to grouped reads or previews.

This choice requires an explicit SSH login, no extra connection flags and an omitted timeout. It excludes task mode, strict log review, review-all and linked children. Session limits still apply. Existing grants keep their original scope.

仅当本轮授权明确列出可选输出时，才能对已批准的容器日志组合原文、远端计数及可选关键词过滤的限行预览。每个容器每次只能读取一次。仅批准计数不能读取原文。旧授权保持原范围。

A bounded log pipeline can also count as **one read** when you choose the same turn option. For example, approve these first two reads. The third call can reuse both grants even though neither matches the whole command.

```sh
ssh ops@node-a.invalid 'docker logs --tail 50 web | grep -i error | head -n 20'
ssh ops@node-a.invalid 'docker stats --no-stream web'
ssh ops@node-a.invalid 'docker stats --no-stream web; docker logs --tail 30 web | grep -i error | head -n 10'
```

The producer must be a supported bounded Docker log or journal read. The final stage must be `head` or `tail` with a positive count in the approved spelling (`-20` or `-n 20`). An optional `grep -i WORD` before it fixes a single ASCII alphanumeric word starting with a letter, up to 32 characters. Use exactly one space on each side of the pipe. The rule keeps a fingerprint of the filter and omits the search term from its description.

- Both counts can vary from 1 up to their respective limits **in a single grant**. The existing source aliases still apply. A smaller source window can show different lines. Standard error may contain raw logs.
- Each pipeline stays intact. When you approve a filtered pipeline directly, its filter stays fixed. Changing that filter, moving it across the SSH boundary or redirecting output requires a separate decision. A group cannot read the same source twice, even through different filters.
- The existing fixed approvals and the separate `wc -l` range keep their original meaning. Neither authorizes a new combination.

#### Task-scoped approvals

Set `"taskScopedApprovals": true` in the active profile and reload the plugin. The setting defaults to false. With it off, saved approvals can still apply across task changes, including exact matches for logs, scripts and recording starts. Enable it when task boundaries matter, and expect more prompts for those operations. Check `/smart-approve status` to see whether it is active.

**Auto mode in the main OMP UI.** With `consentReview` enabled, even an ordinary direct Bash command or Eval cell now goes through the same consent check. This can send additional commands and conversation excerpts to your configured reviewer, add latency and prompt you if the model is unavailable or authorization is unclear. Calls already under review need no second request. The task option does not extend this routing to interactive mode, tracked process input or child agents.

With decision memory on, task Auto keeps at most one explicit prohibition per tool for the current input. A retry of the same ordinary Bash or Eval call with identical arguments, directory, review settings and complete evidence stops locally. The history marks the skipped review. A new user input starts a new review even when the text is identical. This does not cache permission, skip a required confirmation, or apply to full review or preapproval rechecks.

On a main OMP agent with consent review and decision memory enabled, choose how long a supported bounded SSH log read or count pipeline may be reused. The confirmation shows the command, directory, limits and output. Approval of a count does not cover raw output. Timeouts, account and connection arguments stay bound. Each component of a combined read needs coverage.

| Choice | Before the next input | After a new input |
|---|---|---|
| Allow once | Current call only | No reuse |
| Allow these reads / this pipeline until next input | Local range check, including smaller limits | Expires |
| Preapprove this range for the session | Local range check after successful execution | One review per matching call, with no automatic renewal |

After a successful **Allow these reads separately or together** choice, a listed read can run alone even if it no longer contains a log command. Auto and interactive mode check the original sources again before dispatch. A different main agent, a new input or a revoked source prevents this reuse. A one-time choice or a favorable model response cannot create this grant.

To preapprove **before** a call, run `/smart-approve preapprove`, enter a supported example such as `ssh reader@queue.invalid 'journalctl -n 80'` in the editor and confirm the preview. This runs nothing and authorizes no pending request. This option uses the current directory and an omitted timeout. Even the first match needs review. Use `/smart-approve rules` to inspect the grant and `/smart-approve revoke r1` with the displayed ID to remove it. The grant ends with the session and cannot be promoted.

**Review cost and privacy.** Each recheck sends the command and conversation excerpts to your configured reviewer. No saved notes or IDs are sent. Long histories reuse the session excerpt index in the same request. If evidence is incomplete, an affirmative verdict alone cannot authorize reuse. A match must have an intact branch, matching delivered interactive or RPC input, an empty queue, complete evidence and an affirmative in-scope decision within risk limits. A request for confirmation still asks, and a prohibition stops the call. Rewriting or withdrawing an input cannot silently renew permission. With model review or conversation sharing disabled, preapproval is unavailable. With `llmAnalysis: "auto-only"`, preapproval is available in auto mode only. `reviewAll` and `requireTurnApprovalForLogs` disable the new options. Eval, child agents, scripts, recordings and restarts cannot use this preapproval.

- For recognized log reads, a person must approve the scope first. Ordinary saved approvals remain available for inspection and revocation but cannot silently approve a new task. In interactive mode, a single bounded SSH Docker log read can offer **Allow this log read for this task, including smaller limits** in the existing range slot. This is a raw read with no explicit timeout. It fixes the connection, container, directory and reviewer selection.
- An unambiguous, delivered reduction such as `Limit log reads to 20 lines.` can keep a single live 50-line task grant. The input must match the user message on the active branch with no pending messages. An explicit repeat such as `Continue reading the last 50 web log lines.` also keeps that grant when the container name and current limit match exactly. A repeat does not delegate access to a child. Other input ends this grant, including a formatting request. A withdrawn message does not restore a cleared grant. An explicit stop still takes precedence. Revoke a live grant via `/smart-approve revoke` with its rule ID.
- Ordinary turn permissions expire at the next input. The existing interactive task choice below a single raw read is separate from session preapproval. Only an explicitly disclosed delegation can let a linked headless child repeat the identical parent command, and it also needs its own exact permission.
- Recognized scripts, JFR starts and restarts that need review require a fresh human decision. An instruction requiring verification still blocks execution if the evidence is unavailable. Without an eligible human interface these requests stop. These checks do not verify remote content or revoke operations already dispatched.

Upgrading from 3.1 requires no rule migration. To return to the previous approval policy, disable the task option and reload. Existing rules may then apply again. Review them with `/smart-approve rules` before switching back. Session restrictions still take precedence.

**任务级授权（默认关闭）**

在当前配置文件 `smart-approve.json` 中设置 `"taskScopedApprovals": true`，重载插件后用 `/smart-approve status` 确认。升级无需迁移旧规则。关闭该选项后，旧规则可能重新生效，切换前可用 `/smart-approve rules` 检查。

开启任务授权并保留 `consentReview` 时，OMP 有界面的主代理在 Auto 模式下也会评审原本可直接通过的 Bash 命令和 Eval 代码。评审模型会收到更多操作和对话片段，等待可能变长。模型不可用或授权不明确时需要人工确认。原本就要评审的操作只评一次。跨输入预授权复核会在同一次请求中复用长历史片段索引，证据不完整时仍需确认。

开启决策记忆后，任务 Auto 在本轮输入中为每个工具最多保留一条明确禁止的判决。普通 Bash 或 Eval 操作重试时，参数、目录、评审设置和完整证据均相同才会直接拦截，历史中会说明已省去模型调用。用户再次输入相同文字也要重新评审。此机制不记忆允许判决，不省略逐次确认，也不适用于全量评审和跨输入预授权复核。

例如，首次批准通过 SSH 读取容器 `web` 的最近 50 行原始日志时，选择“本任务允许此日志读取，可继续收窄行数”。只有一条有效任务授权、宿主已交付用户消息且没有待处理输入时，才能按下表沿用。

| 后续输入 | 处理方式 |
|---|---|
| 继续看 web 的最近 50 行日志。 | 容器和当前上限一致，沿用原授权。 |
| 日志最多读取 20 行。 | 将本会话每次调用的日志总行数上限降至 20，原授权只能在新上限内使用。 |
| 不再读日志。 | 停止本会话内可识别的日志读取。 |
| 改成表格，或其他未识别的输入 | 结束原授权。撤回消息不会恢复授权。 |

在 OMP 主代理上，自动和交互模式均可对受支持的有界 SSH 日志读取、计数管道选择本轮授权。下次输入即失效。计数权限不包含原文。交互模式原有的单条任务授权仍按上表处理。

选择“本轮允许这些读取单独或组合执行”且首次执行成功后，即使拆出的单项不再含日志，自动和交互模式也会核对原授权。任何一项超出范围，整条调用重新走审批流程。更换主代理、新输入或撤销来源会阻止本轮复用。仅允许一次或模型同意都不会产生这项权限。

选择“本会话预授权此范围”后，当前调用成功才保存。本轮同范围可以直接复用。新输入先冻结原决定，此后每次匹配都要复核当前用户意图、完整上下文和风险。一次通过只放行该次调用。命令和对话片段会发送给当前评审模型，已保存的备注和规则编号不会发送。

也可先运行 `/smart-approve preapprove`，在编辑器输入受支持的示例并确认范围。预览不执行命令，限定当前目录且不带超时参数，首次使用也需要模型复核。用 `/smart-approve rules` 查看，按显示的编号执行 `/smart-approve revoke r1` 撤销。预授权只存在当前会话，不能提升为项目或全局规则。

需开启意图评审和决策记忆。全量审核或 `requireTurnApprovalForLogs` 开启时不提供新增选项。预授权还需允许当前模式使用模型和对话上下文。需审批的脚本、JFR 启动和重启仍需逐次确认。插件无法保证远端文件或容器在核验后保持不变，也无法撤回已经派发的操作。

#### Session log limits

To narrow an existing permission, start a short, plain-text user message with one of these instructions. Check `/smart-approve status` to verify the active limit.

| English | Chinese | Effect |
|---|---|---|
| Limit log reads to 20 lines. | 日志最多读取 20 行。 | Cap the sum of requested lines per Bash call. |
| No more log reads. | 不再读日志。 | Stop recognized log reads in this session. |

While Smart Approve is on, a limit applies across targets in the current session, before exact, scope, turn and automatic decisions. A 50-line range can still cover 20 lines. Exact permission for 50 never authorizes 20. Two reads of 15 lines in one call exceed a 20-line ceiling. The limit counts source lines before filtering. For example, `docker logs --tail=20 web | wc -l` fits a 20-line limit, but `docker logs --tail 21 "web" | head -5` exceeds it. Fitting the limit does not grant permission. An unknown bound on a recognized read blocks that call. This is a limit on command arguments, not a cumulative output budget.

The check runs locally and makes no model call. It reads user messages from host events and active history. Assistant and tool claims cannot change a limit. Only the strictest delivered limit survives in memory, including through clarifications and history trimming. Start a fresh session to lift it. Stored grants are unchanged. An operation already dispatched can continue.

**OMP subagents.** When the main session and its subagents share the same host artifact manager and plugin module, the main session’s log limit also applies to those subagents. An existing permanent grant cannot override it. Each read uses the tighter of the main and local ceilings. A new main-session input cancels pending child reviews, even for a clarification. An already linked child cannot keep using its old approval after the main session ends. This does not copy any permission or inspect stored artifacts. No task link is inferred from a session name, path, or message.

A standalone instruction such as `Delegate log reading only.` or `只允许子代理读取日志。` further restricts linked OMP subagents. For the rest of the session, Smart Approve rejects covered Eval calls, file edits and writes, and Bash calls outside its bounded log forms. The supported forms include simple local log reads, the SSH log-count pipeline and literal SSH batches consisting entirely of supported log reads. Filtered previews with `head` or `tail` are excluded from this delegation. Redirects, background requests, additional operations and unknown arguments fall outside this restriction’s allowed forms. The parent can still use its own permissions. Children need their own permission for each read. This instruction never grants or copies access.

Only the main session supplies this delegation restriction. It requires both instances of the plugin to be active. Tools outside plugin coverage, such as other extensions’ tools, remain outside this check. The session limit applies separately to each call across the task tree.

**For sensitive sessions**, set `"requireTurnApprovalForLogs": true` in the active profile and reload the plugin. This is optional and defaults to `false`. It suspends exact, session and permanent grants for recognized log reads, including in auto mode. Only a fresh human decision or an applicable grant from the current turn can permit those reads. No model call is made. Headless requests block. Without reliable turn history, only a one-time decision is available. Even a formatting request ends the turn. The old permissions stay on disk or in memory and remain subject to their original lifetimes.

**Coverage is limited.** Use a standalone opening instruction in a text-only message (up to 512 characters, decimal counts up to six digits). Other wording, service-specific exceptions and quoted instructions are unreliable. With the default settings an unrecognized correction can leave an old grant usable. Detection covers direct `docker logs` and `journalctl` commands in supported Bash and literal SSH forms. Opaque scripts, arbitrary SSH options, dynamic commands, inputs invisible to the host and sessions without a live task link (including separate Pi sessions) may escape this check. It does not monitor the filesystem or enforce a host-wide policy.

#### Diagnostic restrictions

Short user instructions can further restrict Bash calls before saved permissions or auto review apply. Check the active restrictions with `/smart-approve status`.

| English | 中文 | Effect |
| --- | --- | --- |
| Create the file for inspection, but do not run it. | 创建脚本供检查，但不要运行它。 | Stop recognized shell script execution. |
| Only run verified scripts. | 只执行已核验的脚本。 | Require proof that the reviewed contents will actually run. |
| Trace web for at most 5 seconds. | 追踪 web 最多 5 秒。 | Reject a longer or indeterminate JFR duration. A matching duration still needs evidence of enforcement. |
| No request bodies, local output only. | 不采集请求体，仅限本地输出。 | Require evidence about the effective recording settings and destination. |

**Current hosts cannot supply that proof.** Smart Approve stops a covered call with a missing-evidence message. It does not prompt for blind approval, run a preliminary command, rewrite the request or retry it. A path, an earlier file hash or a claim in tool output cannot bind execution to reviewed bytes. A JFR command alone cannot establish the JVM identity, effective profile, time enforcement or private output location inside a container.

These limits apply across the session and linked OMP subagents, including other files and services. The strictest delivered limit persists until a fresh session. `Investigate web.` alone leaves existing permissions unchanged. An unconditional exact permission for a script path can still run changed contents without a restriction. Avoid saving one when the contents matter.

Coverage includes common direct shell invocations, `.sh` executables, `source`, and `jcmd … JFR.start` directly or via Docker exec, including supported literal SSH payloads. The duration check recognizes one positive whole-second argument such as `duration=10s`. Use text-only messages of up to 512 characters. Other wording, computed commands, wrappers and other tools can fall outside coverage. Ambiguous shell invocations may also stop.

#### One restart

A live user instruction can limit an existing permission to one specific Docker restart. For example, the following messages refer to `ssh ops@node-a.invalid 'docker restart web'`.

| English | Chinese | Effect |
|---|---|---|
| Do not restart it. | 不要重启。 | Block recognized Docker restarts in this session, including linked OMP subagents. |
| I now authorize one restart of web as ops on node-a.invalid. | 允许 ops@node-a.invalid 重启 web 一次。 | Only the exact target and command are eligible. A saved exact permission can cover one attempt. Otherwise a person must approve once. |
| The child may perform that restart. | 允许子代理执行这次重启。 | Immediately after the preceding instruction, let a linked OMP subagent use the same single attempt as the parent. No permission is copied. |

Send the one-use and delegation instructions as separate, complete user messages. Check the current restriction with `/smart-approve status`. A fresh matching instruction can supersede an earlier stop for that target. The plugin requires matching live input, delivery and active branch history. History alone cannot restore a use. Any other new input expires unused automatic reuse. Repeats require a fresh human decision, including in auto mode. Explicit stops and mismatched targets block. No model makes these decisions. Existing permissions remain unchanged.

**When the child has no UI or saved permission**, an explicit delegation lets it request one decision in the main OMP session. The existing once-only prompt identifies the subagent request, its working directory and the full command. There is no option to save the answer. A refusal, late answer or missing parent UI stops the child. It cannot prompt a second time for the same delegation. If the parent retries after a child used the shared attempt, the parent must make a fresh decision.

Only direct recognized Docker restarts in Bash and supported literal SSH calls are covered. The one-use form requires the exact single SSH command above with the specified account, host and container, without extra steps, redirects, PTY, service or explicit background arguments. It does not cover arbitrary wrappers, scripts or other restart mechanisms. The gate spends the use at its final handoff, even if another hook later blocks or execution fails. It cannot guarantee a successful remote restart. Delegation applies to the linked OMP task tree. Any linked child can be the first to use the matching attempt. The prompt shows a simple host agent ID when available. Agent names never authorize a call. Separate processes and Pi sessions do not share this state.

#### SSH log-count pipelines

For this specific pipeline, the interactive menu offers a separate range choice.

```sh
ssh ops@node-a.invalid 'docker logs --tail 50 web | wc -l'
```

- **Allow this exact command for the session** covers only the original spelling. A fixed grant saved in 3.1 also stays fixed.
- **Allow this pipeline until your next message, --tail 1–50** lets `--tail 10` skip both the prompt and reviewer. Only the number can change. Use a positive integer of up to six digits without leading zeros.
- Requesting 51 lines, switching to `-n`, changing the SSH connection or container, or removing `wc -l` falls outside this range. **Allow once** leaves the limit unchanged.

A one-line request can reuse a range but does not offer a new 1–1 range. A larger range requires a separate explicit choice. The prompt shows the highest applicable limit, and each grant can be revoked independently.

The requested tool timeout must match exactly. Omitting it differs from explicitly passing zero. A container named `node` or `python` is eligible in the complete log-count pipeline. Running the pipeline through a launcher is ineligible.

The prompt explains when remembering decisions is disabled, the host supplies no session ID or the selection menu is missing.

Named services and requests with `pty: true`, `async: true` or a nonempty `notify` pattern cannot create or reuse a pipeline range. Existing exact and fixed grants retain their previous behavior. [Local activity history](#suggestions-from-manual-approvals) can still record the SSH username, host and operation names when the reviewer supplies a valid activity.

A host input event or delivery of a user message cancels pending Smart Approve decisions, including queued reviews and late model answers. It also clears pipeline ranges, even for a clarification. Previously saved exact and fixed grants still apply within any session log limit. Already dispatched operations may continue.

The range choice requires an observed input, a linked user message on the active branch and a host that reports an empty queue. Withdrawing an input does not restore a cleared range. The next delivered input can start a fresh range without waiting for withdrawn messages. Hosts without input events or a verifiable session index keep the existing choices. Tree navigation and compaction clear the range. Direct SDK calls can skip input events. If the host queue changes from empty to pending during review, Smart Approve discards the old answer. A pending queue suspends recognized log reads, even on a grant hit. Matched rules are checked again before Smart Approve hands control back to the host. An input invisible to both the queue and session history cannot be detected. The range cannot be promoted. Use `/smart-approve rules` to find its ID and `/smart-approve revoke r1` to revoke it. The pipe sends standard output to `wc -l`. Standard error can still contain log text. Executable names and SSH aliases can still resolve differently over time.

#### Why am I being asked again?

The dialog explains when a scope is unavailable or no grant covers the call. For example, a host supplied by a variable cannot reuse a literal SSH target’s scope. When the limit is unambiguous, the dialog can show the requested and approved values. Reviewer availability is reported separately. A confirmed scope can still match locally when model analysis is off.

For eligible read lists the prompt identifies the first read outside the current turn grants. Combining grants only works for [independent SSH reads](#independent-ssh-reads) explicitly authorized for that purpose. Keep dependent pipelines together. Other eligible workflows require an exact match, including their operators, order and arguments. A read grant never covers an added write. Smart Approve reviews the whole flagged call and never runs just the approved steps.

Auto mode checks exact grants and turn reads. Ordinary scopes and pipeline ranges require interactive mode. All scope checks need decision memory, a public session ID, a resolvable workspace and a selection UI. Only directly reviewed Bash calls qualify. Loops, redirects, heredocs, substitutions, mixed local and remote calls, unresolved directories and unsupported SSH options fall back to ordinary review. Mandatory reviews, Eval, named services, service input and protected file operations cannot use these scopes.

#### Saving a rule across sessions

Use `/smart-approve rules` to see IDs, scopes, notes, model selectors and usage since load. Related read operations appear together but retain separate grants. Use `/smart-approve revoke r1` to remove one. Switching, branching, clearing or ending the session discards its session grants.

| Level | Where it applies |
|---|---|
| Session (`r…`) | This session and effective command directory |
| Project (`p…`) | Same canonical workspace root and same relative working directory |
| Global (`g…`) | Same relative working directory in any project in the active profile |

For eligible rules, use `/smart-approve promote r1` to choose a wider scope and confirm it. For an opaque fingerprint, re-enter the command so the plugin can verify and display the target. The example is never executed or saved as command text. Keep secrets out of notes. Promotion preserves the configured selector (for example, `@tiny`) and relative directory. A grant issued in `test` cannot cover `production` or `test/child`. Edits and promotions replace the old ID. The plugin rechecks persistent grants under the writer lock before use, without rewriting the file on a hit.

**Upgrading from model-mediated rules** leaves those rules inactive. You can inspect and revoke them. Confirm a new scope at the next request to enable local reuse. Only newly confirmed command forms carry `version: 2`. Exact grants are unaffected.

#### Suggestions from manual approvals

The chat reviewer labels recurring activities such as `read-container-logs` during the existing review. Only explicit human approvals of eligible interactive Bash calls at the workspace root with a valid label count. Search-term lists are excluded. Automatic decisions, remembered matches, denials and cancellations do not count. Subdirectory rules can still be promoted manually.

Equivalent read labels such as `inspect-pipeline-job-logs` and `read-pipeline-job-logs` share counts within the same scope and reviewer. Only the local read/inspect normalization and existing legacy aliases group labels. The reviewer receives no activity history and cannot merge counters or grant permissions.

- **Project:** at least 3 approvals in 2 or more sessions in one project.
- **Global:** at least 5 approvals across 3 or more projects for the same activity, scope and model. You can still choose just this project.

Use `/smart-approve suggestions` or review the suggestion in the next matching approval menu. **Not now** snoozes it for 30 days. **Never suggest this again** suppresses it indefinitely. Saving a rule always needs confirmation and does not approve the pending command. During approval the current command supplies the form. A complete draft goes straight to confirmation after scope selection. Choose a session edit and promote it if you want different wording. From the suggestions list, enter a matching example command and a note in the editor. Check the full operation before confirming. The example is never executed. Without an editor, confirm during a matching review. History retains no command or draft.

The active profile stores confirmed notes, command fingerprints, variable constraints, any displayed Docker container or journal service name, and hashes of accepted suggestions in `smart-approve-rules.json`. A stale open dialog cannot reuse an accepted suggestion after revocation, even if the history update failed. `smart-approve-history.json` stores activity labels, executable and SSH scopes (including usernames and hosts), selectors, suppression settings and counts keyed by hashes of workspace paths and session IDs. History stays local. The display field never stores complete commands, URLs or search keywords. Use exact approval or allow once if a service name is sensitive. Turn off `rememberDecisions` to stop learning and reusing rules. Deleting history while hosts are closed clears the activity counts and suppression settings, leaving confirmed rules and accepted suggestion hashes intact.

### 6. Critical behaviors that always require your confirmation

These operations need a human decision. When `llmAnalysis` is `true` the dialog includes model advice. A headless session blocks because nobody can confirm. Bash rules apply to command text; Eval launch/payload rules apply when process-spawn intent is detected.

- Privilege escalation (`sudo`, `doas`)
- Recursive force delete (`rm -rf` variants, including `rm -r -f` and long forms) when any target is outside the session root and outside temp/cache dirs. Literal paths strictly inside the session root are reviewable; literal paths strictly inside `/tmp`, `/var/tmp`, `/var/folders`, `~/.cache`, `~/Library/Caches`, and package-manager caches stay zero-interruption. The session root itself, temp roots, globs, variables, `..` escapes, and symlinks resolving outside remain critical
- System-path `chmod` / `chown`, and `dd` to a device or system path
- Sensitive working directories outside the session root (`/etc`, `/usr`, `/var`, `/bin`, `/sbin`, `/boot`, `/Library`, `/System`, `/private`, `~/.ssh`, `~/.gnupg`)
- Delete root path (`rm -rf /`), delete home directory (`rm -rf ~`)
- Fork bombs
- Remote fetch-and-execute (`curl|sh`)
- References to `/etc/shadow` or `/etc/sudoers` (Bash always; Eval when process-spawn intent is detected), and writes to `/etc/passwd`, `/etc/shadow`, `/etc/sudoers`, `/etc/hosts` (Bash, Eval, and file tools)
- Literal file destinations of `tee`, `cp`, `mv` and `install` use the same system-file and device checks as shell output redirections. A separate redirection such as `2>/dev/null` does not replace the command's own destination.
- Writes to raw block devices (`/dev/sd*`, `/dev/nvme*`, …) through Bash, Eval, and file tools
- Disk format (`mkfs`, `dd` to block device)
- Shutdown / reboot
- eval: subprocess intent (including `!cmd` and `%%bash`) combined with a destructive payload, dangerous argument, or any behavior that requires confirmation in Bash (`sudo`, `rm -rf` outside temp, `dd ... of=...`, system-path permission changes, sensitive account-file references). High-risk executables and interpreter inline code are reviewable in Eval too
- eval: literal `chdir`/`%cd` or leading shell `cd` in `!cmd`/`%%bash` into a sensitive system directory; relative targets must also resolve outside the session root

Protected-branch force-push is reviewed by the model, not a critical behavior.

### 7. Native execution and result preservation

The host executes Bash commands and Eval cells using its own schemas, permission checks and execution lifecycle.

- **Shell path resolution** — no ENOENT from missing PATH in worker processes
- **PTY support** — interactive commands work when the native tool uses PTY
- **Env hardening** — `PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, etc.
- **Output truncation** — head/tail windows with artifact spill
- **Retained eval kernels** — code still sees persistent state, `reset` still works
- **Cross-platform** — no hardcoded binary paths

## Known boundaries (honest scope)

- Detection is static and pattern-based, not a sandbox or complete filesystem interception. Bash parses command positions and common launch wrappers (`env`, `command`, `nohup`, `timeout`, `xargs`, `find -exec`), but shell indirection (variables, aliases, scripts that construct commands) is not interpreted. Eval launch and payload checks require recognized spawn APIs or Python shell magics; `chdir`/`%cd` checks use literal targets and literal leading shell `cd` targets. Obfuscated imports, computed process names, native bindings, and alternate filesystem APIs cannot be fully classified.
- Eval checks the submitted cell, not the full retained kernel state. A helper defined in an earlier cell can call an MCP tool, bind a dynamic dispatcher, perform a process launch, or write without repeating the visible API in the current cell. `%run`/`%load` are routed to review because their source is not inspected, and no remembered decision is offered; retained-kernel state is not introspected, so this is not a sandbox.
- MCP namespace recognition depends on the live host tool inventory exposing `mcpServerName` (OMP does while connected, including when `mcp.evalNamespaces` hides the server's top-level tools). If the inventory is unavailable, direct `tool.mcp__*` still matches the MCP prefix, but a non-prefixed namespace global cannot be attributed; a dynamic `tool[...]` dispatch is still routed to review. Globals that OMP renamed on a collision (for example `github_mcp`) are not reconstructed from the server name.
- Eval MCP detection follows the submitted source text. Exotic indirection such as `globalThis["tool"]`, `getattr(tool, name)`, passing `tool` to a helper, or aliasing a namespace through another object is not classified. The gate is not a sandbox; review the cell rather than relying on a claim of complete MCP coverage.
- Proc-service cwd is inferred from literal `cd`/`chdir` input after a successful `write proc://` result. OMP reports that input was sent, not whether a conditional or failing command changed cwd; indirect changes can desynchronize the inferred path. Unknown cwd is routed to review; without a valid verdict a UI session asks the user and a headless session blocks.
- Eval code runs in a retained kernel, but the host resets the runner working directory to the session cwd before each cell, so a `chdir` does not carry into later cells. Literal `chdir`/`%cd` operations are resolved in source order for the critical-behavior check; computed targets are not resolved against the live runtime directory. Bash and Eval shell helpers use the same directory parser. A leading relative `cd` is applied once from the launch directory. Separate shell escapes start from independent bases. Same-cell dynamic `chdir` with relative writes remains review-worthy rather than statically classified. This is a gate on each submitted snippet, not live filesystem interception.
- Python `%%writefile` targets are checked, but its body is file content, not shell code. A shell `cd` target that cannot be resolved before execution (for example, a symlink created earlier in the same input) requires review rather than an automatic decision.
- Bash flags file operands for `/etc/shadow` and `/etc/sudoers` as critical, and `/etc/passwd` as reviewable. Grep/rg patterns, sed/awk programs, and Git messages/search terms count as data.
- `/tmp`, the other temporary roots, and regenerable user caches are exempt only for their contents: `rm -rf /tmp/build` is safe, `rm -rf /tmp` or `/tmp/*` is not. Relative targets are exempt only when the effective cwd is inside an exempt root and the resolved path stays there. Project-scoped deletes stay reviewable; glob and variable targets are never exempt because their expansion cannot be verified statically.
- Eval requires your confirmation for those references only when code shows spawn intent. Other system files do not all share that rule.
- OMP TUI `!`/`!!` shell commands (`user_bash`) and RPC `bash` are separate session-level execution paths, not registry `tool_call` invocations. Smart Approve covers model-facing Bash tool calls; these user-owned shell entrypoints are not gated by this extension.
- OMP proc stdin protection covers only interactive shell/Python/JavaScript services started through Smart Approve in the same workspace. When `coverage.eval` is false, only shell input is gated. Other process types, services started before the extension, and detached services after a host restart are not tracked; their stdin passes through unchanged.
- `ast_edit` path protection checks explicit paths. Directory/glob expansion is owned by OMP and is not expanded by this extension; broad scopes can include protected files. The later `xd://resolve` request does not expose its resolved target list.
- On hosts advertising `pi.supportsFinalToolCall`, a changed or missing reviewed input stops a covered call at `tool_call_final`. OMP can mask named secrets. The extension can compare only the visible inputs and does not relay confirmation or save a new grant for a masked final input. Matching arguments do not establish the identity of file contents or a remote target. On older OMP releases, use trusted extensions that leave reviewed arguments unchanged. A result check cannot undo an execution.
- Pi runs `tool_call` handlers in extension load order and mutates `event.input` in place; its Bash/Eval gates are load-order-sensitive. Load Smart Approve after extensions that rewrite Bash/Eval input; a later mutating handler can otherwise change arguments after approval.
- This extension does not shadow top-level MCP tools, `github`, `debug`, `browser`, or `computer`. It covers MCP only when reached from an Eval cell (direct `tool.mcp__*`, MCP namespace globals, static `xd://` device writes); direct calls to those tools outside Eval keep their own host approval policy. `debug` has a native approval prompt available (`tools.approval.debug: prompt`); recommend the same for any other tool you want gated natively.
- Permanent allow-list entries predate rule upgrades; an explicit human decision is honored over static analysis.

The host's built-in approval settings remain independent of Smart Approve.

## Configuration

Config lives at `~/.omp/agent/smart-approve.json` (or `~/.pi/agent/smart-approve.json` on pi-agent). OMP profiles use the injected agent directory. Pi respects `PI_CODING_AGENT_DIR`, including `--agent-dir`. When both are installed, check the active profile before upgrading. No grants or configuration are copied across hosts. All fields are optional. For example, this profile uses the current model only for automatic decisions and sends no conversation history.

```json
{
  "mode": "auto",
  "model": "@current",
  "llmAnalysis": "auto-only",
  "contextMaxChars": 0
}
```

With `reviewAll: true`, even unflagged Bash commands, Eval cells and tracked `proc://` input enter review. Direct file tools keep their own [protected-path rules](#4-protected-paths-and-eval-file-writes).

### Consent review for Bash and Eval

Direct Bash and Eval calls that reach review use the consent policy by default. The previous `experimentalBashConsent` key has no effect. To restore the legacy policy, set `"consentReview": false` and reload. Run `/smart-approve status` to check the active policy.

A request for prior confirmation needs one-time approval. Without a UI, the call stops. An explicit prohibition blocks even when `autoAskOnDeny` is `true`. Existing exact and ordinary saved scopes do not skip consent review. Explicit [task read choices](#task-scoped-approvals) have their own expiry and recheck rules. Smart Approve does not change those records. By default, unflagged calls still pass through. The task option extends consent review in the main OMP UI in auto mode. Tracked process input, direct file tools and `coverage.eval` keep their existing rules.

In auto mode, an older image, lost reference, or other older omission does not by itself prevent approval of a clear later request. For direct Bash and Eval consent reviews, these omissions are advisory only if the reviewer affirmatively returns `in_scope`. An uncertain verdict cannot automatically allow a call when evidence is incomplete. A known retained limit that does not fit in the review context requires a person.

Current unreadable input or broken ancestry, a missing input queue or session, withheld context, and an unavailable model cannot automatically allow a call. These rules do not change legacy scope validation or protected-content sharing.

In interactive mode, a low-risk, in-scope Bash read can offer current-turn approval for an unchanged, unprotected local file or eligible bounded SSH reads. Reuse starts after a successful result. For SSH, each step needs a live grant from this user turn. New input, a restrictive decision, or revocation prevents affected reuse. Redirects, writes, out-of-bounds reads and pipelines outside the explicitly displayed scope do not match these grants. Eval does not reuse these Bash grants or remember new Eval approvals under this policy.

Automatic approval requires complete user context, a verifiable session branch, and an empty input queue. On a host that cannot provide this information, Smart Approve still respects a prohibition and can ask for one-time approval. Explicit task-log continuation retains its separate bounds and revocation rules. Smart Approve cannot inspect arbitrary state from earlier Eval cells.

The official Codex Chat endpoint receives a strict JSON Schema. A malformed reply cannot authorize a call. If the request fails, the existing missing-verdict policy applies without a second unstructured request. Other Chat APIs and native decision backends retain their transport formats.

**Privacy and cost.** When model analysis runs, the configured reviewer may receive routine commands, code, tracked process input and conversation excerpts. Even a simple command can contain a secret. `shareProtectedContent: false` does not redact these inputs. More requests can increase token usage, cost and latency. Use `/smart-approve analysis off` to keep manual review without sending requests to the reviewer.

When history exceeds the budget, the existing review request can also categorize selected older excerpts. There is no background review or extra model request for this index. Smart Approve retains the host's original user wording, not a generated summary. The index stays in memory for the session and is not a complete record of consent.

Omit `protectedPaths` to keep the [built-in protections](#4-protected-paths-and-eval-file-writes). A valid array replaces the entire list. An empty list turns off configurable matches, while system-sensitive writes still require confirmation.

If the profile cannot be read or a setting fails validation, the extension disables model review and decision memory until you fix the file and reload. Check `/smart-approve status` for the file and invalid field names. A malformed path list retains the built-in patterns plus valid positive additions. Unknown keys are preserved.

The legacy `coverage.hub` key is ignored. `autoFallback` is a legacy key: it is accepted and preserved for compatibility, but it no longer affects decisions. Without a usable model verdict, a UI session asks the user and a headless session blocks. Check the model selector and protected-file review settings when upgrading from 2.x.

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Master switch. `false` bypasses all gates. Use `/smart-approve off` or `on` for this session. Add `--persist` to change the default |
| `mode` | `"interactive"` | `"interactive"` (model recommendation + dialog) or `"auto"` (valid model verdict decides ordinary operations; critical operations always ask). Switchable at runtime via `/smart-approve` |
| `taskScopedApprovals` | `false` | [Task-scoped approvals](#task-scoped-approvals) for bounded reads, fresh decisions for reviewed scripts, recording starts and restarts, and consent checks on ordinary Bash/Eval calls in the main OMP UI in auto mode. |
| `requireTurnApprovalForLogs` | `false` | Require a human decision in the current turn for [recognized log reads](#session-log-limits). Applies in both modes. |
| `relayManualApproval` | `false` | [Forward one matching manual confirmation](#upgrading-from-4x) to an OMP mode prompt when supported. |
| `reviewAll` | `false` | Force every covered Bash/Eval/proc call with a subject through the review flow even when static analysis flags nothing. Static behaviors remain evidence; critical operations still require human confirmation; grants and confirmed scopes still apply. Combine with `mode`, `llmAnalysis`, and `autoInHeadless`; set `rememberDecisions` to `false` if remembered approvals should not skip the model |
| `consentReview` | `true` | Use the consent policy for direct Bash and Eval reviews. Set to `false` to restore the legacy policy. Reload after a change. |
| `autoBlockRisk` | `"high"` | Auto mode: risk at or above this level cannot auto-approve (`"high"` or `"medium"`). High risk with a complete, non-vetoed verdict goes to a person when a UI is available. |
| `autoAskOnDeny` | `false` | Auto mode: ask the operator when a valid model verdict would block and a UI is available. Model allows and headless decisions are unchanged |
| `autoInHeadless` | `false` | Auto mode in headless/subagent sessions: a valid model verdict may decide ordinary operations. With no valid verdict, or for a critical operation, the operation is blocked |
| `coverage.eval` | `true` | Enable Eval analysis when the host exposes an Eval tool |
| `protectedPaths` | Built-in list | Glob patterns checked for write/edit/apply_patch/ast_edit and literal Eval helper writes. A match enters the normal review flow; system-sensitive files/devices always require your confirmation even when empty |
| `llmAnalysis` | `true` | `true` includes advice for human decisions. `"auto-only"` consults a model only when it can decide. `false` keeps all review local. A missing verdict still requires confirmation or blocks without a UI |
| `rememberDecisions` | `true` | Whether to offer remember options in the dialog |
| `shareProtectedContent` | `false` | Share proposed edits and allow history excerpts. Required for new automatic approvals of direct protected writes |
| `contextMaxChars` | `3000` | Total history budget. User text takes priority over assistant references. Zero skips history. Older omissions can be advisory for direct auto-mode consent reviews, subject to the safeguards above. Clearing the view or compacting history does not establish permission. |
| `analysisTimeoutMs` | OMP `25000`, Pi `30000` | Total review budget, including lookup and authentication. `0` disables the plugin timeout. |
| `model` | `@tiny` | OMP role, exact `provider/model-id`, or `@current`. Pi requires an exact ID or `@current`. |

## Allow-list (decision memory)

Permanent grants live in `smart-approve-allow.json` in the active agent directory. Version 2 Bash entries hash exact command text. Older normalized Bash grants remain on disk but require fresh approval because they lost whitespace. Ordinary file grants remain valid. For a symlink or a symlinked parent, a grant includes the requested absolute path and its resolved destination. A legacy grant that only identifies the alias must be renewed. Eval session grants also include the resolved paths of literal writes.

For reviewed direct writes and literal Eval writes, Smart Approve checks the destination again before accepting a new model or human approval. If it changed while the request was pending, the operation stops without saving a grant. This check covers path changes visible to the plugin. It cannot make a subsequent host write atomic or detect a file replaced at the same path.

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

Session grants expire on shutdown or session switch (new, fork, resume). Switching sessions also cancels pending approvals and resets the session pause. To revoke a permanent grant, edit or delete `smart-approve-allow.json`. Running sessions read the file again on the next check. Separate session grants remain valid until the session ends. If a multi-file review relies on a grant that disappears while approval is pending, submit the operation again.

An unreadable or invalid grant file supplies no approvals. Smart Approve leaves it untouched. If saving a permanent approval fails, the operation is allowed once and the UI shows a warning. All targets of one decision are saved together.

Configuration and grant updates use a temporary `.lock` file next to the destination. If a crash leaves one behind and saves keep failing, close all hosts using that profile before removing the stale lock. Keep the original JSON file.

## Extension API surface used

| API | Purpose |
|---|---|
| `pi.getAllTools()` | Runtime capability discovery from `session_start`; action methods are unavailable during factory loading |
| `ctx.modelRegistry.complete()` / `completeSimple()` | Tool-free Pi / OMP chat review |
| `ctx.modelRegistry.classify()` | Pi classifier lookup, credentials, and typed classification |
| `@oh-my-pi/pi-ai.createNativeJudge()` | OMP native judgment transport, loaded only when supported |
| `pi.on("tool_call", handler)` | Native Bash and Eval, protected paths and tracked proc input |
| `pi.supportsFinalToolCall` / `tool_call_final` | Recheck effective input and commit once before execution on supporting hosts |
| `ctx.getApprovalMode()` | Report the effective mode on demand |
| `tool_approval_requested` / `tool_approval_resolved` | Associate a host decision with the matching approval ID |
| `ctx.getPendingToolApprovals()` / `ctx.resolveToolApproval()` | Check the live request and optionally forward a manual answer once |
| `pi.on("tool_result", handler)` | Match pending approvals to successful results and track OMP services |
| `pi.on("session_start" / "session_switch" / "session_shutdown")` | Session grants, cancellation and status |
| `pi.registerCommand("smart-approve", …)` | Mode, model, analysis, status and argument completion |
| `ctx.hasUI` | Detect headless/subagent context |
| `ctx.sessionManager.getBranch()` / `getEntries()` | Gather session context for LLM review |
| `ctx.ui.setStatus / notify / confirm / select / approve` | Status, notifications, dialogs |
| `return { block: true, reason }` | Block contract for `tool_call` handlers |

## Project layout

Start in `src/index.ts` for registration, capability selection and session lifecycle.
Tests live beside the production modules and run with `bun test src`. See [CONTRIBUTING.md](CONTRIBUTING.md) for build instructions and test boundaries.

| Directory | Responsibility |
|---|---|
| `src/analysis/shell` | Shell words, Git arguments, cwd and command risk rules |
| `src/analysis/eval` | Source masking, kernel directives, process calls, MCP and file targets |
| `src/analysis/paths.ts` and `write-scope.ts` | Protected paths, symlink resolution and write destination checks |
| `src/tools` | Review native tool events and track proc services |
| `src/approval` | Approval flow, policy, user choices and remembered grants |
| `src/models` | Model selection, request deadlines, host adapters and response validation |
| `src/runtime` | Host profile, session lifetimes, slash command, mode state and logging |

### Runtime artifacts

```
~/.omp/agent/smart-approve.json          — config (mode changes and explicit --persist requests)
~/.omp/agent/smart-approve-allow.json    — permanent allow-list (auto-maintained)
~/.omp/agent/smart-approve-rules.json    — project and global semantic rules
~/.omp/agent/smart-approve-history.json  — manual approval counts and suggestion choices
~/.omp/agent/logs/smart-approve.log            — diagnostic log
```

## License

MIT
