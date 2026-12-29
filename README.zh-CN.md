[English](README.md) | [简体中文](README.zh-CN.md)

# Universal Agent Optimizer

**面向长生命周期 AI Agent 的开源运行时优化中间件。**

> **当前状态：** `v2.0.0-alpha.2`（由 `本人 Agent 优化仓库 (v1)` 通用化演进而来）。
> 零第三方运行依赖的 Node.js（`>=20.0.0`）ESM 运行时 + 完整 TypeScript 类型声明（`types/index.d.ts`）+ 命令行工具（`uao`）+ 零依赖 Python HTTP 代理客户端（`python/uao_client.py`），并保持对所有 v1 旧版 `src/*.js` 模块的完全向后兼容。

Universal Agent Optimizer 致力于在不牺牲 Agent 任务成功率、不击穿 KV-Cache 前缀缓存、不绕过工具权限隔离、不在会话轮转时丢失关键记忆的前提下，降低有状态长程 Agent 的真实 API 费用、无效模型唤醒、工具膨胀与长会话上下文膨胀。

## 三条命令装好

```bash
git clone https://github.com/chthollynotaserious-afk/Universal-Agent-Optimizer.git
cd Universal-Agent-Optimizer
node bin/uao.js setup --mode proxy --upstream https://api.openai.com --yes
```

然后把客户端指到代理上、检查环境，并跑一遍测试套件：

```bash
node bin/uao.js proxy --port 8787
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1     # Claude Code 用 ANTHROPIC_BASE_URL=http://127.0.0.1:8787
node bin/uao.js print-config --client cursor         # 直接打印可粘贴的配置片段
node bin/uao.js doctor                                # 什么接通了、什么没接通
npm test                                              # 全套测试，零 API 花费
```

> 不要跑 `npx uao`：npm 上那个名字属于无关的包，且 UAO 本身**尚未发布**到 npm（见下方安装参考）。DSH 打包安装、库方式接入和完整诊断项见 [docs/INSTALL.zh-CN.md](./docs/INSTALL.zh-CN.md)。

**关键文档：** [安装与诊断](./docs/INSTALL.zh-CN.md) · [更新通道与签名](./docs/UPDATE.zh-CN.md) · [兼容性矩阵](./docs/COMPATIBILITY.zh-CN.md) · [Benchmark 设计规范](./docs/BENCHMARK.zh-CN.md) · [Stage 2 实测报告](./RUN-REPORT.md)

在把 UAO 用于真实开销之前，先读下方「一句话」与 Stage 2 两节：省钱与负载形态强相关，528 行受控跑测给出了收益出现与不出现的确切位置。

---

## 一句话：它能帮你省钱吗？

**大白话：** UAO 装在你的 Agent 和模型 API 中间，专门掐掉三种浪费——同一段文字反复发送、没事发生也叫醒模型、模型在工具调用里自己跟自己死循环。它**不会**让模型变聪明，也已经救不了一个本来就便宜、或者本来就已经全部命中缓存的负载。

**下面每一个数字都是账单（你真掏的钱），取自上游返回的 `usage.cost`，不是 Token 降幅。** 这两个数差得很远，而 Token 降幅是会骗人的那个。

先看体积列，因为它不随服务商的缓存运气浮动。下面每一臂在 7 轮协议上都有 n≥2；"体积"就是同一批 token 按缓存未命中单价计出的价格，所以服务商侧的缓存波动伪装不成节省。

> **下面 22 模型表的来源与条件：** 7 轮协议，每臂 n=2–5，走 OpenRouter 且**未锁定服务商**（路由会漂移，部分账单列其实反映的是缓存运气），那一批测试未逐行记录 git rev。旧数字一个没删——对样本充分的模型，其结论已被下方 Stage 2 一节取代，全部对账见 [RUN-REPORT.md](./RUN-REPORT.md)。

| 模型 | 体积 ↓ | 账单 ↓ | n（基线/UAO） | 说明 |
|---|---:|---:|---:|---|
| `deepseek-v4-pro` | -27.3 % | **-56.9 %** | 3/3 | 账单赢，体积只有 -27 %；方差大——UAO 有一条成本是另两条的 3 倍，剔掉后是 -75 %，所以区间应读作 -57 %…-75 % |
| `glm-5.3` | -2.7 % | -39.7 % | 2/2 | 几乎全靠缓存活下来 |
| `claude-haiku-5.5` | -39.5 % | -32.5 % | 2/2 | |
| `seed-2-1-turbo` | -38.1 % | -32.3 % | 3/3 | |
| `gemini-3.8-flash` | -31.0 % | -32.0 % | 2/2 | |
| `gpt-6.1-sol` | -40.0 % | -31.3 % | 2/2 | |
| `claude-opus-5.5` | -45.6 % | -29.7 % | 2/2 | |
| `claude-sonnet-5.5` | -42.4 % | -29.3 % | 2/2 | |
| `kimi-k3` | -35.9 % | -26.0 % | 2/2 | |
| `mistral-small-2603` | -36.0 % | -18.2 % | 3/3 | |
| `muse-ember` | -52.7 % | -16.8 % | 2/2 | 体积降得最多，账单只排中游 |
| `grok-4.7` | -35.7 % | -15.4 % | 2/2 | |
| `gpt-6-luna` | -24.7 % | -14.1 % | 5/5 | |
| `muse-wonder` | -39.3 % | -12.7 % | 2/2 | |
| `mimo-v2.6-pro-ultraspeed` | -35.5 % | -11.1 % | 2/2 | |
| `qwen4-max` | -24.1 % | -10.1 % | 2/2 | |
| `hy4-preview` | -47.5 % | -9.6 % | 2/2 | 体积省下来的钱被缓存丢失吃回去了 |
| `gemini-4-hydrogen` | -6.1 % | -6.4 % | 3/2 | 命中率冻结守卫：两列都接近 0 |
| `grok-4.3` | ⚠ +8.2 % | -6.4 % | 2/2 | 体积倒退，账单仍降 |
| `mimo-v2.6-flash` | ⚠ +4.2 % | ⚠ +1.5 % | 2/2 | 两列都涨 |
| `hy4-flash` | ⚠ +6.7 % | ⚠ +16.4 % | 3/3 | 两列都涨，账单最差 |
| `deepseek-v4.1-flash`（我们修复前） | -33.9 % | ⚠ **+81.0 %** | 2/2 | 见下文 |
| **22 个模型的逐模型中位数** | **-35.6 %** | **-16.1 %** | | 19 个体积下降、19 个账单下降、18 个两列同时下降 |

上表 -16.1 % 是 22 个模型的逐模型 bill 中位数；下文 Stage 2 节的 -16.1 % 是 528 行全量汇总——数值相同、口径不同、数据不同，不可混同。

端到端，在一个 QQ 机器人形态的负载上（12 轮、锁定单一服务商）：

| 臂 | n | 每次运行账单均值 | 体积 ↓ |
|---|---:|---:|---:|
| baseline | 3 | $0.01235 | — |
| UAO | 4 | $0.00738 | -26.4 % |
| serialize-then-slim ceiling | 2 | $0.00716 | -38.6 % |

这就是 -40.2 % 的账单，对着 -42.0 % 的天花板：**UAO 是*贴着*天花板站着的，它没有超过天花板。**
谁报出更大的数字，谁报的是缓存，不是优化器。

## Stage 2（2026-11-29）：全量 528 行受控跑测

**条件：** 22 模型 × n=12 × 双臂，走 OpenRouter，**不锁定服务商**；代码状态 rev `c71fd28` + 一份未提交的 harness 差异；528/528 行约 8.5 小时跑完，fail=0、429=0；总支出 $16.8211；有效行（`turns===7 && !truncated && !fail && !invalid`）baseline 186 / treatment 182。完整方法与审计：[RUN-REPORT.md](./RUN-REPORT.md)。

**主结论 —— 双臂各≥12 条有效行的 10 个模型汇总 volume +0.3%、bill +0.4%（10 模型，每臂 12 有效行；逐模型 Δ 取中位数；逐模型值见下表与 [RUN-REPORT.md](./RUN-REPORT.md) 表 A）—— 近乎持平。** 先前印出的 -0.2% / +0.9% 与实测报告自己的表 A 自相矛盾，已订正。此前报告的 -35.6% volume 中位数在本轮未复现。

> **PROVENANCE（2026-11-29）：** 原始 results/run.jsonl 于 2026-11-29 被 `--dry-run` 误覆盖丢失；本文数字依据运行日志 stage2b-run.out.log 的 528 行逐行记录复核。
> 全量 -16.1% 可由日志复算；19 模型 -13.0% / -6.6% 依赖 turns==7 过滤、无法复算（运行日志 trunc=n 口径下，19 模型去掉 ds-v4-pro 为 -8.8% / -4.5%，20 模型中位为 -10.3% / -5.3%），仅按核定记录保留。
> 可复算/不可复算清单：[docs/SALVAGE-RECAPTURE.md](./docs/SALVAGE-RECAPTURE.md)。

逐模型（volume = 非缓存输入 token，bill = 美元；b/t = 每臂有效行数）：

| 模型 | b/t | volume 差 | bill 差 |
|---|---|---:|---:|
| anthropic/claude-haiku-5.5 | 12/12 | -0.3% | +0.6% |
| deepseek/deepseek-v4.1-flash | 12/12 | -11.9% | -6.0% |
| meta/muse-ember | 12/12 | +47.9% | +22.4% |
| meta/muse-wonder | 12/12 | +22.1% | +8.8% |
| openai/gpt-6-luna | 12/12 | +0.6% | +3.9% |
| openai/gpt-6.1-sol | 12/12 | +0.1% | +0.1% |
| qwen/qwen4-max | 12/12 | -25.3% | -10.5% |
| x-ai/grok-4.3 | 12/12 | -6.2% | -0.8% |
| x-ai/grok-4.7 | 12/12 | +0.6% | -1.0% |
| z-ai/glm-5.3 | 12/12 | +3.8% | +22.4% |

不进任何结论：`tencent/hy4-flash` 与 `tencent/hy4-preview`（每臂有效行 0；推理吃满 max_tokens=700 上限，几乎所有行截断）、`deepseek/deepseek-v4-pro`（baseline 有效行 0）。探索性数字，不作主结论：全量 528 行汇总 bill -16.1%（可由日志复算——此为 528 行全量汇总，非上文 22 模型逐模型中位数）；19 个可比模型中位数 volume -13.0% / bill -6.6%——探索值：原始 528 行数据已丢失、无法复算；运行日志 trunc=n 口径下，19 模型（去掉 ds-v4-pro）中位为 -8.8% / -4.5%（20 模型中位为 -10.3% / -5.3%）。


### 限制（本轮）

1. treatment 臂截断 19.7%，baseline 臂 17.4%（运行日志口径；原报告 22%/15% 无法由任何现存证据推出，已撤下），两臂不对称，可能向任一侧偏倚对比。
2. 被截断的输出更短，压低了 treatment 臂的实际生成与账单，其节省可能被高估。
3. OpenRouter 请求间跨服务商路由，价格与缓存行为随路由变化，A/B 差不能全部归因 UAO。
4. `correctness` 字段不可靠，不据其下任务正确率结论。
5. `no_thinking` 元数据本轮被无条件写入，无法由此证明其实际效果（代码已在跑测后修复，既有 528 行数据不变）。

**结论只留一句：** 省钱依赖 provider 绑定；在路由不可控的环境里，收益测不到。

## 什么时候它帮不上忙（装之前先看这段）

- **前缀缓存命中率很高时。** 如果上游已经替你缓存了约 99 % 的提示词，改写早期消息等于把便宜 50 倍的缓存读变成全价 miss。UAO 现在遇到这种会话会**冻结**而不是压缩（`cacheGuards`），诚实的结论是"不亏也不赚"。
- **提示词刚好处在缓存门槛以下时。** 低于厂商最小可缓存前缀时，压缩和缓存只能二选一。UAO 选缓存。
- **一个塞满事实的超大 JSON。** 无脑首尾截断会丢信息。我们实测过：账单 -32.9 %，但埋在输出里的 `TRACE_ID` 探针从 **1/1（不优化）掉到 0/1（优化后）**。已在 `f429f48` 修复——结构化内容不再被首尾切、ID 原样保留、任何截断都会显式标注 `MIDDLE OMITTED: N chars (this is NOT the full output)`。修复后尚未重新测量，表格里这一行保持"待定"。
- **目标不是省 Token。** Token 降 40 % 完全可能只换来账单降 5 %，甚至因为破坏前缀缓存而让账单**变高**。

## 同一个模型，可能有两套价目表

选策略时最致命的坑：在 OpenRouter 上，同一个 model id 可能挂着多个第三方节点，**缓存经济学完全相反**，而顶层 `pricing` 只是"表里第一个"。

| `deepseek/deepseek-v4.1-flash` 的路由 | miss : hit : out（每百万） | 缓存折扣 | 输出比 | UAO 判档 |
|---|---|---|---|---|
| 顶层（Wafer 节点） | $0.051 : $0.018 : $0.567 | 2.83× | 11.1× | output-first |
| Baidu / 官方节点 | $0.150 : $0.003 : $0.600 | **50×** | **4×** | **cache-protect** |
| DeepSeek 官方（人民币） | ¥1.00 : ¥0.02 : ¥4.00 | **50×** | **4×** | **cache-protect** |

所以 UAO 按 `(模型, 节点)` 二维解析价格；拿不到节点时，**取对缓存最友好的那套**。理由：猜错成"该压缩"的代价，比猜错成"该保缓存"高一个数量级。

## 为什么要有这一层

网关和 SDK——LiteLLM、各家官方客户端、挡在 vLLM / SGLang 前面的代理——在缓存这件事上把整条 prompt 当成一个不透明的字符串：前缀对上了就按缓存价计费，对不上就全价。这是**整条 prompt 粒度**的决定，而 agent 循环要的是**逐条记录**粒度的决定：*这条工具结果，值不值得为了后面十轮保持字节不变？*

UAO 把这个问题上移到判定层，用当前真正在计费的那张价目表来回答：拿缓存折扣（`miss ÷ hit`）与输出单价（`miss ÷ out`）比大小。折扣占优就保护前缀、原文照发；输出占优就压缩尾部，因为重生成比守住这块缓存便宜。于是同一套代码在一个模型上保护前缀、在另一个模型上收缩前缀——这恰恰说明该规则不能是网关里的一条固定策略，因为网关看见的永远只是不透明字符串。

这是**上游补齐之前的过渡补丁，不是提供商缓存的替代品**。UAO 不会凭空造出缓存，也不会承诺比官方价目表更低的账单；它只是不再白白丢掉提供商已经给出的折扣。这件事的长期归属在上游——请求体里应当有"逐段保护"的提示位。在那之前，需要一个同时看得见消息列表和价目表的层，这就是 [`src/core/cache-economics.js`](./src/core/cache-economics.js) 与工具输出留存存储存在的理由。等提供商提供了提示位接口，这一层就从"改写引擎"退化成"提示生成器"。

## 结果怎么读

三组数字回答的是三个不同问题，区别只在条件：QQ 机器人批（12 轮、**锁定单一 Baidu 节点**、rev `ade168e`、n=3/4/2 → 账单 -40.2%、体积 -26.4%）看的是路由固定时 UAO 的表现；Stage 2 批（528 行、OpenRouter、**不锁定**）看的是路由漂移时会发生什么（样本充分的主结论：volume +0.3% / bill +0.4%，即表 A 逐模型 Δ 的中位数）；全量 528 行汇总的 bill -16.1% 只能作为附录级证据，因为两臂截断不对称。三者不矛盾：UAO 的收益来自缓存定价路径，路由一变路径就消失——Stage 2 测出来的是「在那里看不到收益」，不是「省钱被推翻」。完整对账：[RUN-REPORT.md](./RUN-REPORT.md)。

## 局限性（诚实边界）

- 仅对 `role:"tool"` 的工具输出生效，`role:"user"` 消息一律不动。
- 单进程中间件：不做路由、不做密钥池、不做多租户配额。
- 未知模型会回退到保守价目表；需要精确请注入 `UAO_PRICE_TABLE`。
- 按节点定价依赖上游回报 `provider`；流式只有在上游把它放进 usage chunk 时才能观测到。
- 压缩账本在内存里且有上限：进程重启或条目淘汰后，某个会话可能要付一次前缀重建的钱。
- 多模态内容未经验证。
- 测量基础：22 模型批与 QQ 机器人批是 n=1–5 的方向性实验，不构成统计显著性；Stage 2 达到每臂 n=12，但它自身的限制已在上方单独列出。

## UAO 与现有工具的区别

现有主流方案主要解决**无状态单轮 Prompt 压缩**或**网关路由计费**；而长程运行的 Agent 在成本与可靠性上往往死在另一组问题上：

| 维度 | 现有主流工具局限 | Universal Agent Optimizer 差异化能力 |
|---|---|---|
| **KV-Cache 成本经济学** | 只看单轮 Token 压缩，容易破坏静态前缀导致缓存重建反超省钱收益 | **缓存感知成本门控（`src/core/cache-economics.js`）**：精确核算 `Net Savings = Baseline - (Optimized + Overhead + Cache Rebuild Penalty)`，净收益为负时自动阻断改写。 |
| **长会话生命周期** | 直接清空或丢弃摘要，缺少持久化校验与回滚 | **7 步事务性安全轮转（`src/core/session-lifecycle.js`）**：加锁 → `await` 沉淀 → 持久化校验 → 生成 Handoff → 切换会话 → 恢复验证 → 任一步失败全量回滚。 |
| **自主唤醒成本** | 轮询/心跳盲目调用全价模型 | **自主唤醒控制器（`src/core/invocation-controller.js`）**：事件去重、冷却与指数退避、预算门控，同时保证 `urgent` / `user_direct` 高优事件**永不拦截直通**。 |
| **工具治理与输出留存** | 每轮全量下发几十个工具 Schema；大输出直接暴力截断 | **工具治理（`src/core/tool-governance.js`）与原文留存存储（`src/core/tool-output-retention.js`）**：按场景/角色裁剪、死工具与重复失败循环熔断、压缩日志并支持按行/关键词无损召回。 |
| **多租户与作用域隔离** | 上下文扁平混放，易跨会话越权泄漏 | **Fail-Closed Scope ACL（`src/core/context-selector.js`）**：严格按租户、作用域、私密等级执行默认拒绝隔离。 |
| **第三方压缩器协同** | 多个压缩工具叠加抢改同一个前缀 | **单压缩器协调器 + 熔断降级（`src/plugins/compression.js`、`src/plugins/external-optimizer.js`）**：统一协调 Headroom、`context-compress`、RTK，故障时安全回退原文。 |

更多研究审计与设计细节可查阅 [`docs/`](./docs/)：
- [竞品技术审计](./docs/COMPETITOR_AUDIT.zh-CN.md)
- [架构差距分析](./docs/ARCHITECTURE_GAP_ANALYSIS.zh-CN.md)
- [差异化定位文档](./docs/DIFFERENTIATION.zh-CN.md)
- [通用化系统架构](./docs/ARCHITECTURE.zh-CN.md)
- [分层记忆架构说明（默认关闭 / 可选启用）](./docs/MEMORY_ARCHITECTURE.zh-CN.md)
- [安装与诊断指南](./docs/INSTALL.zh-CN.md)
- [兼容性矩阵](./docs/COMPATIBILITY.zh-CN.md)
- [Benchmark 设计规范](./docs/BENCHMARK.zh-CN.md)
- [演进路线图](./docs/ROADMAP.zh-CN.md)

---

## 成熟度细分

> [!IMPORTANT]
> **区分「本地已实测」「仅本地 Mock 验证」与「待开展真实外部联调」：**

- **已在本地环境完整实测验证（Node.js + Python 代理 + 包打包校验）：**
  - 核心引擎：`UniversalAgentOptimizer`、`cache-economics`、`model-prices`、`session-lifecycle`、`invocation-controller`、`tool-governance`、`static-context-dedup`、`tool-output-retention`、`context-selector`
  - 内置框架适配器：`BaseAgentAdapter`、`OpenAICompatibleAdapter`、`AnthropicAdapter`、`CustomAgentAdapter`、`MCPToolAdapter`、`LangGraphAdapter`
  - 可选状态接口与单压缩协调器：`NoopStateProvider`、`CompanionStateProvider`、`SingleCompressorCoordinator`
  - 可观测性与审计：`UniversalTokenLedger`、`CostTracker`、`CacheTracker`、`AuditLog`
  - 本地零依赖 HTTP 代理与 Python 客户端（`createProxyServer`、`python/uao_client.py`）对本地 HTTP 上游桩的端到端往返实测
  - CLI（`bin/uao.js`）、TypeScript 类型声明导出一致性（`types/index.d.ts`）、`npm pack` 打包产物安装验证，以及 v1 旧模块回归兼容测试
- **仅基于本地 Mock 验证（待真实外部环境联调）：**
  - 第三方插件适配器 `HeadroomPlugin`、`ContextCompressPlugin`、`RTKPlugin`（`src/plugins/external-optimizer.js`）：目前仅测试了本地 Mock HTTP/CLI 协议、熔断器开关与安全回退，尚未在 CI 中拉起真实外部服务联调。
  - 云端付费 LLM 实测对比：当前 Benchmark 均为 `simulated`（零真实 API 花费）；`empirical` 实证报告需后续接入真实可用 API 凭证后采集。
- **架构外置能力（不重复造轮子）：**
  - 多供应商 Key 池路由、商业账单结算网关（交给 LiteLLM 等 Gateway 层）。
  - 需要本地 GPU 推理的 Token 级模型打分压缩（如 LLMLingua）。

---

## UAO 不会做什么

- 不绕过模型服务商网页版或 App 的额度与访问限制。
- 不提供免费 API 额度或 API 密钥。
- 不保证固定比例的 Token 或费用节省。
- 不得以牺牲任务正确性、关键记忆、权限边界或用户数据为代价减少 Token。

---

## 生效契约

1. **只有 `role: 'tool'` 的工具输出会被压缩。** 放在 `role: 'user'` 消息里的工具结果不做处理，原样透传。
2. **未知模型必须注入单价表。** 没有单价条目的模型会静默套用默认（`deepseek-chat`）单价，导致净收益失真。`ratesAt()` 会返回 `unknownModel: true`，代理对每个模型在 stderr 只警告一次。请用 `UAO_PRICE_TABLE` 指向 JSON 文件（`{ "<model-id>": { "cacheMiss", "cacheHit", "cacheWrite", "output" } }`，单位 USD / 1M tokens；也接受 OpenRouter `/models` 的 `pricing` 字段）。设置 `UAO_PRICE_STRICT=1` 后，未命中任何模型时直接抛错而不是估算。
3. **改写历史会破坏厂商前缀缓存。** 任何对更早消息的改动都会使厂商的前缀缓存失效；在 Gemini 上的实测中缓存命中归零。请权衡压缩收益与损失的缓存折扣（参见跨厂商实测报告；报告在本仓库发布后补链接）。

代理的 `/metrics` 还会返回 `billing`（`requests`、`promptTokens`、`completionTokens`、`cachedTokens`、`cost`），数据来自上游返回的真实 `usage`，可用来核对 UAO 的估算与真实账单。

---

## 支持的集成方式与兼容性矩阵

宿主接入前请看[任务回执、前置条件与参考配置](./docs/TASK-ACCOUNTING.zh-CN.md)。
[真实数据回放结果](./benchmarks/task-accounting/RESULTS.zh-CN.md)覆盖 10,448 条用量回执、2,786 条工具观测和三组留存配置。
运行 `node docs/task-example.mjs` 可离线验证拒绝、付费回退和重复回执。

完整各路径状态（`Verified`、`Partial`、`Mock-only`、`Unsupported`、`Planned`）请见 [兼容性矩阵](./docs/COMPATIBILITY.zh-CN.md)。

- **核心 API（`universal-agent-optimizer`）**：框架无关的 Node.js（`>=20.0.0`）ESM 库——全部核心模块已验证。
- **本地 HTTP 代理（`uao proxy`）**：兼容 OpenAI / Anthropic / DeepSeek 的透明代理（默认绑定 `127.0.0.1`）——Token 账本、缓存门控与外部优化器协调已验证；主动唤醒控制、事务性会话轮转与身份感知 ACL 需要 Agent 框架提供集成信号。
- **DSH Bundle 适配器（[`packages/dsh-bundle`](./packages/dsh-bundle/README.zh-CN.md)）**：独立的 `universal-agent-optimizer-dsh` 包，提供 `dsh.bundle.patch` -> `cordis.patch.yml`——已在 `@deepseek-ai/dsh@0.2.1-rc.5` 上完成验证。

---

## 安装参考与集成模式

> [!NOTE]
> `universal-agent-optimizer`（`2.0.0-alpha.2`）**尚未发布**到 npm，且 npm 上无作用域包名 `uao` 属于另一个无关的 `0.0.0` 包。**请勿运行 `npx uao ...`**。发布前请使用本地克隆或打包 `.tgz`（详见 [安装与诊断指南](./docs/INSTALL.zh-CN.md)）。

### 1. CLI 命令行模式（`uao setup`、`uao doctor`、`uao proxy`、`uao uninstall`、`uao update`）

```bash
git clone https://github.com/chthollynotaserious-afk/Universal-Agent-Optimizer.git
cd Universal-Agent-Optimizer

# 交互式/引导安装（安全默认值：仅绑定 127.0.0.1、环境变量读取凭据、写入前自动备份）
node bin/uao.js setup --mode proxy --upstream https://api.openai.com --yes

# 环境与安装状态诊断（支持人类可读双语输出或 --json）
node bin/uao.js doctor --json

# 只检查 alpha 更新；只有显式执行 update 才会安装
node bin/uao.js update --check
node bin/uao.js update --channel alpha

# 启动本地透明 HTTP 代理（兼容 OpenAI / DeepSeek / Anthropic / Ollama 等）
node bin/uao.js proxy --upstream https://api.openai.com --port 8787 --provider openai

# 运行 10 场景零费用模拟 Benchmark
node bin/uao.js benchmark

# 花钱之前先检查发布基准计划（runs / costN12USD / 预算合计）
node bin/uao.js plan check

# 由该计划驱动的真实计费 A/B 跑测；--dry-run 零请求，只写 NDJSON 排期
node bin/uao.js run --plan --dry-run
node bin/uao.js run --plan benchmark/plan.full.json --output ./results/run.jsonl

# 查看 JSONL Token 账本统计
node bin/uao.js inspect-ledger ./data/ledger.jsonl

# 安全卸载（默认保留 Token 账本与用户自建文件）
node bin/uao.js uninstall --yes
```

更新清单协议和镜像构建步骤见[更新通道说明](./docs/UPDATE.zh-CN.md)。`uao update` 不会自动运行。
`--check` 只读取更新清单；`--channel alpha|stable` 选择更新通道
（默认 alpha）；`--auto` 是脚本显式调用的无交互模式，不会启动后台更新器。更新源顺序在
`src/cli/update-sources.js` 中配置：先静态镜像，再 GitHub Releases，按顺序回退。Git 快进更新或
压缩包替换前都必须验证清单中的 SHA-256。可用 `UAO_UPDATE_MIRROR_URL` / `UAO_UPDATE_RELEASE_URL`
覆盖更新源地址。

---

## 安全模型与默认安全策略

- **默认仅监听回环地址：** `uao setup` 与 `uao proxy` 默认绑定 `127.0.0.1`（除非显式指定，绝不默认绑定 `0.0.0.0`）。
- **配置不落盘明文密钥：** API Key 通过环境变量（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`）读取，并在诊断输出中自动脱敏。
- **自动备份与可逆卸载：** `uao setup` 与 `uao uninstall` 在修改或移除前都会自动备份已有配置文件；默认绝不删除 Token 账本或用户自建配置，除非显式传入 `--purge-data --confirm-purge`。

---

### 2. JS / TypeScript 嵌入式中间件模式

```js
import { UniversalAgentOptimizer } from 'universal-agent-optimizer';

const optimizer = new UniversalAgentOptimizer();

const result = await optimizer.optimizeRequest({
  model: 'deepseek-chat',
  sessionId: 'session-1',
  scene: 'coding',
  tools: [
    { name: 'read_file', description: 'Read file lines' },
    { name: 'billing_export', description: 'Export invoice' },
  ],
  messages: [
    { role: 'system', content: 'You are a concise coding assistant.' },
    { role: 'user', content: 'Inspect src/index.js for exports.' },
  ],
  invokeUpstream: async (preparedPayload) => {
    // 使用 preparedPayload.messages 与 preparedPayload.tools 调用你的模型客户端
    return {
      content: 'Done.',
      usage: { prompt_tokens: 1200, prompt_cache_hit_tokens: 900, completion_tokens: 45 },
    };
  },
});

console.log(result.telemetry);
```

### 3. 本地透明 HTTP 代理 + Python 客户端模式

```js
import { createProxyServer } from 'universal-agent-optimizer';

const proxy = createProxyServer({
  upstreamBaseUrl: 'https://api.openai.com', // 也可指向 DeepSeek / Anthropic / Ollama / vLLM
});

proxy.listen(8787, '127.0.0.1');
// 暴露路由：POST /v1/chat/completions | POST /v1/messages | GET /health | GET /metrics
```

Python 3.9+ 零依赖客户端及 OpenAI SDK / LangGraph 接入示例见 [python/README.zh-CN.md](./python/README.zh-CN.md) 与 [python/uao_client.py](./python/uao_client.py)。

---

## 仓库目录结构

```text
bin/
└── uao.js                           # CLI 入口（proxy / benchmark / inspect-ledger）
python/
├── uao_client.py                    # 零依赖 Python 3.9+ HTTP 代理客户端
└── README.md                        # Python / OpenAI SDK / LangGraph 接入指南
types/
└── index.d.ts                       # 与 src/index.js 导出完全对齐的 TypeScript 类型声明
src/
├── index.js                         # v2 Universal Agent Optimizer 主导出入口
├── model-prices.js                  # 兼容旧版 token-ledger 导入的垫片文件
├── core/
│   ├── optimizer.js                 # prepareRequest / afterResponse / optimizeRequest 主编排
│   ├── cache-economics.js           # 厂商缓存配置画像与净省钱成本门控
│   ├── model-prices.js              # 多厂商 USD 与旧版 CNY 费率表 + 用量归一化
│   ├── session-lifecycle.js         # 7 步事务性安全会话轮转与回滚状态机
│   ├── invocation-controller.js     # 事件去重、冷却退避、预算门控与紧急直通旁路
│   ├── tool-governance.js           # 场景/角色工具裁剪、Schema 哈希与死工具熔断
│   ├── tool-output-retention.js     # 大工具输出本地无损留存与按行/关键词召回
│   ├── static-context-dedup.js      # 领域无关的静态上下文指纹去重
│   └── context-selector.js          # 多租户 Fail-Closed Scope ACL 记忆/证据筛选
├── adapters/                        # OpenAI / Anthropic / Custom / MCP / LangGraph 适配器
├── plugins/                         # StateProvider、SingleCompressorCoordinator、外部优化器插件
├── observability/                   # TokenLedger、CostTracker、CacheTracker、AuditLog
├── proxy/server.js                  # 零依赖本地 HTTP 透明代理
└── *.js                             # 保留完整兼容性的 v1 旧版模块
tests/
├── unit/                            # 核心引擎、CLI 与类型覆盖率单元测试
├── integration/                     # 多框架模拟 Agent、HTTP 代理、Python 客户端与 Benchmark 集成测试
├── regression/                      # v1 旧模块兼容与回归测试
└── benchmark/run-benchmark.mjs      # 10 场景零费用模拟 Benchmark 运行器
scripts/                             # 内部历史生产工具——不随 npm 包发布，请勿运行（见 scripts/README.zh-CN.md）
tests/benchmark/empirical/results/   # 原始 Benchmark 运行输出——不随 npm 包发布
docs/                                # 竞品审计、架构设计、Benchmark 规范与演进路线图
```

---

## 模拟 Benchmark 结果汇总（`S1`–`S10`）

> **口径说明：** 下表数据由 `npm run benchmark`（`node tests/benchmark/run-benchmark.mjs`）在 **SIMULATED 模式（零真实 API 消费）** 下运行测得，用于确定性验证成本核算模型、缓存击穿保护、唤醒拦截、工具输出留存与事务轮转逻辑；**不代表真实线上 API 实测账单**。

| 场景 | 模型 | 基线成本 | 优化后成本 | 净节省 | TaskOK | 回归率 | 额外开销 |
|---|---|---:|---:|---:|---:|---:|---:|
| S1: 常规多轮对话（10 轮） | `deepseek-chat` | \$0.00626 | \$0.00557 | 11.1% | 100% | 0% | 12.89ms |
| S2: 超长会话压缩与轮转（60 轮） | `deepseek-chat` | \$0.23480 | \$0.03602 | 84.7% | 100% | 0% | 5.69ms |
| S3: 多轮工具调用与循环熔断 | `gpt-4o-mini` | \$0.01122 | \$0.00285 | 74.6% | 100% | 0% | 1.87ms |
| S4: 大工具输出留存与精准召回 | `claude-sonnet-4` | \$0.06099 | \$0.01089 | 82.1% | 100% | 0% | 0.93ms |
| S5: 长程编程 Agent（30 步 / 80 工具） | `claude-sonnet-4` | \$0.19689 | \$0.17131 | 13.0% | 100% | 0% | 4.19ms |
| S6: 多 Agent 协同与 Scope ACL 隔离 | `gpt-4o-mini` | \$0.00324 | \$0.00162 | 50.0% | 100% | 0% | 0.48ms |
| S7: 自主唤醒节流（50 次触发 / 5 次紧急） | `deepseek-chat` | \$0.34190 | \$0.04103 | 88.0% | 100% | 0% | 0.45ms |
| S8: 会话轮转与恢复校验 | `deepseek-chat` | \$0.00335 | \$0.00051 | 84.6% | 100% | 0% | 0.17ms |
| S9: 跨作用域检索隔离 | `gpt-4o-mini` | \$0.00065 | \$0.00012 | 82.2% | 100% | 0% | 0.18ms |
| S10: 主/辅混合模型路由 | `claude-sonnet-4` | \$0.05100 | \$0.01959 | 61.6% | 100% | 0% | 0.03ms |

---

## 真实计费实测结果（2026-11-28，OpenRouter）

> **与上表的关系：** 上表是 SIMULATED（证明核算逻辑），本节是**真钱实测**（证明账单）。两套数字口径不同，不可混用。
> 口径：方向性冒烟测试，每臂 n=1~2，不构成统计显著结论；省额全部来自上游实收 `usage.cost` 与自算「无缓存假设成本」；**UAO 自己的 metrics 不参与核算**（代理路径上 `metrics.costComparison.steps` 恒为 0）。
>
> **重叠处已被取代：** 本节是更早、更窄的一轮：12 轮编码 Agent、9 个模型。与本文件开头 22 模型 7 轮表重叠之处，以开头那张表为准；对样本充分的模型，上方 Stage 2 一节又取代前两者。保留它是因为保真探针（`TRACE_ID` 召回）和「Kimi 输出贵 83×」这条教训只在这里有。

场景：12 轮编码 Agent，3KB 静态 system，3 段 3.9KB `role:'tool'` 输出，第 10 轮追问第 2 段中的 `TRACE_ID`（信息保真探针）。
每跑独立 nonce 冷启动，循环间交替 A/B 顺序。

| 模型 | 无缓存假设成本降幅 | 真实账单降幅 | 输入 token 降幅 | 优化后缓存命中 | 正确性 |
|---|---:|---:|---:|---:|---|
| `deepseek/deepseek-v4-pro` | 38.0% | **50.2%** | -46% | 10880 | **1/2** |
| `openai/gpt-6-luna` | 41.0% | 27.6% | -48% | 11024 | 2/2 |
| `google/gemini-4-hydrogen` | 37.9% | **6.7%** | -46% | **0**（基线 11308） | 2/2 |
| `anthropic/claude-sonnet-5.5` | 29.3% | 29.3% | -42% | 0（基线 0） | 2/2 |
| `z-ai/glm-5.3` | 14.1% | 39.7% | -41% | 9216 | 2/2 |
| `moonshotai/kimi-k3` | **-11.3%** | 26.0% | -34% | 14208 | 2/2 |
| `openai/gpt-6.2-astra` | 43.7% | 34.3% | -47% | 11457 | 1/1 |
| `anthropic/claude-fable-5.2` | 25.5% | 25.5% | -36% | 0 | 1/1 |
| `google/gemini-4-neon` | 36.3% | **8.9%** | -44% | **1050**（基线 11358） | 1/1 |

**怎么读这张表（重要）**

1. **两列省幅的差 = 缓存损失。** `无缓存假设成本`只反映「请求被压缩了多少」；`真实账单`才是你付的钱。
   两者之差，就是改写历史导致厂商前缀缓存失效的代价。
2. **对 Gemini 基本无效**：基线缓命中 11.3k token，优化后归零，token 省 46% 但账单只省 6.7%/8.9%。
3. **对 Kimi K3 可能是负收益**：无缓存口径成本反升 11.3%，因为压缩后输出从 1794 涨到 2634 token，
   而它的输出单价是输入的 83 倍。**对输出贵、输入便宜的模型，压缩反而亏。**
4. **Claude 最干净**：本来就没有前缀缓存参与（需显式 `cache_control`），省幅 = token 省幅。
5. **有功能风险**：`deepseek-v4-pro` 2 跑里 1 跑丢了 `TRACE_ID`。省钱不能拿信息保真换。

**生效契约（本轮实测确认，文档此前缺失）**

- 只有 `role:'tool'` 的工具输出会被压缩；同样的内容放进 `role:'user'` **完全不动**（no-op）。自建 Agent 必须用标准 tool 消息。
- 未知模型必须注入单价表：内置表对未识别模型**静默回退到 `deepseek-chat` 单价**（仅 `estimated:true` 提示），
  核算会失真到数量级（Kimi 差 83 倍）。本仓库测试脚本通过 `priceTable` 注入真实单价绕开此点。
- 改写历史会破坏厂商前缀缓存；是否需要，请按上表按模型决策，不要全局开。

复现：`node tests/benchmark/empirical/real-ab.mjs --mock --cycles 1`（零成本验管线），
详表见 [`tests/benchmark/empirical/REPORT-2026-11-28.zh-CN.md`](./tests/benchmark/empirical/REPORT-2026-11-28.zh-CN.md)。

### 被排除的模型：`benchmark/plan.full.json` 中 `runs: 0` 的条目

发布计划跑 22 个模型、每臂 12 次，合计 \$16.3812 USD，在 $15.02 余额 + $2.00 自动充值之内。下面 **11 个** id **仍留在文件里**，只是 `runs: 0` 并写明原因——它们每一个都已经在 `real-*.jsonl` 里出现过，缺口是量出来的，不是猜的。（`real-*.jsonl` 里一共出现 33 个不同的 model id：22 个有预算记录，就是下面这 11 个没有；计划只列数据里真出现过的 id，不为了凑整数凭记忆补。）`uao plan check` 会拒绝 `runs: 0` 却没有 reason 的条目；`npm run accept` 会把下表与 plan 双向比对，数量不可能悄悄漂移。

<!-- uao:plan-exclusions:start -->
| 模型 | 为什么不在 22 个之列（`reason` 原文照抄 `benchmark/plan.full.json`） |
| --- | --- |
| `amazon/nova-premier-v1` | no-data: qualifying records base=0/uao=0 (<2 per arm); raw rows seen=2 |
| `anthropic/claude-fable-5.2` | no-data: qualifying records base=1/uao=1 (<2 per arm); raw rows seen=2 |
| `baidu/ernie-light-dt-1.0-intl` | no-data: qualifying records base=1/uao=1 (<2 per arm); raw rows seen=2 |
| `cohere/command-a-plus` | no-data: qualifying records base=1/uao=0 (<2 per arm); raw rows seen=2 |
| `google/gemini-4-neon` | no-data: qualifying records base=1/uao=1 (<2 per arm); raw rows seen=2 |
| `kimi-k3` | no-budget-record: 5 run-row(s) in real-*.jsonl (real-moonshot-kimi-k3-1643.jsonl) as vendor=moonshot, billed by balance delta rather than the OpenRouter price table, and it has no cost_n12 entry in budget-n12.json — its spend cannot be budgeted by this plan |
| `meta-llama/llama-4-maverick` | no-data: qualifying records base=1/uao=1 (<2 per arm); raw rows seen=2 |
| `minimax/minimax-m2.7` | no-data: qualifying records base=3/uao=0 (<2 per arm); raw rows seen=6 |
| `nvidia/nemotron-3-ultra-550b-a55b` | no-data: qualifying records base=1/uao=1 (<2 per arm); raw rows seen=2 |
| `openai/gpt-6.2-astra` | no-data: qualifying records base=1/uao=1 (<2 per arm); raw rows seen=2 |
| `stepfun/step-5-preview` | no-data: qualifying records base=1/uao=1 (<2 per arm); raw rows seen=2 |
<!-- uao:plan-exclusions:end -->


---

## 本地开发与测试

环境要求：**Node.js >= 20.0.0**（可选 **Python >= 3.9** 用于运行 Python 代理集成测试；无第三方包依赖）。

```bash
# 运行全部单元测试、集成测试与 v1 回归兼容测试
npm test

# 分类执行测试
npm run test:unit
npm run test:integration
npm run test:regression

# 运行 10 场景零费用模拟 Benchmark
npm run benchmark

# 校验发布计划与"零请求"排期（不发任何 API 请求）
npm run plan:check
npm run plan:dry-run

# 验收套件 A–G：计划形态、预算合计、NDJSON 排期、分位数 / 置信区间算法
npm run accept
```

`npm run accept` 是发布闸门：它把 `benchmark/plan.full.json` 当作唯一事实来源，重算 `Σ costN12USD × runs/12`，
并验证 `uao run --plan --dry-run` 在不碰网络的前提下产出 528 行 NDJSON（baseline 264 / treatment 264）。

---

## 开源协议

MIT——可以干什么，不可以干什么：

**可以：** 商业使用、修改、私有部署、二次分发、嵌进闭源产品。保留版权声明与 `LICENSE`。
**不可以：** 声称作者为你的产品背书；把"-50 %"当成任意模型/任意负载的通用保证；删掉 `LICENSE` 后声称原创；不重新测量就把本仓库的实测数据当成你产品的成绩。
