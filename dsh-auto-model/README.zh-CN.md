# dsh-auto-model

本地 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 插件：让原生模型下拉保持 **自动选择**，每次请求前从已配置且通过路由守卫硬门槛的真实模型里解析并锁定一个，在标签上实时显示：

`自动选择 · DeepSeek v4.1 Flash` → `自动选择 · DeepSeek v4.1 Flash 1017`

[English README](README.md) · [设计与 DSH 适配说明](docs/DETAIL.md) · [仓库总览](../README.zh-CN.md)

> **社区插件，非 DeepSeek 或 A6API 官方产品。** 它针对 DSH `0.3.0-rc.5` 的本地运行时点（`agent.model.current`、`agent/pre-step`、`conversation.input.model.label`）适配，并非稳定的官方别名 API。正式依赖前请阅读 [docs/DETAIL.md](docs/DETAIL.md) 并在非关键 profile 中验证。MIT 许可，不提供保证。

## 特性

- 原生下拉保持 **自动选择**：在配置的 provider（默认 `a6api`）目录增加虚拟项 `auto`，会话持久保存 `model/selection auto`。
- 选模器只读 [A6API 运营工具](../a6api-key-ops/README.zh-CN.md) 产出的 `routing-guard-latest.json`；只从你配置且 DSH 实际已配置的 `models` 中选择；不写 A6 池、pin、预算或账本。
- 每个请求 step 锁定真实模型：DSH 的 `request/header`、adapter 实际派发、`assistant/message` 都记录真实模型；定时重评不会改变进行中的回答所用模型。
- 输入框模型标签只占用 DSH 内置非交互槽 `conversation.input.model.label`，显示 `自动选择 · <当前真实模型名>`；真实模型保持原生名称。
- 手动点任一真实模型：该会话由 DSH 原生固定到此模型；点回 **自动选择** 恢复动态解析。
- 滞回：当前模型跌出门槛 → 立即切到最高分合格配置模型；当前仍合格 → 挑战者需要连续多次定时评估明显领先才替换。缺失/不合格模型、过期/损坏报告、配置无效都 fail-closed，不静默回退到未过门槛模型。
- 目录自愈：持续重读 DSH 真实目录，不冻结启动快照。DSH 在启动瞬间可能因凭据尚未就绪返回空目录；插件会标为 `catalog-empty` 并在后台快速重试，恢复后自动继续路由，无需重启 DSH。目录读取失败或变空时立即撤销就绪状态，之后读到的新非空目录会替换可选模型，绝不沿用旧快照。

## 要求

- 带插件管理界面的 DSH 桌面端 profile（仅验证过 `0.3.0-rc.5`，其他版本未测试）。
- 真实 `a6api` provider 与其模型配置；插件会把 `models` 与 DSH 实时目录交叉检查。
- `reportPath` 指向周期性刷新、`schema: "a6ops.budget-guard.v1"` 的路由守卫 JSON 报告，由 [`a6api-key-ops`](../a6api-key-ops/README.zh-CN.md) 生成。插件只是该报告格式的消费者，不自行拉取市场或测速数据。
- 测试/CLI 需要 Node.js ≥ 20。安装后的插件无第三方依赖、无安装脚本。

## 配置

仓库默认值是安全且**故意不完整**的：`src/selector.mjs` 中 `reportPath` 为空、`tokenId` 为 `null`，不含任何账号信息。未配置前 `GET /dsh-auto-model/state` 返回 `status: not-configured`，自动请求 fail-closed。

```bash
cp config.example.json config.local.json
# 编辑 config.local.json：
#   reportPath -> 你的 a6api-key-ops/.../routing-guard-latest.json 绝对路径
#   tokenId    -> 你的 A6 转发令牌 ID（用于在报告里选对应池）
```

`config.local.json` 被 Git 忽略。优先级：**内置默认 < `config.local.json` < DSH 插件行 `config`**。可用 `DSH_AUTO_MODEL_CONFIG=/absolute/path/to/config.json` 指定其他本地路径。`reportPath`/`statePath`/`logPath` 为相对路径时相对插件目录解析。本地配置 JSON 损坏会以配置错误暴露并 fail-closed。

| 字段 | 默认 | 说明 |
|---|---|---|
| `provider` | `a6api` | 接收虚拟 `auto` 的 DSH provider 路由 |
| `autoModelId` | `auto` | 虚拟模型 ID，避免与真实模型冲突 |
| `displayName` | `自动选择` | 虚拟项显示名/标签前缀 |
| `models` | `deepseek-v4.1-flash`、`deepseek-v4.1-flash-1017` | 真实 `{ id, name }` 候选，必须是自己 DSH provider 配置的子集；请按实际修改 |
| `initialModel` | `models` 第一项 | 仅首次评估成功前使用；必须存在于 `models` |
| `defaultEffort` | `high` | 会话选择没有显式 effort 时传入的推理等级 |
| `reportPath` | `""`（必填） | 守卫 JSON 报告绝对路径或相对插件目录路径 |
| `tokenId` | `null`（必填） | 正整数，指定报告里你的令牌池 |
| `maxReportAgeMs` | `2700000`（45 分钟） | 更旧或超前当前时间 >5 分钟的报告直接阻断 |
| `evaluationIntervalMs` | `20000` | 定时评估间隔；宿主对低于 5 秒的值会提高到 5 秒 |
| `catalogRetryIntervalMs` | `1000` | DSH 真实模型目录未就绪（`loading`/`empty`/`error`）时的快速重试间隔；就绪后由定时评估继续刷新。宿主下限 10 ms |
| `challengerStreak` | `3` | 替换仍合格当前模型所需的连续“明显更好”定时评估次数 |
| `challengerMargin` | `1.5` | 明显领先的最小分差 |
| `depthBonusPerChannel` | `0.5` | 每多一条合格渠道的奖励：`奖励 × (合格渠道数 − 1)` |
| `advanceChallengerOnlyWhileAutoActive` | `true` | 没有 live 自动会话时暂停挑战者计数 |

推理等级：记录的 `auto` 选择没有显式 `reasoningEffort` 时使用 `defaultEffort`；有显式记录则保留。

## 在 DSH 安装

1. 克隆或复制本目录到本机（也可一并放置同级 `a6api-key-ops`）。
2. 按上面创建 `config.local.json`。不要放 API Key，只需要本机报告路径和令牌 ID。
3. 在 DSH 打开 **Plugins → Add plugin**，选择本地 `dsh-auto-model/` 目录；或通过插件管理器安装本地 bundle。安装会把该目录链接进 profile。
4. 若你的 DSH 版本不会自动热重载已变更的链接 bundle，请重载/重组合插件。然后在组合器模型菜单点一次 **自动选择**。

插件本身不读取或保存 A6 凭据，只读报告文件；它通过 DSH 自己的目录接口判断哪些真实模型已配置。状态请求返回前标签先是 `自动选择`（约一秒内），随后追加当前真实模型。任何不可路由状态都会 fail-closed（自动请求抛 `AUTO_MODEL_NO_ELIGIBLE_MODEL` 被拒绝），但标签会显示真实原因，不再把所有失败都说成「暂无合格模型」：

| `status` | 标签 | 含义 |
|---|---|---|
| `eligible` | `自动选择 · <真实模型名>` | 有已配置、通过门槛且被选中的模型 |
| `starting` / `catalog-loading` | `正在初始化` / `正在读取模型目录` | 尚无目录观测或正在读取 |
| `catalog-empty` | `未发现已配置模型` | DSH 目录返回空，常见于启动瞬间凭据尚未就绪；会按 `catalogRetryIntervalMs` 自动重试，凭据/目录事件也会提前触发刷新 |
| `catalog-unavailable` | `模型目录读取失败` | 目录读取抛错或返回非数组；不沿用旧快照 |
| `no-eligible` | `暂无合格模型` | 已读到非空目录，但你的候选模型都未通过预算/渠道健康硬门槛 |
| `report-stale` / `report-invalid` / `report-unavailable` | `守卫报告已过期` / `守卫报告无效` / `守卫报告不可用` | 守卫报告本身不可用 |
| `not-configured` | `配置未完成` | 插件配置不完整，或已合格的模型并未配置在当前 DSH provider 目录中 |

轮询标签时若看到 `未发现已配置模型`，通常等下一次重试（默认 1 秒内）即可恢复；`GET /dsh-auto-model/state` 的 `reason` 给出具体原因，`catalog.attempts` 与 `catalog.updatedAt` 可确认是否仍在重试/读取。恢复和目录变化不会推进挑战者计数；只有正常的定时评估周期才计入连续领先。

## 核对显示与实际请求

- `node bin/auto-model.mjs status`：保存的选模状态、由报告实时重算的合格排名、最近决策。
- `GET /dsh-auto-model/state`：标签消费的只读 JSON。**无鉴权**：为了同源组合器轮询设为 `auth: 'anonymous'`，因此请保持 DSH 仅监听回环地址或自行加访问控制。它只暴露模型名/ID、渠道 ID 与总分、时间戳、失败 `reason`、`catalog` 观测（状态、已配置真实模型 ID、尝试次数、读取时间）和最近决策；不含 API Key、提示词、补全或原始报告。仍属于账号运营元数据，请谨慎分享。
- `var/auto-selector.jsonl`：只有 DSH `agent/pre-step` 真的在会话原始选择为 `auto` 时捕获到真实选择，才写 `request-route`，包含显示文案、锁定真实模型 ID、分数/报告时间、决策。单纯读取 `agent.model.current` 不写。手动固定真实模型不会写自动路由记录。目录状态变化会记录 `catalog-refreshed`（含 `previousStatus` 与 `configuredRealModels`）、`catalog-empty` 或 `catalog-read-failed`；同一状态反复重试不重复刷日志，`request-blocked` 会带上真实状态与标签文案。
- 要与网关对账，可比较 DSH 会话 `request/header`、`assistant/message` 的模型 ID/token 用量与网关官方 usage 日志。在公开前的 `0.3.0-rc.5` 实测中，四条真实小请求的 标签状态、DSH 事件、A6 官方日志完全一致（plain flash → 连续三次定时领先后切1017 → 手动点 plain 固定 → 点回自动后 1017）。真实账号、ID、日志与费用证据**未包含在本仓库**；你的结果取决于自己的网关与配置。

## 测试

```bash
npm test
npm run check
```

单测纯本地：合成守卫报告、合成令牌/池 ID、临时状态目录与模拟 DSH 宿主，不访问推理网络、不需要凭据。覆盖硬门槛拒绝与缺失指标 fail-closed、同模型坏渠道不连坐、当前模型不合格即时切换、挑战者连续/清零/反向挑战、无活跃自动会话暂停计数、无合格/过期/未配置阻断、目录 `loading`/`empty`/`error` 与空集合分别 fail-closed 且不误标、启动空目录后由重试自动恢复、目录后发失败/再恢复、事件触发刷新、恢复评估不推进挑战者计数、重启持久化、路由日志、配置优先级、客户端标签真实文案，以及卸载时还原全部 `llm.*` 包装并注销监听/定时器。

## 运行时文件

- `var/selector-state.json`：当前模型、挑战者计数、最近评估，原子写入。
- `var/auto-selector.jsonl`：追加式状态/评估/路由日志。两者都被 Git 忽略。
- 卸载/HMR 时清除评估、目录重试定时器与路由，取消目录/凭据/Agent 事件监听，并还原被包装的 `llm.*` 与每 Agent 方法（已由宿主测试核对函数引用与监听数量）。若 DSH 版本变化导致内部接口不同，应按兼容性问题处理；手动固定的真实模型仍走 DSH 原生路径。

## 许可

MIT，见 [LICENSE](../LICENSE)。另见 [SECURITY.md](../SECURITY.md) 与 [CONTRIBUTING.md](../CONTRIBUTING.md)。
