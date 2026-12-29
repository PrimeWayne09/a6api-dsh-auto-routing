# A6API 自动筛选 + DSH 模型自动选择

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 与 A6API 风格多渠道网关的开源工作流：**先按预算、渠道健康与可选官方评测筛出合格模型/渠道，再让 DSH 的模型下拉保持「自动选择」，每次请求前解析并锁定一个合格真实模型。**

[English README](README.md) · [A6API 运营工具说明](a6api-key-ops/README.zh-CN.md) · [DSH 插件说明](dsh-auto-model/README.zh-CN.md)

> **社区项目，非 A6API 或 DeepSeek 官方产品。** DSH 插件针对 `0.3.0-rc.5` 的本地运行时接口适配，不是官方插件 API；按 MIT 许可按“现状”提供，请按自己的预算与风险承受能力评估。

## 仓库内容

| 目录 | 作用 |
|---|---|
| [`a6api-key-ops/`](a6api-key-ops/README.zh-CN.md) | A6API 渠道运营：公开市场比价、**预算优先的路由守卫**、可选的 **lm-evaluation-harness 官方题集认证**、渠道真实速度自测与可审计报告。 |
| [`dsh-auto-model/`](dsh-auto-model/README.zh-CN.md) | DSH 本地插件：只读守卫报告，把“自动选择”解析为真实模型，在下拉标签实时显示 `自动选择 · DeepSeek v4.1 Flash 1017`，并保证显示=实际请求。 |

两部分都是纯 Node.js ESM，**无运行时 npm 依赖、无构建步骤**。

## 工作流

```mermaid
flowchart LR
    M["A6 公开市场数据"] --> G["预算 + 成功率 + 延迟<br/>硬门槛筛选"]
    T["可选：官方完整 benchmark<br/>证书"] --> Q["质量闸"]
    G --> R["state/routing-guard-latest.json"]
    Q --> G
    R -- 只读 --> S["dsh-auto-model 选模器"]
    S --> L["DSH 原生下拉<br/>自动选择 · DeepSeek v4.1 Flash 1017"]
    S --> C["每次请求前锁定真实模型"]
    C --> P["A6 健康渠道池"]
```

### 一、A6API 自动筛选

- **预算硬门槛**：渠道预测主价必须有限、大于 0 且不超过配置硬上限（示例：¥1.5/亿 tokens，目标 ¥1.0/亿）。
- **渠道健康硬门槛**：24h 与 7d 滚动成功率、24h 平均 TTFT、24h 调用量必须达到下限；TTFT/成功率/调用量缺失或异常直接排除（fail-closed）。
- **综合运营分**：在合格渠道里按可靠性、速度、成本加权排序。它只是运营选路指标，**不是模型智商或官方质量认证**。
- **路由执行**：`guard` 默认只预览；`guard --apply` 才写网关池。有持久证书策略时按预算→质量顺序过滤；不把固定单商家作为默认方案，配置关闭超预算回退。
- **质量证据独立**：可选地用 EleutherAI `lm-evaluation-harness` 跑 MMLU-Pro CS/Math、IFEval 官方完整题集并出证书；未达到既定质量制度时，界面和报告会明确标成纯预算引导期。小样本速度自测不代表官方成绩。

### 二、DSH 模型自动选择

插件只读取上述守卫报告，不修改 A6 路由、pin、预算或账本。

- 在原生目录里增加一个虚拟选项 `a6api/auto`（显示名「自动选择」）。会话实际保存的仍是这个虚拟选项，原生模型控件保持选中「自动选择」。
- 每次 `agent/pre-step` 前，选模器从配置模型里选出一个有合格渠道的真实模型并锁定为该步的真实选择。DSH 的 `request/header`、adapter 实际派发、`assistant/message` 都记录真实模型；进行中的回答不会半路换脑。
- 输入框模型标签显示 `自动选择 · <当前真实模型名>`，由本地只读状态路由每秒刷新；真实模型则显示原生名称。
- 插件持续重读 DSH 真实模型目录，不再冻结启动瞬间的快照。若 DSH 在凭据尚未就绪时暂时返回空目录，自动路由会暂停并显示 `未发现已配置模型`，随后快速重试并无需重启即可恢复；只有新鲜的、非空的目录才能授权路由。
- 手动点具体真实模型：DSH 原生写入该会话选择，该会话固定到此模型，自动包装不生效。再点「自动选择」即恢复动态切换。此处的“固定”只是固定会话所用模型，与 A6 单渠道 pin 无关。
- 当前模型跌出硬门槛时立即切到最高分合格配置模型；当前仍合格时，挑战者必须连续若干次定时评估领先达到阈值才替换，防止抖动。无合格模型、报告过期/损坏或配置不全时自动请求 fail-closed，不静默回退到未过门槛模型。

完整参数、DSH 适配点和限制见 [`dsh-auto-model/docs/DETAIL.md`](dsh-auto-model/docs/DETAIL.md)。

## 快速开始

环境：Node.js ≥ 20、Git；安装 DSH 插件另需 DSH 桌面端 profile。可选官方评测需 Python 与固定版本 lm-evaluation-harness，见 [`a6api-key-ops/docs/UPSTREAM.md`](a6api-key-ops/docs/UPSTREAM.md)。

```bash
git clone https://github.com/PrimeWayne09/a6api-dsh-auto-routing.git
cd a6api-dsh-auto-routing
npm test
```

然后：

1. **配置 A6 运营侧**：把 `a6api-key-ops/config/default.json` 复制为未跟踪的 `config/local.json`，填写自己的网关 `baseUrl`、令牌/渠道 ID、预算与阈值；用 `A6_KEY_OPS_CONFIG` 指向该文件。凭据只通过环境变量或本机 DSH 凭据存储提供。
2. **生成守卫报告**：在 `a6api-key-ops/` 下按需运行 `node bin/a6ops.mjs refresh` / `guard`（先读下面的费用/写入警告）。产出 `state/routing-guard-latest.json`，供 DSH 插件只读。
3. **配置 DSH 插件**：把 `dsh-auto-model/config.example.json` 复制为未跟踪的 `config.local.json`，设 `reportPath` 为上一步报告绝对路径、`tokenId` 为自己的 A6 转发令牌 ID；`models` 必须是 DSH `a6api` provider 已配置模型的子集。
4. **安装本地插件**：在 DSH 的插件管理界面（Plugins → Add plugin）选择本地目录 `dsh-auto-model/`，重启或重载后在模型菜单点一次「自动选择」。

> 公开示例配置使用保留的 `.invalid` 域名与占位 ID；仓库不包含真实网关凭据、账号 ID、运行状态或报告。

## 会花钱或改网关状态的命令

在 `a6api-key-ops/` 运行（或 `npm run <script>`）：

| 命令 | 用途 | 是否消费额度 / 写网关状态 |
|---|---|---|
| `npm test` | 纯本地 mock 单测 | 否 |
| `node bin/a6ops.mjs guard` | 预览预算/健康筛选并产出报告 | 不发起付费推理；预览不写池 |
| `node bin/a6ops.mjs guard --apply` | 执行池更新 | **写网关路由状态**，先看预览与配置 |
| `node bin/a6ops.mjs refresh` | 刷新公开市场快照 | 只读公开数据，不付费；细节见 `docs/ROUTING.md` |
| `node bin/a6ops.mjs bench` / `smoke` / `quality-run` / `route-run` | 真实渠道测速、官方评测或小样本路由证据 | **可能产生真实 A6 费用/消耗额度**；先检查每日预算上限并手动小规模试跑 |
| `node bin/a6ops.mjs status` / `show` / `ledger` / `quality-plan` / `control` | 就绪报告、账本、质量计划或只读盘点 | 不发起推理；`control` 只读账户配置 |

公开默认值只是示例，不构成 SLA 或收益保证。付费与写入动作均需显式命令触发；不提供绕过任何平台限制的功能。

## 脱敏与隐私

本仓库是**干净公开导出**，不是运营账户的完整备份：

- 不包含真实 API Key、系统访问令牌、账号 UID、私人网关域名、个人路径、真实转发令牌 ID、池/渠道 ID、运行日志或账单。测试中的 ID 均为合成数据。
- `state/`、`reports/`、`runs/`、`var/`、`.runtime/`、本地配置与凭据文件已加入 `.gitignore`。DSH 插件内置配置不含 reportPath/tokenId，未配置时 fail-closed，不会误连真实账户。
- 插件状态路由只返回模型名、渠道 ID/评分和时间等运营元数据，不返回提示词、凭据或原始报告；它注册在本地 DSH HTTP 监听器上，请勿把该端口直接暴露公网。
- 提交 Issue、PR 或分享日志前，请阅读 [`SECURITY.md`](SECURITY.md)，不要粘贴真实账号报告、账本或网关日志。

## 测试与持续集成

```bash
npm test        # 仓库根：运行两个子项目的单测
npm run check   # DSH 插件语法检查 + A6 运营工具语法检查
```

A6 单测用本地 mock HTTP 服务与临时目录；未安装可选 `.runtime/` 时对应真实 lm-eval 运行时测试会自动跳过，其余测试不访问网络、不需要任何凭据。DSH 单测用合成守卫报告、模拟的 DSH 宿主/目录与临时状态；覆盖启动空目录后自动恢复、运行中目录失效再恢复、标签按真实原因显示、卸载时完整还原钩子。GitHub Actions 在 Linux + Node 20/22/24 上运行同样检查，不注入任何真实密钥。

## 许可

[MIT](LICENSE) © 2026 PrimeWayne09。安全配置与漏洞报告见 [`SECURITY.md`](SECURITY.md)；开发约定见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。
