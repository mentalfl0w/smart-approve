# 命令与配置

[English](configuration.md) | **简体中文**

[Smart Approve](../README.zh-CN.md) · [命令](#命令) · [设置](#设置) · [配置文件与数据文件](#配置文件与数据文件) · [旧版配置迁移](#旧版配置迁移)

编辑配置文件前先运行 `/smart-approve status`。`config` 行标明当前使用的文件。状态栏显示 `interactive`、`auto` 或 `off`。

## 命令

在宿主中输入命令，而不是在 shell 中输入。命令菜单提供参数补全。

### 查看会话

| 命令 | 查看内容 |
| --- | --- |
| `/smart-approve status` | 活动配置、覆盖范围、模式、模型、上下文预算、文件共享、任务限制和宿主能力。不发送模型请求。 |
| `/smart-approve history` | 本会话最近 20 条记录，最新的在前。可比较插件决策、OMP 回答和执行结果。 |
| `/smart-approve rules` | 会话、当前项目和全局规则，以及 ID 和使用情况。 |

在 `coverage` 中，`proc-input=tracked` 表示覆盖 shell、Python 和 JavaScript；`shell-only` 表示 Eval 覆盖已关闭；`false` 表示宿主没有受跟踪的进程输入路径。

直接通过的常规调用不计入历史。插件只在内存中保留界面显示的文字，不保存原始命令或对话片段。切换或结束会话时，记录会清空。模型答复会截短，但敏感信息不一定能全部遮蔽，分享前请先检查。

### 更改评审行为

| 命令 | 效果 |
| --- | --- |
| `/smart-approve` | 在交互模式与自动模式之间切换。 |
| `/smart-approve interactive` | 新的审批由人工决定。 |
| `/smart-approve auto` | 允许模型决定符合条件的操作。 |
| `/smart-approve model @current` | 跟随当前会话模型。 |
| `/smart-approve model provider/model-id` | 使用精确注册的 ID。在 OMP 上也可以指定 `@tiny` 等角色。 |
| `/smart-approve analysis on` | 启用自动评审，并为人工决定提供建议。这不会选择自动模式。 |
| `/smart-approve analysis auto-only` | 仅能由人工决定时跳过模型建议。 |
| `/smart-approve analysis off` | 保留本地检查和人工审批，不发送评审请求。 |

更改模式、模型或分析策略会取消待处理的评审，包括已打开的对话框。请在新设置下重试调用。保存选择器不会测试提供商。

这些命令只保存发生更改的键。如果保存失败，模式更改只在本地生效；模型或分析设置更改失败时，仍使用之前的值。

### 暂停或恢复

**暂停会绕过 Smart Approve 的所有检查，包括关键操作。**宿主原生策略仍然生效。插件会继续跟踪正在运行的服务，以便恢复后再次检查输入。

| 命令 | 当前会话 | 新会话的默认状态 |
| --- | --- | --- |
| `/smart-approve off` | 暂停 | 不变 |
| `/smart-approve on` | 恢复 | 不变 |
| `/smart-approve off --persist` | 交互确认后暂停 | 已禁用 |
| `/smart-approve on --persist` | 恢复 | 已启用 |

更改模式不会恢复评审。没有公开的会话 ID 时，暂停持续到当前扩展会话结束。即使 `enabled` 为 `false`，该命令仍然可用。

`--persist` 不会更改其他活动会话。无界面会话无法持久禁用评审。如果保存失败，界面会发出警告，且仅当前会话发生变化。

### 管理规则

请使用 `/smart-approve rules` 中的 ID，而不是下面的示例。并非每条规则都支持所有操作。

| 命令 | 效果 |
| --- | --- |
| `/smart-approve preapprove` | 预览符合条件的 [SSH 读取范围](tasks.zh-CN.md)，不执行操作。 |
| `/smart-approve suggestions` | 查看当前项目和模型的重复活动建议。 |
| `/smart-approve promote r1` | 将符合条件的会话规则保存到当前项目或所有项目。 |
| `/smart-approve edit p1` | 替换规则前先查看新措辞。 |
| `/smart-approve revoke g2` | 删除规则，包括待处理的匹配。 |

有关精确文件或命令审批，参见[授权与规则](grants.zh-CN.md)。保存的精确审批不同于规则 ID。

## 设置

`smart-approve.json` 中的所有字段都是可选的。将所需设置合并到现有 JSON 对象中。手动编辑后重新加载插件，并用 `/smart-approve status` 检查结果。

例如，以下配置仅在自动决策时使用当前模型，并在策略允许时请你查看模型的拒绝结论。

```json
{
  "mode": "auto",
  "model": "@current",
  "llmAnalysis": "auto-only",
  "autoAskOnDeny": true
}
```

### 哪些调用进入评审？

| 字段 | 默认值 | 效果 |
| --- | --- | --- |
| `enabled` | `true` | 新会话启动时启用 Smart Approve。 |
| `reviewAll` | `false` | 评审所有被覆盖的 Bash 命令、Eval 单元以及有操作主体的受跟踪进程输入。符合条件的授权仍可适用。 |
| `coverage.eval` | `true` | 检查原生 Eval 以及受跟踪的 Python 和 JavaScript 服务输入。设置 `"coverage": { "eval": false }` 可禁用这些检查。 |
| `protectedPaths` | [内置模式](coverage.zh-CN.md#受保护路径) | 有效数组会**替换**可配置的匹配项。即使设置为 `[]`，直接文件工具仍会检查内置敏感路径和系统目标。 |
| `consentReview` | `true` | 对进入评审的直接 Bash 和 Eval 调用使用[意图评审](review.zh-CN.md#意图评审)。`false` 选择旧策略。 |
| `taskScopedApprovals` | `false` | 启用[任务限制和预授权](tasks.zh-CN.md)。在 OMP 主界面中，开启意图评审的自动模式还会检查常规直接 Bash 和 Eval 调用。 |
| `requireTurnApprovalForLogs` | `false` | 两种模式下都要求在当前轮次人工批准[已识别的日志读取](tasks.zh-CN.md#会话日志上限)。 |

### 谁可以审批？

| 字段 | 默认值 | 效果 |
| --- | --- | --- |
| `mode` | `"interactive"` | 选择 `"interactive"` 或 `"auto"`。参见[自动决策](review.zh-CN.md#自动决策)。 |
| `autoBlockRisk` | `"high"` | 阻止达到或超过该风险等级的自动审批。使用 `"medium"` 也可排除中风险。 |
| `autoAskOnDeny` | `false` | 自动模式下，就符合条件的模型拒绝询问人工。明确禁止仍会阻止调用。 |
| `autoInHeadless` | `false` | 允许在没有界面时对普通操作作出有效的自动决策。不会启用自动模式。 |
| `rememberDecisions` | `true` | 允许保存和复用符合条件的审批。设为 `false` 可禁用复用，但不会删除文件。 |
| `relayManualApproval` | `false` | 在受支持的宿主上，将[一次人工确认转发](coverage.zh-CN.md#omp-人工确认转发)给匹配的 OMP 模式提示。 |

### 哪些内容会发送给模型？

| 字段 | 默认值 | 效果 |
| --- | --- | --- |
| `model` | OMP 自动选择，否则为 `"@tiny"` | Codex 路由优先使用已注册的 Terra Low。显式设置 `"@tiny"` 可保留角色选择。Pi 需要 `"@current"` 或精确的 `"provider/model-id"`。 |
| `llmAnalysis` | `true` | `true` 包含建议，`"auto-only"` 跳过建议，`false` 禁用评审请求。 |
| `shareProtectedContent` | `false` | 在直接受保护文件评审中包含拟议修改，并允许发送摘录。不会对命令或 Eval 单元脱敏。 |
| `contextMaxChars` | `3000` | 对话总预算，单位为字符。`0` 省略历史，但不省略操作本身。这可能阻止自动意图决策。 |
| `analysisTimeoutMs` | OMP `25000`，Pi `30000` | 评审总时限，单位为毫秒，包括查找和身份验证。`0` 只禁用插件自身的时限。 |

这两个限制都应使用非负安全整数。`analysisTimeoutMs` 不能超过 `2147483647`。参见[评审隐私与超时](review.zh-CN.md#评审模型会收到什么)。

## 配置文件与数据文件

OMP 通常使用 `~/.omp/agent/`，并遵循宿主指定的 agent 目录。Pi 通常使用 `~/.pi/agent/`，并遵循 `PI_CODING_AGENT_DIR`，包括 `--agent-dir`。Smart Approve 不会在不同配置之间复制文件。

| 相对路径 | 内容 |
| --- | --- |
| `smart-approve.json` | 设置和保存的命令首选项 |
| `smart-approve-allow.json` | 永久精确授权 |
| `smart-approve-rules.json` | 项目规则和全局规则 |
| `smart-approve-history.json` | 人工审批计数和建议选项，**不是** `/smart-approve history` 的显示内容 |
| `logs/smart-approve.log` | 诊断日志 |

如果文件不可读或某项设置无效，Smart Approve 会禁用模型评审、决策记忆和人工确认转发。请检查 `status` 中的字段名，修复文件并重新加载。保存时会保留未知键。

`protectedPaths` 列表格式错误时，会保留内置模式和有效的正向新增项。配置文件不存在时使用默认值。

## 旧版配置迁移

- **4.x：**保留设置和授权。在组合使用会重写输入的扩展前，先查看 [5.0 变更](../CHANGELOG.zh-CN.md#500)。
- **3.x：**更新[自定义评审模型](review.zh-CN.md#自定义评审模型)，使其返回 `risk` 和 `authorization`，而不是 `recommend`。
- **2.x：**检查模型选择器和受保护文件设置。`@tiny` → `@smol` → `@default` 回退链不再运行。使用 `analysisTimeoutMs` 代替 `rpcIdleTimeoutMs`。

`experimentalBashConsent`、`coverage.hub`、`rpcIdleTimeoutMs` 和 `autoFallback` 不再影响决策。请使用 `consentReview` 配置 Bash 和 Eval 的意图策略。
