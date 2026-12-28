# a6api-key-ops

面向 A6API 风格多渠道网关的渠道运营工具：把公开市场数据与可选的官方评测证据转化为**预算优先**的路由决策、审计报告，以及供 DSH 自动选模插件消费的 JSON 报告。

[English README](README.md) · [路由规则细节](docs/ROUTING.md) · [官方评测运行时](docs/UPSTREAM.md)

> **非 A6API 官方项目。** 本工具不保证模型质量、可用性或省钱效果。所有真实动作均需显式触发，可能消耗账户额度或改变网关路由池；请先用自己的配置在预览模式下核对。

## 功能

- **市场扫描（`refresh`）**：读取公开挂牌渠道的价格与滚动可靠性数据。
- **预算守卫（`guard`）**：按每亿 tokens 预测人民币价格硬上限、渠道健康/延迟/调用样本下限筛选；合格渠道按可靠性/速度/成本综合评分，并可把数量受控的健康渠道写入网关路由池。默认预览，`--apply` 才写。
- **质量闸**：可选使用 EleutherAI `lm-evaluation-harness` 在 MMLU-Pro CS/Math 与 IFEval 官方完整题集上实测，并按预先登记的门槛出证。合格证书不足时保持明确标注的纯预算引导期；本工具不把运营评分称作智商分。
- **证据/筛查工具**：小样本筛查、官方评测计划与运行、渠道真实流式测速、JSON/Markdown 报告、每日探针账本与只读控制面盘点。

## 环境

- Node.js **20 或更新**；无运行时 npm 依赖。
- 仅运行真实控制面/探针命令时才需要 A6API 兼容账户与凭据。
- 可选：运行 `quality-run` / 上游 smoke 需要 Python 与固定版本 `lm-evaluation-harness`。`.runtime/` 不入库，安装见 [docs/UPSTREAM.md](docs/UPSTREAM.md)。

## 配置与凭据

仓库里的 [`config/default.json`](config/default.json) 是**脱敏示例**：`baseUrl` 为保留域名 `gateway.example.invalid`，ID 全为占位值。不要直接把个人值写进受跟踪文件；复制成本地未跟踪配置：

```bash
cp config/default.json config/local.json
# 编辑 config/local.json：baseUrl、budget、models、tokenId、阈值等
```

让 CLI 使用该文件（PowerShell 示例；POSIX shell 用 `export`）：

```powershell
$env:A6_KEY_OPS_CONFIG = (Resolve-Path .\config\local.json).Path
node bin\a6ops.mjs doctor
```

`config/local.json`、`state/`、`reports/`、`runs/`、`.runtime/`、`.env*` 已被 [`.gitignore`](../.gitignore) 忽略。

凭据解析顺序：环境变量优先，其次是本机 DSH 凭据文件 `refs:` 段（`~/.dsh/.credentials.yaml` 或 `$DSH_HOME/.credentials.yaml`）。

| 环境变量 | 用途 |
|---|---|
| `A6API_API_KEY` | 渠道测速/上游代理所需转发 Key |
| `A6API_ACCESS_TOKEN` | 只读/管理控制面访问令牌 |
| `A6API_USER_ID` | 控制面数字用户 ID |

不要把凭据写入 `config/*.json`、Git、报告或 Issue。`A6_KEY_OPS_CONFIG` 只选择配置文件路径，不承载密钥。本地配置本身可能含账号相关 token/channel ID，也不要公开分享。

## 命令

在本目录运行；`package.json` 提供同名脚本。

| 命令 | 作用 | 真实影响 |
|---|---|---|
| `node bin/a6ops.mjs doctor` | 检查配置/路径/运行时 | 只读 |
| `node bin/a6ops.mjs refresh` | 刷新公开市场数据 | 只读公开数据 |
| `node bin/a6ops.mjs guard [--apply]` | 对池执行预算/健康/质量闸并写最新守卫报告 | 默认预览；`--apply` **改网关池** |
| `node bin/a6ops.mjs control` | 盘点令牌、池、pin（不读取密钥） | 只读账户配置 |
| `node bin/a6ops.mjs status` / `show` | 写/读就绪与上游报告 | 不推理 |
| `node bin/a6ops.mjs ledger` | 今日探针承诺与估算实耗 | 只读 |
| `node bin/a6ops.mjs quality-plan` | 免费预览官方认证队列 | 不推理 |
| `node bin/a6ops.mjs quality-run` | 运行配置的官方完整评测 | **付费推理，受 `probeDailyCapCny` 限制** |
| `node bin/a6ops.mjs bench [选项]` | 真实流式测速（TTFT、tok/s、并发等） | **真实付费请求并写探针账本** |
| `node bin/a6ops.mjs smoke` | 官方上游小样本 smoke | **付费推理** |
| `node bin/a6ops.mjs route-run [--apply]` | 旧版小样本路由证据 | 可能调用渠道；`--apply` 写路由 |
| `node bin/a6ops.mjs route [--apply]` | 路由裁决；默认仅预览/报告 | `--apply` 才写 |

更多子命令见 `node bin/a6ops.mjs --help`。`guard` 的输出即 DSH 插件输入：插件只读报告，绝不调用这些变更命令。

## 策略摘要

- 预算硬闸：预测主价必须有限、>0 且 ≤ `budget.maxCostPer100mCny`；目标价 `targetCostPer100mCny` 影响成本分。
- 健康硬门槛位于 `routingGuard.channelQuality`：`minSuccess24hRaw`、`minSuccess7dRaw`、`maxAvgTtftMs24h`、`minCalls24h`；缺失/0/NaN 直接不合格。
- 综合分：`可靠性×权1 + 速度×权2 + 成本×权3`；池大小受 `maxChannelsPerPool` 约束；默认 `fallbackEnabled: false`。
- 质量门槛预先写在 `qualityGate`；认证供应商不足时是明确的纯预算引导期，不是质量背书。
- 报告会标注证据来源与抽样局限；禁止把抽样或合成成绩当成官方完整成绩。

详见 [`docs/ROUTING.md`](docs/ROUTING.md)。该文件为英文技术参考。

## 测试

```bash
npm test
```

纯本地 mock HTTP、临时目录、合成 ID；不访问 A6API、不消耗额度、不需要凭据。其中一条检查可选固定版本 Python `lm-evaluation-harness`；未安装 `.runtime/` 时该条**跳过**，就绪报告测试只验证与真实探测状态一致。

## 目录

`bin/a6ops.mjs` 为 CLI；`src/` 按市场/定价、守卫/路由、质量闸/官方评测、账本/控制面/测速等模块拆分；`config/default.json` 是脱敏示例；`scripts/*.ps1` 是可选 Windows 定时任务注册脚本（运行前请先阅读）；`docs/` 为策略与运行时说明；`test/` 为 Node 内置测试。

## 许可

MIT，见根目录 [LICENSE](../LICENSE)。引用的第三方工具（`lm-evaluation-harness`、数据集）未打包在仓库中，遵循各自许可。
