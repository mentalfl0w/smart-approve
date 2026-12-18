# smart-approve

Smart Approve reviews risky tool calls in **oh-my-pi (OMP)** and **Pi**. Routine calls pass through without a prompt. Interactive mode asks you to decide unless a confirmed grant applies. Auto mode can use a model verdict for ordinary flagged operations. Critical operations require human approval.

## Quick start

This guide covers **Smart Approve 3.0**. To install the latest published version, run `omp plugin install smart-approve` for OMP or `pi install npm:smart-approve` for Pi. To use the code in this repository, [build the checkout](CONTRIBUTING.md) and load `dist/index.js` in your host. Restart your host after installation.

1. Run `/smart-approve status` to check which tools are covered and where the active profile lives.
2. OMP uses `@tiny` by default. On Pi, use `/smart-approve model @current` to opt into the current session model, or `/smart-approve model provider/model-id` for a specific reviewer. The plugin never silently switches providers.
3. Pick the amount of model assistance you want. Leave the default for advice in interactive reviews, or choose one of the options below.

| Goal | Command | What happens |
|---|---|---|
| Keep all reviews local | `/smart-approve analysis off` | Flagged calls need human approval. No review prompts go to a model. |
| Spend only on automatic decisions | `/smart-approve analysis auto-only` | Human decisions skip the model. Use `/smart-approve auto` to allow eligible automatic decisions. |
| Include model advice in manual reviews | `/smart-approve analysis on` | Restores the default. Critical operations still need human approval. |

**`analysis off` keeps the gate active. `/smart-approve off` pauses all protections in the session.** Model requests may include the full command or Eval cell and conversation excerpts. See [review privacy](#4-protected-paths-and-eval-file-writes) before choosing a reviewer.

## Coverage

Covered execution surfaces:

| Tool | Mechanism | Dangerous-op handling |
|---|---|---|
| `bash` | OMP: same-name wrapper with native schema; Pi: `tool_call` gate | command analysis + model review + user decision or valid auto verdict |
| `eval` | OMP: same-name wrapper with native schema; Pi: `tool_call` gate when present | static subprocess, host-tool invocation, and protected-file-write analysis + model review |
| `write` / `edit` / `apply_patch` / `ast_edit` | `tool_call` target matching | system-sensitive targets and path-only reviews require your confirmation |
| `write proc://<name>` (OMP) | `tool_call` check for tracked interactive services | shell input always gated; Python/JavaScript also gated when Eval coverage is enabled; reviewed by the same flow |

Operations with nothing flagged for review pass through with **zero interruption**. OMP's same-name Bash/Eval wrappers analyze the effective parameters and delegate to the native tools, so native background, PTY, service, kernel, cancellation, and result behavior stays intact.

Pi keeps its native tools and runs the same authorization pipeline from `tool_call`. Load Smart Approve after extensions that rewrite Bash/Eval inputs. Protected paths and OMP proc stdin also use `tool_call`, subject to the host's event-handler limits.

In OMP, Bash's native schema carries `async`, `pty`, `name`, and `ready`; Smart Approve does not rebuild or filter those fields.

## How it works

1. The tool gate checks the effective input. Unflagged calls pass through. Eligible operations can reuse an explicit human grant, including for critical operations.
2. For a new critical operation, only a person can approve it. A headless session blocks it before calling the model.
3. For other flagged operations, the shared approval flow applies the mode and UI rules below. Missing evidence or a failed model call cannot produce a new automatic approval.
4. OMP wrappers delegate approved calls to the native implementation. Pi resumes execution after the hook returns.

## Modes and runtime switching

An automatic verdict can decide a call only when the review starts and finishes in `auto`. Interactive mode can reuse a confirmed [semantic rule](#allow-similar-for-this-session) after a low-risk chat review. Changing modes cancels pending reviews, including open approval dialogs. Retry the operation under the new mode.

| Mode | Dangerous operations |
|---|---|
| `interactive` (default) | You decide unless an exact grant applies or a low-risk chat review matches confirmed rules. A missing verdict requires a human decision. |
| `auto` | A valid model verdict decides ordinary flagged operations by default. Set `autoAskOnDeny: true` to ask you when it would block. Critical operations and missing verdicts still ask when a UI is available |

For direct writes to protected files, a path alone cannot authorize a change. An existing human grant still applies. Otherwise the default is to ask you or block without a UI. [Sharing the proposed change](#4-protected-paths-and-eval-file-writes) makes ordinary protected writes eligible for automatic decisions.

Recursive deletes outside the session root and outside temp/cache directories, privilege escalation, sensitive working directories, writes to system-sensitive files/devices, system-path permission changes, and `/etc/shadow`/`/etc/sudoers` references in Bash commands or spawned Eval arguments require human authorization in every mode. Only an explicit exact grant can satisfy that requirement without a new prompt. Other flagged calls such as ordinary `curl` requests follow the mode policy above.

Headless/subagent sessions cannot use semantic rules. After exact grants are checked, interactive mode blocks flagged operations without a UI. Auto mode requires `autoInHeadless` and a valid verdict for ordinary calls. Unapproved critical operations always block without a UI.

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

Run `/smart-approve status` to find the active configuration file, model selector, conversation limit (`contextMaxChars`) and protected-file sharing setting (`shareProtectedContent`). Checking status makes no model request. If the host lacks an OMP role resolver, status explains how to change `@tiny`. Interactive sessions also show this hint on startup when review and model analysis are enabled. If the host lacks a model registry or cannot resolve the configured role, Smart Approve skips conversation collection and follows the missing-verdict policy.

The coverage line reports `proc-input=tracked` for shell/Python/JavaScript, `shell-only` when Eval coverage is disabled, and `false` when the host exposes no tracked `write proc://` path.

The current mode is shown as a persistent status-bar chip, or `off` while disabled. The command writes only the changed keys back to `smart-approve.json` — every other user-edited field is preserved.

Auto-mode decision rules:

- Automatic approval requires both a recognized `risk` below the configured threshold and an affirmative `recommend`. `recommend: "deny"` blocks; `risk` at or above `autoBlockRisk` blocks; `risk=high` but `recommend=allow` blocks (the stricter signal wins — command text is untrusted input).
- To keep automatic approvals but review denials, set `"mode": "auto"` and `"autoAskOnDeny": true` in `smart-approve.json`. The dialog shows the existing verdict and operation, and offers the usual approval choices. Eligible decisions you choose to remember still apply to the same operation; this setting does not broaden them. Without a UI, a model-based denial still blocks.
- No valid verdict (model chain failure, invalid answer, timeout, cancellation, or `llmAnalysis: false`): with a UI the user is asked; without a UI the operation is blocked. There is no regex fallback and no automatic allow.
- Automatic model approvals are **not** written to the allow-list. Only decisions the operator chooses to remember are saved.
- Force-push to `main`/`master`/`production`/`prod`/`release`/`trunk` is a reviewed behavior, not a silent regex block. Critical behaviors always require the user's confirmation.

See the [project layout](#project-layout) and [contributor guide](CONTRIBUTING.md) for the code behind these steps.

## Model risk analysis in 3.0

Set `"llmAnalysis": "auto-only"` to skip advisory calls. Interactive reviews, path-only file reviews and critical operations then go straight to a person, without collecting conversation excerpts. Ordinary auto reviews still use the model and the same risk threshold. A headless session still needs `autoInHeadless` enabled to use any model verdict.

When enabled for an operation, the extension sends a single review prompt without tools through the host SDK. The plugin creates no RPC child. The host provider still controls network access, credentials and internal routing.

| Selector | Resolution |
|---|---|
| `@current` | Use the live model object, including any single upstream pin. Missing, virtual or ambiguous selections produce no verdict. |
| `provider/model-id` | Look up the exact registered classifier, judge or chat model. |
| `@tiny` (default) and other OMP roles | Use `ctx.models.resolve`. OMP applies the configured role preferences. On Pi, choose `@current` or an exact ID explicitly. |

Pi uses `ctx.modelRegistry.complete` or `classify`. OMP uses `@oh-my-pi/pi-ai` with the registry resolver and model headers. Older hosts lacking these capabilities can still use local rules and manual confirmation. A missing capability, unavailable model, nonterminal response or mismatched chat provider/model yields no verdict. Smart Approve never retries with another selector. Provider-internal routing cannot be independently verified.

**Migration from 2.x**. Review your model selector, especially on Pi. The old `@tiny` → `@smol` → `@default` retry chain has been retired. `rpcIdleTimeoutMs` is ignored and preserved when other settings are saved. `analysisTimeoutMs` now covers the entire review. A partial positive response never authorizes an operation.

Native classifier and judge APIs receive the configured conversation excerpts, detected behavior labels and review subject as untrusted evidence. They return typed choices for risk (`low`/`medium`/`high`) and recommendation (`allow`/`deny`); auto mode passes valid results through `AutoDecisionPolicy`. Native results do not include chat summaries or details.

For example, OMP 18.10+ can use `openrouter/openai/gpt-6-luna-decisions`. Pi requires a registered classifier model, such as `openai/gpt-6-luna` with `OPENAI_API_KEY` or OpenRouter's TypeSafe Jev classifier. Use the exact `provider/model-id` exposed by that host; Pi's current OpenRouter classifier catalog does not list the OpenAI Decisions model.

If a selected native model is unavailable, returns invalid answers, times out, or is cancelled, analysis returns no verdict; it is not silently sent through a different chat model. In interactive mode the dialog says the model has no usable verdict and the user still decides. In auto mode, a UI session asks the user; without a UI the operation is blocked. `autoFallback` no longer changes this.

OMP defaults to a 25-second model review so a missing verdict can be handled before its default 30-second `tool_call` deadline. Pi defaults to 30 seconds. If you set `analysisTimeoutMs` explicitly, keep it below the handler timeout configured in OMP (`extensionHandlers.toolCallTimeoutMs`). A value of `0` disables the plugin deadline. Provider and host limits still apply.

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

Smart Approve checks each shell segment against the negative rules from VS Code's terminal auto-approve table (MIT, see `THIRD_PARTY_NOTICES.md`). A match adds `auto-approve-denied` for review. Critical behaviors still require human confirmation. Project-scoped deletes stay reviewable; temp/cache contents and ordinary `rmdir` stay zero-interruption.

Force-push to a protected branch is reviewed by the model, distinct from these critical behaviors. Eval subprocess code (including Python `!` escapes and `%%bash`) receives static process-intent, sensitive-working-directory, and destructive-payload checks. Reviewable operations use the model: interactive mode shows the analysis and lets the user decide; auto mode applies a valid verdict to ordinary operations, always asks the user for critical ones, and blocks headless without a UI.

### 4. Protected paths and Eval file writes

`write`, `edit`, `apply_patch`, and `ast_edit` tool calls are checked against configured glob patterns:

- `.env`, `.env.*` (`.env.example` explicitly allowed)
- `**/.ssh/**`, `**/.ssh/*`, `**/.kube/config`, `**/.aws/credentials`, `**/.aws/config`
- `**/.git-credentials`, `**/.netrc`, `**/.npmrc`, `**/.pypirc`
- `**/id_rsa`, `**/id_ed25519`, `**/*.pem`, `**/*.key`, `**/*.p12`, `**/*.kdbx`
- `**/auth.json`, `**/.config/gh/hosts.yml`, `**/.config/gcloud/**`

**Review privacy in 3.0.** For direct file tools, the reviewer receives the tool name, flagged paths and risk labels by default. A path-only review is advisory even in `auto` mode. Without a UI, an unapproved path-only write blocks before contacting the model. Set `shareProtectedContent` to `true` only if you accept sending up to 4,000 characters of the proposed change and session excerpts to your reviewer. This also enables automatic decisions on ordinary protected writes when a change is available. Missing or unreadable changes still require confirmation. The plugin does not read the original file for the prompt. Bash and Eval reviews still send the command or cell, which may itself contain sensitive data. Set `llmAnalysis` to `false` for local checks and manual review.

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
| Allow by this rule for the session | Editable rule in memory | Cleared on session switch or shutdown |
| Always allow | `smart-approve-allow.json` in the active host profile | Persists across restarts |
| Deny | — | Blocks the operation |

For direct file tools, a remembered grant covers the tool, working directory and approved path with its resolved destination. Future changes to the same file can reuse that grant even if their contents differ. Choose **Allow once** to review the next edit separately.

Bash and Eval keys include the tool, exact command or code (including Eval language), and working directory. Paths resolve relative to that directory, so the same command in a different project still triggers review. When the UI doesn't support `select`, it degrades to a simple `confirm` (two-way).

Exact grants are checked before model analysis and apply to every flagged operation, including critical ones: an explicit human choice is never overridden by static analysis. Operations whose actual target depends on runtime state (an unresolved working directory, a dynamically dispatched host tool, a write target that cannot be resolved statically, or `%run`/`%load` source that can change) are still reviewed but do not offer a remembered decision, and existing remembered entries do not cover them.

#### Allow similar for this session

Choose **Allow this exact command for the session** to skip the reviewer on an identical call. Choose **Allow by this rule for the session** to reuse a displayed range with a fresh chat review. For example, approving 20 lines from one container can cover 10 lines from that same container. The saved rule notification includes its revocation command.

The first menu offers at most five choices. **More approval options…** includes permanent exact approval, editing and any secondary actions. For commands with fixed arguments, the rule option lives there too. Such rules can participate in eligible workflows. Submitting an edit approves the call and saves the session rule. Cancelling denies the call. Keep secrets out of the one-line description (300 characters maximum). It goes to the reviewer on eligible calls.

The candidate rules and per-step ID lists share a 4,096-character JSON budget. Smart Approve reserves space for each step before filling the remaining space with recent rules. Only complete rules sent for that review can authorize it. Omitted rules stay available through `/smart-approve rules`.

Only **interactive** mode uses semantic rules. On a later call, the chat reviewer must return low risk, recommend approval and identify a confirmed rule that covers the requested effects. Missing, uncertain or inconsistent answers return to you. Auto uses its existing risk policy and receives neither rule candidates nor activity history. No second model call is required.

The program checks the executable, operation order and shell operators. SSH scopes include the literal destination, optional `-p` and `-l` arguments and the remote programs. For example, `ssh admin@server01 'docker ps; journalctl -n 50'` can use a matching workflow rule or separate Docker and journalctl rules for that connection. Swapping those IDs fails. Only flat lists separated by semicolons or newlines can combine independent grants. Pipelines and conditional operations require a single matching workflow rule.

The reviewer checks arguments, intent, individual steps and **combined effects**. It must identify every step in order, including repeats. A whole workflow match requires the same ID for every step. Separate permissions to read and send data do not by themselves grant permission to send what was read.

The model can misinterpret arguments or be influenced by untrusted content, even when the executable matches. SSH aliases and executable names can resolve differently over time. Use narrow rules and keep exact approval for sensitive work. Switching, branching, clearing or ending a session discards its session rules. Project and global rules remain until revoked.

This feature needs a public session ID, decision memory, a chat reviewer and a UI with selection. Hosts without an editor can accept a suggested rule. Only directly reviewed Bash calls qualify. Loops, redirects, heredocs, substitutions, mixed local and remote calls, unresolved directories and unsupported SSH options fall back to ordinary review. Mandatory reviews, Eval, named services, service input and protected file operations cannot use semantic rules.

#### What can change on reuse?

Rule text describes the task. Smart Approve derives the allowed changes from the command you confirm. Each operation must match one complete approved form. The program filters the rule IDs for **each step** before review and checks the returned IDs again. Two commands running Docker on the same host can therefore have different eligible IDs.

| Example | Changes offered for that form |
|---|---|
| `ssh node-a 'docker logs --tail 20 web'` | 1–20 lines per step. The container stays fixed. Accepts `-n` or `--tail` before or after the container. |
| `ssh node-a 'journalctl -n 50'` | 1–50 lines per step, using `-n 10` or `--lines=10`, for example. |
| `curl -q --max-time 5 https://status.example.invalid/health` | 1–5 whole seconds per step using `--max-time` or `-m`. The URL stays fixed. |
| `ssh node-a 'journalctl -u web --grep ready -n 20'` | Any one ASCII keyword starting with a letter, followed by up to 31 letters or digits. Service and line count stay fixed. The reviewer judges relevance. |

Only these narrow argument layouts support variable values. Other eligible commands keep their arguments fixed. A workflow saved as a unit keeps all arguments fixed if several positions could vary. Repeated flags, additional options, changed targets and unsupported spellings cannot borrow a different form. Each repeated step has its own limit. There is no cumulative quota. Use exact approval if allowing a different keyword or a smaller number could disclose sensitive data.

**Raise the limit and allow…** appears for one unambiguous numeric increase on the same operation. Check the old and new limits, target and storage level before confirming. If the text contains the old number, revise it first in the editor. Without an editor this shortcut is unavailable in that case. Check written-out limits yourself. The replacement has a fresh ID. **Allow once** leaves the old limit intact.

Changing the target, fixed arguments or action requires a separate grant. Existing multi-operation grants remain usable and revocable as a unit. They cannot be extended. Other grants remain valid until revoked, including broader grants at other levels.

#### Related rules

Similar read permissions appear together in `/smart-approve rules`. Each rule goes to the reviewer separately and keeps its own ID, text and revocation command. An identical rule saved again in the same scope reuses its ID.

A static local preamble such as `set -eo pipefail; echo 'Status';` remains visible in the workflow. For a flat list, the reviewer may use the first substantive step’s ID for those labels and settings only if they add no other effects. A standalone `set` grant cannot cover a workflow.

#### Saving a rule across sessions

Use `/smart-approve rules` to see each rule's ID, scope, reviewer, match count and last use. These statistics cover the current plugin instance and reset on reload. A match revalidates the grant under the writer lock without rewriting the grant file. `/smart-approve promote r1` works without waiting for a suggestion. Choose the scope, review the text and confirm. This replaces the original rule. Use the new ID for edits and revocation.

| Level | Where it applies |
|---|---|
| Session (`r…`) | This session and effective command directory |
| Project (`p…`) | Same canonical workspace root and same relative working directory |
| Global (`g…`) | Same relative working directory in any project in the active profile |

Promotion retains the configured model selector, command structure and workspace-relative directory. A rule saved in `test` cannot match in `production` or even `test/child`. A leading `cd dir && …` can qualify. Later directory changes cannot. Edits and promotions use fresh IDs. The program rechecks the effective directory and every matched grant after review. A concurrent edit or revocation invalidates the pending match. Older development rules missing a directory binding or command forms remain visible for revocation and require fresh authorization. Exact grants are unaffected.

#### Suggestions from manual approvals

The chat reviewer labels recurring activities such as `read-container-logs` during the existing review. Only explicit human approvals of eligible interactive Bash calls at the workspace root with a valid label count. Automatic decisions, remembered matches, denials and cancellations do not count. Subdirectory rules can still be promoted manually.

Equivalent read labels such as `inspect-pipeline-job-logs` and `read-pipeline-job-logs` share counts within the same scope and reviewer. Only the local read/inspect normalization and existing legacy aliases group labels. The reviewer receives no activity history and cannot merge counters or grant permissions.

- **Project:** at least 3 approvals in 2 or more sessions in one project.
- **Global:** at least 5 approvals across 3 or more projects for the same activity, scope and model. You can still choose just this project.

Use `/smart-approve suggestions` or review the suggestion in the next matching approval menu. **Not now** snoozes it for 30 days. **Never suggest this again** suppresses it indefinitely. Saving a rule always needs confirmation and does not approve the pending command. During approval the current command supplies the form. A complete draft goes straight to confirmation after scope selection. Choose a session edit and promote it if you want different wording. From the suggestions list, enter a matching example command and rule text in the editor. The example is never executed. Without an editor, confirm during a matching review. History retains no command or draft.

The active profile stores confirmed rule text, command fingerprints, variable constraints, any displayed Docker container or journal service name, and hashes of accepted suggestions in `smart-approve-rules.json`. A stale open dialog cannot reuse an accepted suggestion after revocation, even if the history update failed. `smart-approve-history.json` stores activity labels, executable and SSH scopes (including usernames and hosts), selectors, suppression settings and counts keyed by hashes of workspace paths and session IDs. History stays local. The display field never stores complete commands, URLs or search keywords. Use exact approval or allow once if a service name is sensitive. Turn off `rememberDecisions` to stop learning and reusing rules. Deleting history while hosts are closed clears the activity counts and suppression settings, leaving confirmed rules and accepted suggestion hashes intact.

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

The extension never executes shell commands or Eval cells itself. OMP's same-name wrappers use `ctx.invokeTool()` to call the native tool and return its result unchanged. Pi keeps the native tool registered; after the `tool_call` gate allows the operation, the host executes it normally.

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
- OMP's protected-path and proc-stdin guards still run on `tool_call` events; a later extension that rewrites those inputs can change them after Smart Approve's check. Load Smart Approve after any extension that rewrites file or proc inputs. The OMP Bash/Eval wrappers recheck the effective final parameters after tool-call handlers.
- Pi runs `tool_call` handlers in extension load order and mutates `event.input` in place; its Bash/Eval gates are load-order-sensitive. Load Smart Approve after extensions that rewrite Bash/Eval input; a later mutating handler can otherwise change arguments after approval.
- OMP `ctx.invokeTool()` exists only when a same-name native built-in is available. If a host advertises the wrapper but does not provide that public delegate, Smart Approve returns a delegation error rather than using a non-native execution fallback.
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

Omit `protectedPaths` to keep the [built-in protections](#4-protected-paths-and-eval-file-writes). A valid array replaces the entire list. An empty list turns off configurable matches, while system-sensitive writes still require confirmation.

If the profile cannot be read or a setting fails validation, the extension disables model review and decision memory until you fix the file and reload. Check `/smart-approve status` for the file and invalid field names. A malformed path list retains the built-in patterns plus valid positive additions. Unknown keys are preserved.

The legacy `coverage.hub` key is ignored. `autoFallback` is a legacy key: it is accepted and preserved for compatibility, but it no longer affects decisions. Without a usable model verdict, a UI session asks the user and a headless session blocks. Check the model selector and protected-file review settings when upgrading from 2.x.

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Master switch. `false` bypasses all gates. Use `/smart-approve off` or `on` for this session. Add `--persist` to change the default |
| `mode` | `"interactive"` | `"interactive"` (model recommendation + dialog) or `"auto"` (valid model verdict decides ordinary operations; critical operations always ask). Switchable at runtime via `/smart-approve` |
| `autoBlockRisk` | `"high"` | Auto mode: a valid model verdict with risk at or above this level blocks (`"high"` or `"medium"`) |
| `autoAskOnDeny` | `false` | Auto mode: ask the operator when a valid model verdict would block and a UI is available. Model allows and headless decisions are unchanged |
| `autoInHeadless` | `false` | Auto mode in headless/subagent sessions: a valid model verdict may decide ordinary operations. With no valid verdict, or for a critical operation, the operation is blocked |
| `coverage.eval` | `true` | Enable Eval analysis when the host exposes an Eval tool |
| `protectedPaths` | Built-in list | Glob patterns checked for write/edit/apply_patch/ast_edit and literal Eval helper writes. A match enters the normal review flow; system-sensitive files/devices always require your confirmation even when empty |
| `llmAnalysis` | `true` | `true` includes advice for human decisions. `"auto-only"` consults a model only when it can decide. `false` keeps all review local. A missing verdict still requires confirmation or blocks without a UI |
| `rememberDecisions` | `true` | Whether to offer remember options in the dialog |
| `shareProtectedContent` | `false` | Share proposed edits and allow history excerpts. Required for new automatic approvals of direct protected writes |
| `contextMaxChars` | `3000` | Total conversation excerpt budget across the original task and recent assistant messages. Zero skips history for all reviews |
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
| `pi.registerTool({ name, parameters, execute })` | OMP same-name Bash/Eval wrappers, registered after runtime initialization and using native schemas |
| `pi.getAllTools()` | Runtime capability discovery from `session_start`; action methods are unavailable during factory loading |
| `pi.zod` | Injected zod module for tool parameter schemas |
| `ctx.invokeTool(params, opts)` | OMP same-name native delegation; keeps native Bash/Eval results and lifecycle |
| `ctx.modelRegistry.complete()` / `completeSimple()` | Tool-free Pi / OMP chat review |
| `ctx.modelRegistry.classify()` | Pi classifier lookup, credentials, and typed classification |
| `@oh-my-pi/pi-ai.createNativeJudge()` | OMP native judgment transport, loaded only when supported |
| `pi.on("tool_call", handler)` | Pi Bash/Eval gates; OMP protected-path/proc-input checks and final input rewrites for native wrappers |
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
| `src/tools` | Route host calls, delegate approved operations, track proc services |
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
