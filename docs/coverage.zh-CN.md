# 覆盖范围与边界

[English](coverage.md) | **简体中文**

[Smart Approve](../README.zh-CN.md)

Smart Approve 会检查部分工具调用。它不是沙箱，也不能拦截所有文件系统操作。宿主自身的权限仍然生效，Smart Approve 的决策不能覆盖宿主的拒绝决定。

- [覆盖的工具](#覆盖的工具)
- [Bash](#bash)
- [Eval](#eval)
- [受保护路径](#受保护路径)
- [交互式服务](#交互式服务)
- [关键操作](#关键操作)
- [宿主边界与最终检查](#宿主边界与最终检查)
- [OMP 人工确认转发](#omp-人工确认转发)

## 覆盖的工具

| 工具 | 覆盖范围 |
| --- | --- |
| `bash` | OMP 和 Pi 的原生 Bash，在 `tool_call` 阶段检查。 |
| `eval` | 可用时检查原生 Eval 的进程启动、宿主工具调用和文件写入。 |
| `write`, `edit`, `apply_patch`, `ast_edit` | 在 `tool_call` 阶段匹配目标。系统敏感目标和仅路径评审需要确认。 |
| `write proc://<name>` | 向 OMP 跟踪的交互式服务写入标准输入。Shell 输入受检查；启用 Eval 覆盖时，Python 和 JavaScript 输入也受检查。 |

默认情况下，未标记的调用直接通过。如果同时开启 `consentReview` 和[任务级授权](tasks.zh-CN.md)，OMP 主界面中的自动模式还会对常规的直接 Bash 和 Eval 调用做意图评审。

`reviewAll: true` 会将每个具有评审对象、且在覆盖范围内的 Bash、Eval 和 proc 调用送去评审，即使静态分析未标记任何内容也是如此。静态分析识别出的行为仍会作为证据。关键操作仍需确认，已有授权或已确认的范围也仍然适用。字段说明见[配置](configuration.zh-CN.md)。

保存新授权需要成功的 `tool_result`，且其调用和输入必须与原始调用匹配。缺少调用 ID 或结果、调用失败或输入发生变化，都会导致授权不被保存。因此，并发调用可能分别触发提示。详见[授权](grants.zh-CN.md)。

## Bash

分析器会检查可执行文件名、解析后的参数和文件系统目标。它不会将 Git 消息、grep 模式、带引号的输出或注释中的风险关键词视为命令。对于简单命令，`unbash` 会保留原始词边界。

独立 `cat` 命令中完整且带引号的 here-document 被视为数据。管道、可展开的 here-document 和不完整语法仍会接受保守检查。命令替换、反引号和进程替换会作为可执行代码单独分析。

| 示例 | 检测到的行为 |
| --- | --- |
| `git push origin +main` | 强制推送，包括带 `+` 的 refspec。 |
| `git push -f origin main` | 强制推送，并识别受保护分支。 |
| `git branch -d feature` | 删除本地分支。Git 是否接受 `-d` 取决于该分支配置的上游，而非 `HEAD`；`-c branch.<name>.remote` 或 `.merge` 可以改变这一判断。 |
| `git branch -D feature` | 强制删除本地分支；`-d` 或 `--delete` 与 `-f` 或 `--force` 组合也会被检测到。 |
| `git branch -r -d origin/feature` | 删除远程跟踪分支，使用单独的标签。 |
| `git clean -fd` | Git clean。可识别 `--dry-run` 及 `-nd` 等组合短选项。`--` 之后的文件名和排除模式不被视为标志。 |
| `git reset --hard` | 硬重置。 |
| `git worktree remove` | 移除工作树。 |

针对特定命令的规则还覆盖破坏性的容器和文件系统操作。`osascript`、`ssh`、`scp`、`nc`、`netcat`、`ncat`、`socat`、`telnet`、`openssl`、`curl` 和 `wget` 等高风险可执行程序会进入评审。`-c`、`-e`、`-i`、`--eval` 和 `--command` 等解释器内联代码标志，以及普通的 `chmod` 或 `chown` 操作，也会进入评审。

分析器会依据 [VS Code 终端评审规则](../THIRD_PARTY_NOTICES.md)检查每个 shell 片段。匹配时会添加 `auto-approve-denied`，并显示 “Command matches a terminal review rule”。仅有匹配结果既不授权执行，也不阻止执行。

分析器可识别 `env`、`command`、`nohup`、`timeout`、`xargs` 和 `find -exec` 等常见包装器。它不会解释 shell 变量、别名或构造命令的脚本，也无法识别所有间接操作。

在 Bash 中，对 `/etc/shadow` 和 `/etc/sudoers` 的文件操作数引用视为关键操作，读取 `/etc/passwd` 则进入评审。Grep 或 rg 的模式、sed 或 awk 的程序，以及 Git 消息或搜索词都视为数据。

## Eval

Eval 会检查提交的单元格是否启动进程、调用宿主工具或写入文件。JavaScript/TypeScript 和 Python 使用 Lezer 解析，JavaScript 字符串转义则借助 Babel 辅助处理。解析出错或输入超过 128,000 个字符时，会退回文本扫描。

`Bun.spawn(["pwd"])` 和 `subprocess.run(["pwd"])` 等字面量参数向量会保留参数边界，以供 shell 分析。传给 `console.log` 或 `print` 的字面量示例是数据，但启动 `echo` 或 `printf` 属于进程意图。对于未知调用，文本扫描仍会保留无关的赋值语句。

可识别的进程意图包括：

- 两种内核中的 OMP `sh()` 和 JavaScript 带标签的 `sh` 模板。
- ``Bun.$`…` ``、`Bun.spawn`、`Bun.spawnSync`、`Bun.shell`、`child_process` 导入以及 Node 的 `exec` 或 `spawn` API。
- Python 的 `subprocess` 调用，例如 `Popen`、`run`、`check_call` 和 `check_output`，以及 `asyncio.create_subprocess_*`。
- `os.system`、`os.popen`、`os.exec*`、`os.spawn*`、`os.fork`、`os.forkpty`、`os.posix_spawn*` 和 `multiprocessing.Process`。导入 multiprocessing 后，单独的 `Process` 也计入。
- Python 的 `!cmd`、`var = !cmd` 和 `%%bash`；shell 续行按运行器的方式合并。OMP 的 `%pip install` 和 `%bun add` 也计为进程意图，但包说明符不会作为 shell 命令扫描。

启动命令头部和解释器标志检查复用 Bash 分析器，包括包装器和引号规则。Eval 还会对合并后的参数流单独检查危险参数。传给 `os.exec*`、`os.spawn*` 和 `os.posix_spawn*` 的字面量可执行程序参数会接受启动命令头部检查；动态计算的可执行程序仍是覆盖限制。

`Bun.spawn(["ls"])` 这样的普通进程启动会进入评审。进程意图与破坏性载荷或关键参数同时出现时需要确认。高风险可执行程序、解释器内联代码、普通权限更改、项目范围内的删除以及读取 `/etc/passwd` 都会进入评审。

### 工作目录与外部源码

字面量 `process.chdir`、`os.chdir`、`Dir.chdir` 和 `%cd` 目标按源码顺序解析。会话根目录之外的敏感目录需要确认。词法路径和规范化路径候选值均会纳入检查，以覆盖通过符号链接指向的 `~/.ssh` 和 `~/.gnupg`。

`!cmd` 或 `%%bash` 开头的 `cd <path>` 相对于该 shell 的有效基准目录解析。开头的相对 `cd` 只应用一次；各个 shell 转义拥有独立的基准目录。敏感目标需要确认。

动态计算的目录切换不会相对于实时运行环境解析。无法解析的 shell 展开，或并非现有目录的目标，会使 shell 的当前工作目录未知。此后的相对路径操作需要评审，且不会提供已记住的决策。此后的绝对敏感目标仍会接受检查。同一输入中先前创建的目标，例如新符号链接，也可能无法解析。

宿主会在每个单元格执行前，将运行器的当前工作目录重置为会话的当前工作目录。`chdir` 不会延续到后续单元格。同一单元格内动态 `chdir` 后接相对路径写入时，操作仍会进入评审，而不是由静态分析分类。

`%run` 和 `%load` 需要评审，因为插件不会检查外部源码；它们不能复用已记住的审批。动态 `sh()` 命令同样如此。

默认的[意图评审](review.zh-CN.md#意图评审)不会保存新的 Eval 审批。如果旧版策略提供授权，其有效期最长为一个会话。

### MCP 与宿主工具调用

Eval 会评审 JavaScript 和 Python 中直接调用的 `tool.mcp__<name>(...)`，包括 `tool["mcp__x"]` 这样的静态成员。它还会评审 `mcp.evalNamespaces` 的全局对象，例如 `server.method(...)`，以及静态的 `tool.write({ path: "xd://mcp__..." })` 分派调用。

`tool[name]` 或 `server[method]` 等动态成员，以及 `__omp_call_tool__` 或 `_bridge_call` 等直接桥接调用，都会进入评审。没有有效决策时，有 UI 的会话会询问用户，无界面会话则会阻止调用。

命名空间识别依赖实时工具清单暴露 `mcpServerName`。OMP 在连接期间会提供该信息，即使 `mcp.evalNamespaces` 隐藏了顶层工具也一样。没有清单时，仍可匹配 `tool.mcp__*` 前缀，但无法确定无前缀命名空间的归属。OMP 因名称冲突而更改的名称（如 `github_mcp`）不会被还原。

检测以提交的源码为准。它无法识别所有间接调用，例如 `globalThis["tool"]`、`getattr(tool, name)`、将 `tool` 传给辅助函数，或通过另一个对象为命名空间创建别名。此前保留的单元格中定义的辅助函数，可能在提交的单元格未再次出现相关 API 的情况下启动进程、写入文件或调用 MCP。插件不会内省内核状态。

混淆导入、动态计算的进程名、原生绑定和替代文件系统 API 同样限制静态覆盖范围。应当评审单元格，而不是把检查机制当作沙箱。原生 Eval 仍负责内核状态、取消、截断和结果。

## 受保护路径

直接调用 `write`、`edit`、`apply_patch` 和 `ast_edit` 时，会根据配置的 glob 模式检查目标。内置模式包括：

- `.env` 和 `.env.*`，其中明确允许 `.env.example`。
- `**/.ssh/**`、`**/.ssh/*`、`**/.kube/config`、`**/.aws/credentials` 和 `**/.aws/config`。
- `**/.git-credentials`、`**/.netrc`、`**/.npmrc` 和 `**/.pypirc`。
- `**/id_rsa`、`**/id_ed25519`、`**/*.pem`、`**/*.key`、`**/*.p12` 和 `**/*.kdbx`。
- `**/auth.json`、`**/.config/gh/hosts.yml` 和 `**/.config/gcloud/**`。

匹配会考虑符号链接。`apply_patch` 从补丁头提取目标；`edit` 使用宿主派生的 `path` 或 `paths`。`ast_edit` 在暂存预览之前检查显式指定的 `paths`。目录和 glob 由 OMP 展开，而非由 Smart Approve 展开，因此宽泛的 `ast_edit` 范围可能包含受保护文件。后续 `xd://resolve` 请求不会暴露解析后的目标。

直接写入内置敏感路径需要重新确认，即使存在旧授权或 `protectedPaths` 列表为空也一样。额外配置的受保护路径可以获得[路径授权](grants.zh-CN.md#精确授权与存储)。

### 分享拟议更改

直接文件评审默认省略更改内容和会话摘录。仅路径评审即使在自动模式下也只提供建议。只有在接受发送最多 4,000 个字符的拟议更改及会话摘录时，才应设置 `shareProtectedContent: true`。这样，完整的普通受保护文件编辑便可以获得自动批准。

被截断的更改需要重新由人工决策。缺失或无法读取的更改不能获得新的模型批准。插件不会为提示读取原始文件。Bash 命令和 Eval 单元格本身也可能包含敏感数据。详见[评审与隐私](review.zh-CN.md)和[配置](configuration.zh-CN.md)，其中包括用于本地检查和人工评审的 `llmAnalysis: false`。

### Eval 文件写入

OMP Eval 的 `write(path, content)` 从保留的运行环境写入，不会产生单独的 `write` 工具调用。Eval 检查机制会检查 `write`、`Bun.write`、`writeFile` 和 `open(..., "w"/"a"/"x")` 的字面量目标。受保护的字面量目标进入与直接文件工具相同的评审流程。动态计算的目标会进入评审，不会自动放行；没有有效决策时，无界面会话会阻止调用。

`%%writefile` 的目标会接受检查，但其正文是文件内容，不是 shell 代码。`tool.write({ path, content })` 会检查字面量文件系统路径。`agent://`、`xd://` 和 `out://` 不是文件系统路径；`xd://` 宿主工具调用会进入评审。动态计算或未知的目标以及不支持的对象结构都会进入评审。`proc://` 写入会作为未解析的非文件目标进入评审，但经过验证的 Task Group 池取消形式除外。

## 交互式服务

OMP proc 标准输入保护覆盖通过 Smart Approve 在同一工作区启动的交互式 shell、Python 和 JavaScript 服务。设置 `coverage.eval: false` 后，只有 shell 输入受检查。其他进程类型、扩展启动前已启动的服务，以及宿主重启后脱离管理的服务都不受跟踪，其标准输入会原样通过。

成功收到 `write proc://` 结果后，插件会根据字面量 `cd` 或 `chdir` 输入推断服务的当前工作目录。OMP 只报告输入已发送，不报告条件命令或失败命令是否改变了当前工作目录。间接更改可能使推断路径与实际路径不一致。当前工作目录未知时会进入评审；没有有效决策时，有 UI 的会话会询问用户，无界面会话则会阻止调用。

## 关键操作

自动模式和旧授权都不能批准关键操作。设置 `llmAnalysis: true` 时，评审模型可以提供建议。没有 UI 时，插件会在联系模型之前阻止调用。

- 使用 `sudo` 或 `doas` 提权。
- 在会话根目录以及临时目录或缓存内容之外递归强制删除，包括 `rm -rf`、`rm -r -f` 和长选项形式。删除 `/` 或 `~` 属于关键操作。
- 对系统路径执行 `chmod` 或 `chown`，使用 `dd` 写入设备或系统路径，写入 `/dev/sd*` 和 `/dev/nvme*` 等原始设备，以及使用 `mkfs` 等工具格式化磁盘。
- 会话根目录之外的敏感工作目录：`/etc`、`/usr`、`/var`、`/bin`、`/sbin`、`/boot`、`/Library`、`/System`、`/private`、`~/.ssh` 和 `~/.gnupg`。
- Fork 炸弹、`curl|sh` 等远程获取后执行，以及关机或重启。
- Bash 中引用 `/etc/shadow` 或 `/etc/sudoers`，或 Eval 中同时存在进程意图与此类引用。在 Bash、Eval 和文件工具中，写入 `/etc/passwd`、`/etc/shadow`、`/etc/sudoers` 或 `/etc/hosts` 都属于关键操作。
- Eval 进程意图与破坏性载荷、危险参数或其他需要 Bash 确认的行为同时出现。对于会话根目录之外的敏感目录，字面量 `chdir` 或 `%cd`，以及 `!cmd` 或 `%%bash` 开头的 shell `cd` 也需要确认。

`tee`、`cp`、`mv` 和 `install` 的字面量目标会接受与 shell 输出重定向相同的系统文件和设备检查。`2>/dev/null` 等单独的重定向不会取代命令自身的目标。

严格位于会话根目录内的字面量路径递归强制删除会进入评审。严格位于 `/tmp`、`/var/tmp`、`/var/folders`、`~/.cache`、`~/Library/Caches` 和包管理器缓存内部的字面量路径，不会仅因这种行为触发提示。普通 `rmdir` 也保持无中断。

会话根目录本身、临时根目录、glob、变量、通过 `..` 越界的路径，以及解析后指向外部的符号链接，仍属于关键操作。例如，豁免覆盖 `rm -rf /tmp/build`，但不覆盖 `rm -rf /tmp` 或 `rm -rf /tmp/*`。

相对路径只有在有效工作目录位于豁免根目录内，且解析后的路径仍位于该目录内时才符合条件。

向 `main`、`master`、`production`、`prod`、`release` 或 `trunk` 强制推送会触发评审，而非强制确认。特殊账户文件规则并不适用于每个系统文件。

## 宿主边界与最终检查

两个宿主都执行原生 Bash 和 Eval，并保留各自的模式、权限、shell 查找、PTY 支持、输出截断、产物存储、持久内核和 `reset`。`bash.patterns` 等 OMP 策略仍然适用。

宿主还控制 `PAGER=cat` 和 `GIT_TERMINAL_PROMPT=0` 等环境设置。OMP 19.8.16 暴露 `timeout`、`pty`、`notify`、`name` 和 `ready`，并可将工作转入后台。其他宿主可以暴露 `async`。

OMP TUI 的 `!` 和 `!!` 命令（`user_bash`）以及 RPC `bash` 是用户拥有的会话入口，不是面向模型的注册表 `tool_call` 调用。本扩展不检查这些入口，也不覆盖顶层 MCP 工具、`github`、`debug`、`browser` 或 `computer`。直接调用仍受宿主审批策略约束。例如，`tools.approval.debug: prompt` 会启用原生 debug 提示。

在支持 `pi.supportsFinalToolCall` 的宿主上，输入发生变化或缺失会使受覆盖的调用在 `tool_call_final` 阶段停止。OMP 可以遮盖具名密钥，插件只比较可见输入。

最终参数被遮盖时，无法复用已保存的授权、进行人工确认转发或创建新授权。参数匹配不能证明文件内容或远程身份。结果检查无法撤销已经发生的执行。

OMP 19.8.16 还会在派发前停止未标记的调用，如果此时收到用户消息、活动历史发生分歧或有输入排队。发生变化后应重新提交调用。最终检查不会请求模型，也不会打开对话框。

Pi 按扩展加载顺序运行 `tool_call` 处理器，并原地修改 `event.input`。请在会重写 Bash 或 Eval 输入的扩展之后加载 Smart Approve，否则后续处理器可能在审批后更改参数。在较旧的 OMP 版本上，应使用不会更改已评审参数的可信扩展。

审批对话框会将终端控制字符、Unicode 双向控制字符和 Unicode 行分隔符显示为可见转义形式。每个续行前的 `│` 用于标识续行。执行和授权匹配使用原始输入。

## OMP 人工确认转发

Smart Approve 和 OMP 通常各自询问。要让一次新的人工确认同时满足对应的 OMP 模式提示，请将以下内容添加到当前生效的 `smart-approve.json` 并重新加载插件：

```json
{ "relayManualApproval": true }
```

例如，在 Smart Approve 中确认的直接 Bash 命令，可以用 **once** 满足 OMP 的 `always-ask` 提示。插件处于任一模式时，新作出的人工答复都可使用此功能。它绝不会授予 OMP 会话例外。模型决策、已有授权或未标记的命令都不会消除 OMP 提示。

转发需要 OMP 最终检查、UI，以及一个匹配的、仍有效、未遮盖且由模式触发的请求。它覆盖主会话中的直接 Bash 命令和 Eval 单元格，包括代码和可选语言。工作目录或服务名称等额外选项会使宿主提示保留。

嵌套调用、文件、用户和工具策略、受限文件夹、提供商检查及存在歧义的请求仍由 OMP 处理。将 `relayManualApproval` 设为 `false` 可保留两个提示。字段说明见[配置](configuration.zh-CN.md)。
