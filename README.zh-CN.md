# Smart Approve

[English](README.md) | **简体中文**

Smart Approve 在 **oh-my-pi（OMP）** 和 **Pi** 执行工具调用前检查操作。默认情况下，常规操作直接通过，遇到需要评审的操作时，由你决定是否放行。

例如，在工作区里执行 `git status` 通常不会弹窗，发送 `curl` 请求可能需要评审。只要 Smart Approve 处于启用状态，提权操作就必须由人确认。

## 安装

在终端里运行与你的宿主对应的命令，安装已发布的版本。

| 宿主 | 安装命令 |
| --- | --- |
| OMP | `omp plugin install smart-approve` |
| Pi | `pi install npm:smart-approve` |

安装后重启宿主。如果想使用当前仓库的代码，请[从源码构建](CONTRIBUTING.zh-CN.md#从源码构建)，然后在宿主中加载 `dist/index.js`。

## 检查配置

在宿主中运行 `/smart-approve status`，查看启用状态 `enabled`、审批模式 `mode`、检查范围 `coverage` 和配置文件 `smart-approve.json` 的路径。查看状态不会调用模型。

- **OMP** 的默认路由已使用 Codex 且宿主注册了 Terra 时，优先使用 `openai-codex/gpt-6.1-terra`（低推理强度）；否则沿用 `@tiny`。手动指定的模型优先。开启自动模式前，可用 `/smart-approve status` 核对。
- **Pi** 可以用 `/smart-approve model @current` 选择当前会话的模型，也可以用 `/smart-approve model provider/model-id` 指定已注册的模型。
- **只在本地检查**：首次评审前运行 `/smart-approve analysis off`。插件不再发送模型评审请求，仍会执行本地检查并在必要时请你确认。

**隐私提示：**评审模型可能收到完整命令、Eval 代码或发给进程的输入，以及对话片段。直接编辑受保护文件时，插件默认不发送改动内容和对话片段。详见[评审模型会收到什么](docs/review.zh-CN.md#评审模型会收到什么)。

## 选择由谁决定

| 你的需求 | 命令 | 效果 |
| --- | --- | --- |
| 自己决定（默认） | `/smart-approve interactive` | 模型可以给出建议，但不能仅凭建议放行新请求。 |
| 让模型决定常规评审 | `/smart-approve auto` | 符合条件的操作可以直接放行或拦截。关键操作仍须你确认。 |
| 人工决定时不征求模型意见 | `/smart-approve analysis auto-only` | 仅在模型可以做决定时调用它，不改变审批模式。 |
| 恢复模型建议 | `/smart-approve analysis on` | 人工评审时可以再次查看模型建议。 |

需要人工确认但没有交互界面时，插件会拦截调用。拿不到有效的模型判决，并不代表已经获得授权。详见[自动决策](docs/review.zh-CN.md#自动决策)。

**`/smart-approve off` 会暂停 Smart Approve 的全部检查，包括关键操作检查。** 要恢复检查，请运行 `/smart-approve on`。仅切换审批模式不会解除暂停。

## 检查范围

Smart Approve 检查原生 Bash 命令、Eval 代码、对受保护文件的修改，以及发给已跟踪 OMP 服务的输入。它只分析提交的内容，无法监控进程后续的所有行为，不能替代沙箱。

宿主仍会执行自己的权限策略。即使 Smart Approve 已放行，宿主也能拒绝执行。运行 `/smart-approve history` 可以分别查看插件的审批决定、宿主的答复和工具执行结果。

## 使用指南

| 我想了解 | 对应文档 |
| --- | --- |
| 怎样查命令、改默认值、找到当前配置文件？ | [命令与配置](docs/configuration.zh-CN.md) |
| 为什么要我确认、为什么被拦截、为什么没有模型判决？ | [审批决策与隐私](docs/review.zh-CN.md) |
| 哪些路径受保护，哪些操作必须确认？宿主有哪些限制？ | [工具覆盖范围](docs/coverage.zh-CN.md) |
| 怎样复用授权或撤销规则？为什么还会重复询问？ | [授权与规则](docs/grants.zh-CN.md) |
| 怎样限制 SSH 日志读取、预授权一个范围，或只允许重启一次？ | [任务级授权与会话限制](docs/tasks.zh-CN.md) |

## 升级到 5.0

保留现有配置和授权文件即可。OMP 19.8.16 会在执行前再次检查输入。如果输入在评审后发生变化，调用会停止，需要重新提交。新增的文件授权要等对应操作成功后才能复用。

参阅 [5.0 更新记录](CHANGELOG.zh-CN.md#500)、[如何处理 OMP 的二次确认](docs/coverage.zh-CN.md#omp-人工确认转发)和[旧版配置迁移](docs/configuration.zh-CN.md#旧版配置迁移)。

## 开发与许可

[构建、测试与贡献](CONTRIBUTING.zh-CN.md) · [MIT 许可证原文](LICENSE) · [第三方声明原文](THIRD_PARTY_NOTICES.md)
