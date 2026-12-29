# Coverage and boundaries

**English** | [简体中文](coverage.zh-CN.md)

[Smart Approve](../README.md)

Smart Approve checks selected tool calls. It is not a sandbox or complete filesystem interceptor. The host's own permissions remain in effect, and a Smart Approve decision cannot override a native denial.

- [Covered tools](#covered-tools)
- [Bash](#bash)
- [Eval](#eval)
- [Protected paths](#protected-paths)
- [Interactive services](#interactive-services)
- [Critical operations](#critical-operations)
- [Host boundaries and final checks](#host-boundaries-and-final-checks)
- [OMP manual approval relay](#omp-manual-approval-relay)

## Covered tools

| Tool | Coverage |
| --- | --- |
| `bash` | Native Bash on OMP and Pi, checked at `tool_call`. |
| `eval` | Native Eval when available, checked for process launches, host-tool calls and file writes. |
| `write`, `edit`, `apply_patch`, `ast_edit` | Target matching at `tool_call`. System-sensitive targets and path-only reviews require confirmation. |
| `write proc://<name>` | OMP stdin for tracked interactive services. Shell input is gated; Python and JavaScript input are gated when Eval coverage is enabled. |

By default, unflagged calls pass without a prompt. In auto mode, [task-scoped approvals](tasks.md) with `consentReview` also check intent for ordinary direct Bash and Eval calls in the main OMP UI.

`reviewAll: true` sends every covered Bash, Eval and proc call with a subject through review, even if static analysis flags nothing. Static behaviors remain evidence. Critical operations still require confirmation, and existing grants or confirmed scopes still apply. See [configuration](configuration.md) for fields.

A new grant requires a successful `tool_result` matching the original call and input. A missing call ID or result, failure, or changed input leaves the grant unsaved. Concurrent calls can therefore prompt separately. See [grants](grants.md).

## Bash

The analyzer checks executable names, parsed arguments and filesystem targets. It does not treat risk keywords in Git messages, grep patterns, quoted output or comments as commands. For simple commands, `unbash` preserves original word boundaries.

A complete quoted here-document on a standalone `cat` is data. Pipelines, expandable here-documents and incomplete syntax retain conservative checks. Command substitutions, backticks and process substitutions are analyzed separately as executable code.

| Example | Detected behavior |
| --- | --- |
| `git push origin +main` | Force-push, including a `+` refspec. |
| `git push -f origin main` | Force-push, with protected-branch awareness. |
| `git branch -d feature` | Local branch deletion. Its configured upstream, not `HEAD`, determines whether Git accepts `-d`; `-c branch.<name>.remote` or `.merge` can change that test. |
| `git branch -D feature` | Forced local branch deletion, also detected with `-d` or `--delete` plus `-f` or `--force`. |
| `git branch -r -d origin/feature` | Remote-tracking branch deletion, with a separate label. |
| `git clean -fd` | Git clean. `--dry-run` and grouped short options such as `-nd` are recognized. File names after `--` and exclusion patterns are not flags. |
| `git reset --hard` | Hard reset. |
| `git worktree remove` | Worktree removal. |

Command-specific rules also cover destructive container and filesystem operations. High-risk executables such as `osascript`, `ssh`, `scp`, `nc`, `netcat`, `ncat`, `socat`, `telnet`, `openssl`, `curl` and `wget` are reviewable. So are interpreter inline flags such as `-c`, `-e`, `-i`, `--eval` and `--command`, and ordinary `chmod` or `chown`.

The analyzer checks each shell segment against [VS Code terminal review rules](../THIRD_PARTY_NOTICES.md). A match adds `auto-approve-denied` and shows “Command matches a terminal review rule”. A match alone neither authorizes nor blocks execution.

The analyzer recognizes common wrappers such as `env`, `command`, `nohup`, `timeout`, `xargs` and `find -exec`. It does not interpret shell variables, aliases or scripts that construct commands. It cannot classify every indirect operation.

Bash treats file operands for `/etc/shadow` and `/etc/sudoers` as critical and `/etc/passwd` reads as reviewable. Grep or rg patterns, sed or awk programs, and Git messages or search terms are data.

## Eval

Eval checks the submitted cell for process launches, host-tool calls and file writes. JavaScript/TypeScript and Python use Lezer parsing, with a Babel helper for JavaScript string escapes. Parse errors and inputs over 128,000 characters fall back to text scanning.

Literal argument vectors, such as `Bun.spawn(["pwd"])` and `subprocess.run(["pwd"])`, retain their argument boundaries for shell analysis. Literal examples passed to `console.log` or `print` are data, but launching `echo` or `printf` is process intent. Unknown calls retain unrelated assignments in the text scan.

Recognized process intent includes:

- OMP `sh()` in either kernel and JavaScript tagged `sh` templates.
- ``Bun.$`…` ``, `Bun.spawn`, `Bun.spawnSync`, `Bun.shell`, `child_process` imports and Node `exec` or `spawn` APIs.
- Python `subprocess` calls such as `Popen`, `run`, `check_call` and `check_output`, plus `asyncio.create_subprocess_*`.
- `os.system`, `os.popen`, `os.exec*`, `os.spawn*`, `os.fork`, `os.forkpty`, `os.posix_spawn*` and `multiprocessing.Process`. Bare `Process` also counts with a multiprocessing import.
- Python `!cmd`, `var = !cmd` and `%%bash`; shell continuations are folded as in the runner. OMP `%pip install` and `%bun add` also count as process intent, but package specifiers are not scanned as shell commands.

Launch-head and interpreter-flag checks reuse the Bash analyzer, including wrapper and quoting rules. Eval checks dangerous arguments separately across the joined argument stream. Literal executable arguments to `os.exec*`, `os.spawn*` and `os.posix_spawn*` receive launch-head checks; computed executables remain a limit.

A plain process launch such as `Bun.spawn(["ls"])` is reviewable. Process intent combined with a destructive payload or critical arguments requires confirmation. High-risk executables, interpreter inline code, ordinary permission changes, project-scoped deletes and `/etc/passwd` reads are reviewable.

### Working directories and external source

Literal `process.chdir`, `os.chdir`, `Dir.chdir` and `%cd` targets are resolved in source order. Sensitive directories outside the session root require confirmation. Lexical and canonical candidates cover symlinked `~/.ssh` and `~/.gnupg`.

A leading `cd <path>` in `!cmd` or `%%bash` is resolved from that shell's effective base. A leading relative `cd` is applied once; separate shell escapes have independent bases. Sensitive targets require confirmation.

Computed directory changes are not resolved against the live runtime. An unresolved shell expansion or a target that is not an existing directory leaves the shell cwd unknown. Later relative operations require review, and no remembered decision is offered. Later absolute sensitive targets are still checked. A target created earlier in the same input, such as a new symlink, can also be unresolved.

The host resets the runner cwd to the session cwd before each cell. A `chdir` does not carry into later cells. Same-cell dynamic `chdir` followed by a relative write remains reviewable rather than statically classified.

`%run` and `%load` require review because the plugin does not inspect the external source. They cannot reuse a remembered approval. The same applies to dynamic `sh()` commands.

Default [consent review](review.md#consent-review) does not save new Eval approvals. Where the legacy policy offers a grant, it lasts at most one session.

### MCP and host-tool calls

Eval reviews direct `tool.mcp__<name>(...)` calls in JavaScript and Python, including static members such as `tool["mcp__x"]`. It also reviews `mcp.evalNamespaces` globals such as `server.method(...)` and static `tool.write({ path: "xd://mcp__..." })` dispatches.

Dynamic members such as `tool[name]` or `server[method]`, and direct bridges such as `__omp_call_tool__` or `_bridge_call`, go to review. Without a valid verdict, a UI session asks the user and a headless session blocks.

Namespace recognition depends on the live tool inventory exposing `mcpServerName`. OMP does this while connected, including when `mcp.evalNamespaces` hides top-level tools. Without inventory, the `tool.mcp__*` prefix still matches, but a non-prefixed namespace cannot be attributed. Names OMP changed due to collisions, such as `github_mcp`, are not reconstructed.

Detection follows the submitted source. It does not classify every indirection, such as `globalThis["tool"]`, `getattr(tool, name)`, passing `tool` to a helper, or aliasing a namespace through another object. A helper defined in an earlier retained cell can launch a process, write, or call MCP without repeating that API in the submitted cell. Kernel state is not introspected.

Obfuscated imports, computed process names, native bindings and alternate filesystem APIs also limit static coverage. Review the cell rather than treating the gate as a sandbox. Native Eval retains responsibility for kernel state, cancellation, truncation and results.

## Protected paths

Direct `write`, `edit`, `apply_patch` and `ast_edit` calls are checked against configured glob patterns. Built-in patterns include:

- `.env` and `.env.*`, with `.env.example` explicitly allowed.
- `**/.ssh/**`, `**/.ssh/*`, `**/.kube/config`, `**/.aws/credentials` and `**/.aws/config`.
- `**/.git-credentials`, `**/.netrc`, `**/.npmrc` and `**/.pypirc`.
- `**/id_rsa`, `**/id_ed25519`, `**/*.pem`, `**/*.key`, `**/*.p12` and `**/*.kdbx`.
- `**/auth.json`, `**/.config/gh/hosts.yml` and `**/.config/gcloud/**`.

Matching is symlink-aware. `apply_patch` extracts targets from patch headers; `edit` uses the host-derived `path` or `paths`. `ast_edit` checks explicit `paths` before its staged preview. OMP expands directories and globs, not Smart Approve, so a broad `ast_edit` scope can include protected files. The later `xd://resolve` request does not expose its resolved targets.

Direct writes to built-in sensitive paths require fresh confirmation, even with an older grant or an empty `protectedPaths` list. Additional protected paths can receive a [path grant](grants.md#exact-grants-and-storage).

### Sharing proposed changes

Direct file reviews omit change bodies and conversation excerpts by default. A path-only review is advisory, even in auto mode. Set `shareProtectedContent: true` only if you accept sending up to 4,000 characters of the proposed change and session excerpts. A complete ordinary protected edit can then receive automatic approval.

Truncated changes require a fresh human decision. Missing or unreadable changes cannot receive a new model approval. The plugin does not read the original file for the prompt. Bash commands and Eval cells can themselves contain sensitive data. See [review and privacy](review.md) and [configuration](configuration.md), including `llmAnalysis: false` for local checks and manual review.

### Eval file writes

OMP Eval `write(path, content)` writes from the retained runtime without a separate `write` tool call. The Eval gate checks literal targets for `write`, `Bun.write`, `writeFile` and `open(..., "w"/"a"/"x")`. Protected literal targets enter the same review flow as direct file tools. Computed targets are reviewed, not automatically allowed; without a valid verdict a headless session blocks.

`%%writefile` targets are checked, but the body is file content, not shell code. `tool.write({ path, content })` checks literal filesystem paths. `agent://`, `xd://` and `out://` are not filesystem paths; `xd://` host-tool calls are reviewable. Computed or unknown targets and unsupported object shapes are reviewed. `proc://` writes are reviewed as unresolved non-file targets, except for the verified Task Group pool-cancel form.

## Interactive services

OMP proc stdin protection covers interactive shell, Python and JavaScript services started through Smart Approve in the same workspace. With `coverage.eval: false`, only shell input is gated. Other process types, services started before the extension, and detached services after a host restart are not tracked. Their stdin passes through unchanged.

The service cwd is inferred from literal `cd` or `chdir` input after a successful `write proc://` result. OMP reports that input was sent, not whether a conditional or failing command changed the cwd. Indirect changes can desynchronize the inferred path. Unknown cwd goes to review; without a valid verdict a UI session asks the user and a headless session blocks.

## Critical operations

Neither auto mode nor an old grant can approve a critical operation. With `llmAnalysis: true`, the reviewer can advise you. Without a UI, the plugin blocks the call before it contacts the model.

- Privilege escalation with `sudo` or `doas`.
- Recursive force deletion outside the session root and temp/cache contents, including `rm -rf`, `rm -r -f` and long forms. Deleting `/` or `~` is critical.
- System-path `chmod` or `chown`, `dd` to a device or system path, writes to raw devices such as `/dev/sd*` and `/dev/nvme*`, and disk formatting such as `mkfs`.
- Sensitive working directories outside the session root: `/etc`, `/usr`, `/var`, `/bin`, `/sbin`, `/boot`, `/Library`, `/System`, `/private`, `~/.ssh` and `~/.gnupg`.
- Fork bombs, remote fetch-and-execute such as `curl|sh`, and shutdown or reboot.
- References to `/etc/shadow` or `/etc/sudoers` in Bash, or in Eval with process intent. Writes to `/etc/passwd`, `/etc/shadow`, `/etc/sudoers` or `/etc/hosts` are critical in Bash, Eval and file tools.
- Eval process intent combined with a destructive payload, dangerous argument or other behavior requiring Bash confirmation. Literal `chdir` or `%cd`, and leading shell `cd` in `!cmd` or `%%bash`, also require confirmation for sensitive directories outside the session root.

Literal destinations of `tee`, `cp`, `mv` and `install` receive the same system-file and device checks as shell output redirections. A separate redirection such as `2>/dev/null` does not replace the command's own destination.

Literal recursive force deletes strictly inside the session root are reviewable. Literal paths strictly inside `/tmp`, `/var/tmp`, `/var/folders`, `~/.cache`, `~/Library/Caches` and package-manager caches need no prompt for this behavior. Ordinary `rmdir` also stays zero-interruption.

The session root itself, temporary roots, globs, variables, `..` escapes and symlinks that resolve outside remain critical. For example, the exemption covers `rm -rf /tmp/build`, not `rm -rf /tmp` or `rm -rf /tmp/*`.

A relative path qualifies only if the effective working directory is inside an exempt root and the resolved path stays there.

A force-push to `main`, `master`, `production`, `prod`, `release` or `trunk` triggers review, not mandatory confirmation. The special account-file rules do not apply to every system file.

## Host boundaries and final checks

Both hosts execute native Bash and Eval. They retain their schemas, permissions, shell lookup, PTY support, output truncation, artifact storage, persistent kernels and `reset`. OMP policies such as `bash.patterns` still apply.

The host also controls environment settings such as `PAGER=cat` and `GIT_TERMINAL_PROMPT=0`. OMP 19.8.16 exposes `timeout`, `pty`, `notify`, `name` and `ready`. It can move work to the background. Other hosts can expose `async`.

OMP TUI `!` and `!!` commands (`user_bash`) and RPC `bash` are user-owned session entrypoints, not model-facing registry `tool_call` calls. This extension does not gate them. It also does not shadow top-level MCP tools, `github`, `debug`, `browser` or `computer`. Direct calls retain host approval policies. For example, `tools.approval.debug: prompt` enables the native debug prompt.

On hosts with `pi.supportsFinalToolCall`, changed or missing input stops a covered call at `tool_call_final`. OMP can mask named secrets. The plugin compares only visible input.

Masked final arguments prevent reuse of saved grants, manual relay and new grants. Matching arguments do not establish file contents or remote identity. A result check cannot undo execution.

OMP 19.8.16 also stops an unflagged call before dispatch if a user message arrives, active history diverges or input is queued. Submit a fresh call after the change. The final check makes no model request and opens no dialog.

Pi runs `tool_call` handlers in extension load order and mutates `event.input` in place. Load Smart Approve after extensions that rewrite Bash or Eval input. A later handler can otherwise change arguments after approval. On older OMP releases, use trusted extensions that leave reviewed arguments unchanged.

Approval dialogs show terminal controls, Unicode bidi controls and Unicode line separators as visible escapes. A leading `│` marks each continuation line. Execution and grant matching use the original input.

## OMP manual approval relay

Smart Approve and OMP normally ask independently. To let one fresh human confirmation satisfy the same OMP mode prompt, add this to the active `smart-approve.json` and reload the plugin:

```json
{ "relayManualApproval": true }
```

For example, a direct Bash command confirmed in Smart Approve can satisfy an OMP `always-ask` prompt with **once**. This works for a fresh manual answer in either plugin mode. It never grants an OMP session exception. A model verdict, existing grant or unflagged command leaves the OMP prompt intact.

The relay requires OMP's final check, a UI and one matching live, unmasked, mode-triggered request. It covers direct Bash commands and Eval cells, including code and optional language, in the main session. Extra options such as a working directory or service name keep the host prompt.

Nested calls, files, user and tool policies, restricted folders, provider checks and ambiguous requests remain with OMP. Set `relayManualApproval` to `false` to keep both prompts. See [configuration](configuration.md) for the field.
