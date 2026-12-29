# 为 Smart Approve 贡献代码

[English](CONTRIBUTING.md) | **简体中文**

[使用指南](README.zh-CN.md) · [代码位置](#代码位置) · [宿主检查](#宿主集成检查) · [测试报告与回放](docs/testing.zh-CN.md)

## 从源码构建

在仓库根目录使用 Bun。CI 还使用 Node 24 检查包和宿主集成。

```sh
bun install
bun run typecheck
bun run build
bun test src
```

两个宿主都加载 `dist/index.js`。构建过程会打包语法解析器，但不打包 OMP 模型 SDK；扩展按需加载该 SDK。修改源码后，在宿主中测试之前，请重新构建。

SDK 测试应使用隔离的配置目录。启动前设置 `HOME` 和 `PI_CODING_AGENT_DIR`。执行任何会保存设置的命令前，请先通过 `/smart-approve status` 检查路径。

## 代码位置

注册和能力选择从 `src/index.ts` 开始查找。测试文件与所覆盖的模块放在一起。共用的宿主测试夹具位于 `src/testing/host.ts`。

| 修改内容 | 从这里入手 | 同时检查 |
| --- | --- | --- |
| 宿主注册与会话生命周期 | `src/index.ts`, `src/runtime/session.ts` | `src/index.test.ts` |
| 最终检查与原生审批 | `src/runtime/dispatch.ts` | `src/runtime/dispatch.test.ts` 和下方宿主检查 |
| Bash 语法、Git 参数或工作目录 | `src/analysis/shell/analyze.ts` | 相邻的语法和行为测试 |
| Eval 调用、指令和写入目标 | `src/analysis/eval/` | 解析器测试和 `src/tools/eval-tool.test.ts` |
| 受保护路径和符号链接 | `src/analysis/paths.ts`, `src/analysis/write-scope.ts` | `src/tools/write-scope.test.ts` |
| 工具输入、结果和服务跟踪 | `src/tools/` | 相邻的门控测试和 `gate-harness.ts` |
| 决策、提示和授权 | `src/approval/flow.ts`, `policy.ts`, `allowlist.ts` | 策略测试及受影响的工具门控 |
| SSH 范围及类似范围 | `src/approval/semantic-scope.ts`, `command-form.ts`, `semantic.ts` | `workflow-*.test.ts` 和 `bun run replay` |
| 评审模型和响应 | `src/models/reviewer.ts` | 评审器、协议和适配器测试 |
| 命令和状态 | `src/runtime/command.ts`, `mode-manager.ts`, `rule-command.ts` | 相邻的命令和模式测试 |
| 并发与取消 | `src/approval/queue.ts`, `src/runtime/session.ts` | `src/approval/concurrency.test.ts`, `src/tools/write-scope.test.ts` |
| 配置目录与持久化 | `src/runtime/config.ts`, `json-file.ts`, `src/approval/allowlist.ts` | 宿主配置目录、会话切换和旧版文件 |

### 添加一种检测行为

1. 将可执行操作与外观相似但必须放行的引号内数据配对。测试夹具保留为源代码字符串。对路径敏感的用例明确设置工作区。
2. 保持语法和路径检查独立于模型判定及 UI。在分析器中添加行为 ID 和本地化标签。
3. 对 Eval，在 `src/analysis/eval/syntax.test.ts` 中覆盖字面量参数向量、动态或格式错误的变体，以及与可执行调用并列的输出文本。Bash 测试也要覆盖 shell 包装和命令链。
4. 测试门控在缺少判定、没有 UI 和请求被取消时的行为。如果目标可能变化，检查先前的授权是否仍然适用。

修改审批逻辑时，请使用[审批检查清单](docs/testing.zh-CN.md#审批检查清单)。面向用户的行为变化时，更新相关[使用指南](README.zh-CN.md#使用指南)。

## 宿主集成检查

先构建，再传入已安装宿主包的绝对路径。对于 OMP，也可以使用已安装依赖并构建导出查看器的源码工作区。

```sh
bun scripts/check-omp.mjs /path/to/@oh-my-pi/pi-coding-agent
node scripts/check-pi.mjs /path/to/@earendil-works/pi-coding-agent
```

分别使用 OMP 19.8.15 和 19.8.16 运行检查。Pi 检查使用 Node 24 和 Pi 1.12.0。两个脚本都使用临时配置目录、真实的扩展加载器和运行器，以及脚本控制的对话框。

默认情况下，这两项检查都不会执行示例 shell 命令，也不会联系模型。OMP 包装器会记录工具调用。在 macOS 或 Linux 上，可在 OMP 19.8.16 命令后追加 `--native`，以检查原生 Bash。

六项原生检查使用 `printf` 和临时标记文件，在批准、拒绝及输入变化后检查文件系统。发布前还需单独测试真实终端和评审模型。

## 检查包

安装依赖并确保 Bun 位于 `PATH` 后，运行 `npm run check:package`。`prepack` 钩子会重新构建扩展。该检查会在禁用安装脚本的情况下，将 tarball 离线安装到临时目录。

检查会在 Node 下导入清单中的两个入口，并保留 `dist/index.js` 供宿主测试使用。导入只能检查包布局，不能检查宿主生命周期；请单独运行宿主检查。

## 宿主 API 参考

| API | 作用 |
| --- | --- |
| `pi.getAllTools()` | 在 `session_start` 时发现工具，而不是在加载工厂时发现。 |
| `session_start`, `session_switch`, `session_shutdown` | 管理会话授权、待处理评审和状态。 |
| `pi.registerCommand("smart-approve", …)` | 注册命令及其参数补全。 |
| `pi.on("tool_call", …)` | 评审 Bash、Eval、受保护路径和受跟踪进程的输入。返回 `{ block: true, reason }` 可阻止调用。 |
| `pi.supportsFinalToolCall`, `tool_call_final` | 在支持的宿主上，执行前检查实际生效的输入。 |
| `ctx.getApprovalMode()` | 报告宿主当前模式。 |
| `tool_approval_requested`, `tool_approval_resolved` | 按审批 ID 匹配宿主回答。 |
| `ctx.getPendingToolApprovals()`, `ctx.resolveToolApproval()` | 检查当前请求，并可选择转发一次人工回答。 |
| `pi.on("tool_result", …)` | 将成功结果与待处理授权匹配，并跟踪 OMP 服务。 |
| `ctx.hasUI`, `ctx.ui` | 检查 UI 是否可用；根据支持情况使用 `setStatus`、`notify`、`confirm`、`select` 或 `approve`。 |
| `ctx.sessionManager.getBranch()`, `getEntries()` | 从会话历史中收集证据。 |
| `ctx.modelRegistry.complete()`, `completeSimple()` | 通过 Pi 或 OMP SDK 请求不使用工具的聊天评审。 |
| `ctx.modelRegistry.classify()`, `createNativeJudge()` | 向 Pi 分类器或 OMP 原生 judge 请求类型化选项。 |
