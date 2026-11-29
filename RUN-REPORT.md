[English](RUN-REPORT.en.md) | [简体中文](RUN-REPORT.md)

# Stage 2 实测：完整样本账单下降，较充分样本近乎持平

1. 本轮按计划完成 528/528 行，历时约 8.5 小时，fail=0、429=0；总花费 $16.8211，比计划 $16.3812 高 2.7%。
2. 按全部记录汇总，treatment 账单低 16.1%，但两臂截断率不对称，这个总差值不能直接当作可靠节省。
3. 两臂各至少 12 条的 10 个模型汇总为 volume +0.3%、bill +0.4%（逐模型 Δ 取中位数，逐模型值见 §3 表 A）；先前印出的 -0.2% / +0.9% 与本报告自己的表 A 自相矛盾，已订正。本轮**未复现**此前报告的 -35.6% volume 中位数。

## 1. 摘要

- **主结论（10 模型，逐模型 Δ 中位数口径）**：在双臂各≥12 条有效行的 10 个模型上，volume（输入 token）**+0.3%**、bill **+0.4%** —— **近乎持平**，幅度都在噪声量级；先前印出的 -0.2% / +0.9% 与本报告自己的表 A 自相矛盾，已订正。UAO 在样本充分模型上未复现此前报告的 -35.6% volume 中位数节省。
- 本轮近乎持平仅指**路由不可控的 OpenRouter 跑测**；锁定 provider 的真实会话实测确实省了钱（账单 -40.2%，见 §5，非受控）。
- 全量 528 行汇总的 bill -16.1% 主要由**样本不足的长尾模型与两臂不对称截断**驱动（见 §2/§6），作为探索性数字保留在附录，**不是主结论**。
- tencent/hy4-flash 与 tencent/hy4-preview 有效行均为 0，不进任何汇总或中位数（§4）。

## 2. 实验规模与账单

| 项 | 值 |
|---|---|
| 计划 | benchmark/plan.full.json：22 模型 × n=12 × 2 臂 = 528 行 |
| 实际 | 528/528 行原数据曾全部落盘于 results/run.jsonl（1.03MB），该文件已于 2026-11-29 丢失（见 §7）；计划内请求全部发出 |
| 时间 | 2026-11-29 00:30:23 → ~09:06，约 8.5h（rpm=10 节流） |
| fail / 429 | 0 / 0（fail=传输层失败；行级截断另计，见 §6） |
| 账单 | Σbill_usd=$16.8211（与 OpenRouter 用量记录独立核对一致）；计划 $16.3812，+2.7%；红线 $19.5（主人后批）未触 |
| 余额 | 收尾时仍有剩余余额，此后零新请求 |

全表有效行合计（§3/§4 口径）：**baseline 186 / treatment 182**，各约为 264 的 70%；仅 10 个模型达到双臂每臂 n=12（表 A）。

## 3. 主要结果（表 A：两臂各≥12 有效行的模型，master 核定口径）

**核定汇总（逐模型 Δ 取中位数）：volume +0.3%、bill +0.4%。** 先前印出的 -0.2% / +0.9% 与本报告自己的表 A 自相矛盾，已订正。

> **PROVENANCE（2026-11-29 订正）：** 原始 results/run.jsonl 于 2026-11-29 被 `--dry-run` 误覆盖丢失；本报告数字依据运行日志 stage2b-run.out.log 的 528 行逐行记录复核；可复算/不可复算清单见 [docs/SALVAGE-RECAPTURE.md](./docs/SALVAGE-RECAPTURE.md)。

方向解读：两列逐模型 Δ 的中位数为 +0.3% / +0.4%，幅度均在噪声量级——主结论即近乎持平、无系统性节省；正负混杂源于逐模型缓存命中率的两向抖动（模型层分化见下文）。

**核定逐模型表（全文唯一一套逐模型数字）**。口径：`turns===7 && !truncated && !fail && !invalid`，每臂先算行均值再比较；volume = 非缓存输入 token（tokensIn - cached），bill = `bill_usd`。此口径下双臂有效行均 ≥12 的模型恰为 10 个：

| 模型 | b/t | volume 差 | bill 差 |
|---|---|---|---|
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

数字解读（方向）：
- 下行省费模型（deepseek-v4.1-flash -11.9%/-6.0%、qwen4-max -25.3%/-10.5%、grok-4.3 -6.2%/-0.8%）：瘦身与缓存命中收益兑现。
- 上行模型（muse-ember +47.9%/+22.4%、muse-wonder +22.1%/+8.8%、glm-5.3 +3.8%/+22.4%）：原始输入量基本未变，是 treatment 臂因 provider 漂移丢失缓存命中、输入按全价计费所致——与 §5「路由一变收益消失」互为表里。
- 持平模型（haiku-5.5、luna、sol、grok-4.7）：差值在噪声范围。
- deepseek/deepseek-v4-pro 不入表 A：核定口径 baseline 有效行为 0（见 §4）。

## 4. 低样本与出局模型（探索性，不作结论）

计数与表 A 同一口径（`turns===7 && !truncated && !fail && !invalid`；b/t 列为有效行数，截断列为 b/t 各自截断行数）。

| 模型 | 有效行 b/t | 截断行数 b/t | 备注 |
|---|---|---|---|
| moonshotai/kimi-k3 | 11/12 | 1/0 | 核定口径下 baseline 差 1 条未满，不入表 A |
| anthropic/claude-opus-5.5 | 7/5 | 2/3 | 低样本 |
| anthropic/claude-sonnet-5.5 | 3/6 | 5/4 | 低样本 |
| bytedance-seed/seed-2-1-turbo | 6/4 | 4/6 | 低样本 |
| deepseek/deepseek-v4-pro | **0/2** | 12/12 | 核定口径 baseline 有效=0：全部行涉跨提供商路由（Relace/Baidu/StreamLake 混合）且半数截断；不进结论 |
| google/gemini-3.8-flash | 8/5 | 4/7 | 低样本 |
| google/gemini-4-hydrogen | 4/4 | 8/7 | 低样本 |
| mistralai/mistral-small-2603 | 5/4 | 5/8 | 低样本 |
| xiaomi/mimo-v2.6-flash | 10/9 | 1/2 | 低样本 |
| xiaomi/mimo-v2.6-pro-ultraspeed | 12/11 | 0/1 | treatment 差 1 条未满 |
| **tencent/hy4-flash** | **0/0** | 12/11 | max_tokens=700 下推理吃满、正文截断；enable_thinking 固化字段仅在探针锁定的 Fireworks 节点有效，全量不锁路由时其余提供商不理该字段。不进结论 |
| **tencent/hy4-preview** | **0/0** | 12/12 | 同上，无一幸存 |

> 注：截断行数一列中仅 3 格已按运行日志 stage2b-run.out.log 校正（hy4-flash 11/12→12/11、gemini-3.8-flash 4/5→4/7、mistral-small-2603 4/7→5/8），其余沿用原口径、无法由现存日志复算。

上述模型不进结论、中位数与均值；其信号（若引用）只能作为下一轮实验的先验线索。

## 5. 既有实测与真实使用（非受控）

1. **受控跑测之外，既有的真实会话实测**：QQ 机器人 12 轮对话、锁定 Baidu 单节点、rev ade168e、n=3/4/2 → 账单 **-40.2%**、体积（no-cache）**-26.4%**；同批天花板 **-42.0% / -38.6%**，即实测贴着天花板。
2. **主人自述**：日常实际使用中确实省了钱——这是事实（定性事实，无 A/B 对照，不加百分比）。
3. **为什么与今天这轮不矛盾**：今天的跑测走 OpenRouter，provider 路由漂移不可控；UAO 的收益来自缓存定价路径，路由一变收益消失。所以今天的结果不是「推翻省钱」，而是「在路由不可控的环境里测不到」。
4. **结论一句话**：UAO 值得用，但要绑定 provider；换到路由漂移的环境，省不下来。

## 6. 局限性

1. treatment 截断 19.7%、baseline 17.4%（运行日志口径；原报告 22%/15% 无法由任何现存证据推出，已撤下），两臂完成情况不对称，比较可能偏向任一侧。
2. 输出被截短会减少 treatment 的实际生成量和账单，其账单节省可能被高估。
3. 请求可能走不同 provider 路由，价格与缓存行为随路由变化，A/B 差异不全由 UAO 引起。
4. `correctness` 字段不可靠，不能据此宣称任务正确率。
5. `no_thinking` 元数据被无条件写入，其他模型也会显示该设置，不能证明实际生效。

## 7. 附录（非主结论）

- **全量 528 行汇总**：bill -16.1%、volume -13.8%（原值；运行日志同口径为 -14.38%，差 0.6pp，因体积口径为 in-cached 而非 Σ(prompt-cached)，原始数据已丢失无法收敛，故不可复算）——受 §6 不对称截断与长尾低样本驱动，**不能直接当作可靠节省**。
- **19 模型中位数**：volume -13.0%、bill -6.6%（master 核定口径）——**同样不是主结论**；探索值：原始 528 行数据已丢失、无法复算；运行日志 trunc=n 口径下，19 模型（去掉 ds-v4-pro）中位为 volume -8.8%、bill -4.5%（20 模型中位为 volume -10.3%、bill -5.3%）。样本充分组（§3）已表明近乎持平。
  - PROVENANCE（2026-11-29）：原始 results/run.jsonl 于 2026-11-29 被 `--dry-run` 误覆盖丢失，本文数字来自运行日志 stage2b-run.out.log 的逐行记录；-13.0% / -6.6% 依赖 turns==7 过滤，仅按核定记录保留。可复算/不可复算清单见 [docs/SALVAGE-RECAPTURE.md](./docs/SALVAGE-RECAPTURE.md)。
- 数据与脚本：results/run.jsonl（原件 528 行真实数据已于 2026-11-29 被 dry-run 覆盖丢失；results/QUARANTINE-DONOTCOMMIT/run.dryrun-quarantine-20261129.jsonl 仅为 dry 内容留证）；审计脚本 master10-verify.cjs / probe-vol.cjs / tableb-strict.cjs（仓库外，本次核定口径复现审计：表 A 十行 volume/bill 全部按核定口径复算吻合）、stage2b-run.out.log（harness 原生 per-model 与 provider 漂移表）。
- 已知脚本瑕疵：958 行 USE 无条件打印、尾行 `budget=$undefined`、harness「空 content 自动重试 2 次」计入账单（本轮未触发）。
- real-ab.mjs 固化 diff（+12/-4：no_thinking 元数据改为仅在实际应用的行写入）随本报告一并提交推送；本轮已产出的 528 行数据元数据仍为无条件写入，见 §6 局限性第 5 条。
