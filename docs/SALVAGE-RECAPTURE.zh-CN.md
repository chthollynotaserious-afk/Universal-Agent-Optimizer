[English](SALVAGE-RECAPTURE.md) | [简体中文](SALVAGE-RECAPTURE.zh-CN.md)

# RECAPTURE：从仓外运行日志 stage2b-run.out.log 抢救 Stage 2 数字
（只读；未动 uao/；脚本：salvage/parse.cjs、parse2.cjs；纯 ASCII）

## 源事实
- 528 行逐行记录「[c1..c12] model arm ... bill_usd nocache in out cached trace quota trunc total」：每轮 44 行 × 12 轮 = 22 模型 × 2 臂 × 12。无重复，无重试。
- 模型字符串：日志中只出现 "moonshotai/kimi-k3"，不出现裸写的 "kimi-k3"。
- 存在字段：bill_usd、nocache$、in、out、cached、trace、trunc（n | Y/empty-content）、provider、DRIFT 标记。
- 缺失字段：turns、fail、invalid、truncated（JSON 标志）、log[i] 逐轮 prompt/cached、correctness、no_thinking、rpm。

## 与 RUN-REPORT.md 的比对（容差 1% 相对）
| 条目 | 报告值 | 日志推算 | 结论 |
|---|---|---|---|
| 行数 | 528 | 528 | 一致 |
| bill_usd 总和 | $16.8211 | $16.82112 | 一致 |
| 全行 bill 差 | -16.1% | -16.11% | 一致 |
| 全行 volume 差（in-cached） | -13.8% | -14.38% | 不一致，差 0.6pp（报告 volume = sum log[i].prompt-cached，日志只有 tokensIn-cached 合计） |
| trunc 计数 baseline/treatment | 15% / 22% | 46/264=17.4% / 52/264=19.7% | 不一致；日志 trunc 标志的口径比报告的 truncated 更窄 |
| 有效行 b/t | 186 / 182 | 218 / 212（仅 trunc=n） | 无法核验：turns==7 / fail / invalid 不在日志里 |
| 表 A 10 模型（haiku、ds-flash、ember、wonder、luna、sol、qwen4、grok-4.3、grok-4.7、glm-5.3）逐模型 volume/bill | 见报告 §3 | 与表内一致（0.1pp 内） | 一致（10 行全部；对它们 trunc=n 过滤即可） |
| 表 A 成员数（10 模型） | 10 | 日志按 trunc=n 得 13 个 ≥12 有效行（多出 kimi-k3 12/12、mimo-flash 12/12、mimo-ultraspeed 12/12） | 无法核验（报告经 turns!=7/其他条件剔除，日志显示不出） |
| §4 有效行计数：kimi 11/12、opus 7/5、sonnet 3/6、seed 6/4、mimo-flash 10/9、mimo-ultra 12/11、gemini-3.8 8/5、gemini-4 4/4、mistral 5/4、ds-v4-pro 0/2 | 如报告所述 | 日志 trunc=n：kimi 12/12、opus 12/11、sonnet 7/9、seed 11/11、mimo-flash 12/12、mimo-ultra 12/12、g3.8 10/5、g4 8/10、mistral 7/4、ds-v4-pro 7/5 | 无法核验（差异都在 turns/invalid 行，日志缺该字段） |
| tencent hy4-flash / hy4-preview：0 有效 | 0/0 | trunc=Y 每臂 11-12 of 12；hy4-flash treatment 有 1 行 trunc=n | 相符（那 1 行大概率死于 turns/invalid；不可证） |
| 10 模型聚合 volume -0.2%、bill +0.9% | -0.2 / +0.9 | 由报告 10 行推算：每臂均值求和取比 +2.3% / +3.1%；逐模型 Δ 中位 +0.3% / +0.4%；Δ 均值 +3.1%；本文件复算逐模型 Δ 中位 +0.33% / +0.36% | 已订正（2026-11-29）：RUN-REPORT 改为 +0.3% / +0.4%；已试的任何聚合法都不能复现原头条对值 |
| 19 模型中位 volume -13.0%、bill -6.6% | -13.0 / -6.6 | 仅 trunc=n：20 模型 -10.3% / -5.3%；19 模型（去 ds-v4-pro）-8.8% / -4.5% | 无法核验（依赖 turns==7 过滤） |

## 日志无法恢复的东西
- turns==7、fail、invalid：没有有效行过滤 → 一切「有效行」计数、表 A 成员、19 模型中位数都无从核验。
- log[i] 逐轮 prompt/cached：volume 只能用 in-cached 近似；全行数字上可见 0.6pp 漂移。
- 逐行 bill 与 in/cached 都可恢复，所以所有全行数字（bill 总额、bill 差、逐模型/臂合计）都可恢复。

## 逐模型/臂聚合（行数、trunc 数、bill、in、cached、in-cached、trunc=n 行数）

model|arm|rows|trunc|bill_sum|in_sum|cached_sum|(in-cached)_sum|valid(trunc=n)
---|---|---|---|---|---|---|---|---
anthropic/claude-haiku-5.5|baseline|12|0|0.06543|528053|0|528053|12
anthropic/claude-haiku-5.5|treatment|12|0|0.06581|526618|0|526618|12
anthropic/claude-opus-5.5|baseline|12|0|3.30488|625185|0|625185|12
anthropic/claude-opus-5.5|treatment|12|1|2.33584|381281|0|381281|11
anthropic/claude-sonnet-5.5|baseline|12|5|1.25367|455958|0|455958|7
anthropic/claude-sonnet-5.5|treatment|12|3|1.01742|338777|0|338777|9
bytedance-seed/seed-2-1-turbo|baseline|12|1|0.23471|363337|215880|147457|11
bytedance-seed/seed-2-1-turbo|treatment|12|1|0.17110|215098|123832|91266|11
deepseek/deepseek-v4-pro|baseline|12|5|0.12931|344046|169081|174965|7
deepseek/deepseek-v4-pro|treatment|12|7|0.11365|282810|140964|141846|5
deepseek/deepseek-v4.1-flash|baseline|12|0|0.01009|384606|306176|78430|12
deepseek/deepseek-v4.1-flash|treatment|12|0|0.00948|336903|267776|69127|12
google/gemini-3.8-flash|baseline|12|2|0.28173|352714|22035|330679|10
google/gemini-3.8-flash|treatment|12|7|0.21767|288505|38297|250208|5
google/gemini-4-hydrogen|baseline|12|4|0.39703|311717|92362|219355|8
google/gemini-4-hydrogen|treatment|12|2|0.41228|333286|112269|221017|10
meta/muse-ember|baseline|12|0|0.02496|343573|241072|102501|12
meta/muse-ember|treatment|12|0|0.03056|346079|194496|151583|12
meta/muse-wonder|baseline|12|0|0.95398|348379|283180|65199|12
meta/muse-wonder|treatment|12|0|1.03818|350859|271220|79639|12
mistralai/mistral-small-2603|baseline|12|5|0.02705|301752|146192|155560|7
mistralai/mistral-small-2603|treatment|12|8|0.02377|260227|89328|170899|4
moonshotai/kimi-k3|baseline|12|0|0.40323|359066|276224|82842|12
moonshotai/kimi-k3|treatment|12|0|0.26246|327032|251456|75576|12
openai/gpt-6-luna|baseline|12|0|0.01312|320647|259338|61309|12
openai/gpt-6-luna|treatment|12|0|0.01363|322512|260825|61687|12
openai/gpt-6.1-sol|baseline|12|0|0.22747|327446|264448|62998|12
openai/gpt-6.1-sol|treatment|12|0|0.22779|327339|264308|63031|12
qwen/qwen4-max|baseline|12|0|0.28791|413883|329984|83899|12
qwen/qwen4-max|treatment|12|0|0.25762|275671|212992|62679|12
tencent/hy4-flash|baseline|12|12|0.01796|226656|42359|184297|0
tencent/hy4-flash|treatment|12|11|0.01726|224157|46985|177172|1
tencent/hy4-preview|baseline|12|12|0.11657|73989|0|73989|0
tencent/hy4-preview|treatment|12|12|0.10042|48414|0|48414|0
x-ai/grok-4.3|baseline|12|0|0.24299|311250|216448|94802|12
x-ai/grok-4.3|treatment|12|0|0.24104|310889|221952|88937|12
x-ai/grok-4.7|baseline|12|0|0.47673|425388|313344|112044|12
x-ai/grok-4.7|treatment|12|0|0.47197|420830|308096|112734|12
xiaomi/mimo-v2.6-flash|baseline|12|0|0.02626|389808|259232|130576|12
xiaomi/mimo-v2.6-flash|treatment|12|0|0.02209|337756|227712|110044|12
xiaomi/mimo-v2.6-pro-ultraspeed|baseline|12|0|0.56376|387566|315520|72046|12
xiaomi/mimo-v2.6-pro-ultraspeed|treatment|12|0|0.51531|278712|224832|53880|12
z-ai/glm-5.3|baseline|12|0|0.08856|351530|279744|71786|12
z-ai/glm-5.3|treatment|12|0|0.10837|319172|244628|74544|12

## SUMMARY（日志合计）
SUMMARY {
 "rows": 528,
 "totBill": 16.82112,
 "allBillDelta": -0.16110370159826826,
 "allVolDelta": -0.14383777941864062,
 "truncB": 46,
 "truncT": 52,
 "validB": 218,
 "validT": 212,
 "models": 20,
 "medV": -0.10316222940832737,
 "medB": -0.05263830702956285,
 "full": 13,
 "fullMeanV": null,
 "full10_volSumMeans": 0.023439736530953884,
 "full10_billSumMeans": 0.03061591475552414,
 "full10_medV": 0.0033410605543821945,
 "full10_medB": 0.0036072561857511077,
 "full10_pooledRowsV": 0.023439736530953968,
 "full10_pooledRowsB": 0.03061591475552401
}
> 注（2026-11-29 订正）：上方 6 个 `full10_*` 字段已由陈旧错误值（`-0.010609 / -0.035509 / -0.002718 / -0.008025`）更正为 ADDENDUM-A 对表 A 10 模型的复算值（`(a) +2.34% / +3.06%`、`(c) +0.33% / +0.36%`；来源见下文 ADDENDUM-A）。

## 逐模型（有效 = trunc=n）
anthropic/claude-haiku-5.5 12/12 vol -0.3% bill 0.6%
anthropic/claude-opus-5.5 12/11 vol -35.7% bill -26.4%
anthropic/claude-sonnet-5.5 7/9 vol -33.2% bill -26.4%
bytedance-seed/seed-2-1-turbo 11/11 vol -38.6% bill -27.8%
deepseek/deepseek-v4-pro 7/5 vol -48.4% bill -33.5%
deepseek/deepseek-v4.1-flash 12/12 vol -11.9% bill -6.0%
google/gemini-3.8-flash 10/5 vol -23.4% bill -16.9%
google/gemini-4-hydrogen 8/10 vol -0.2% bill -2.7%
meta/muse-ember 12/12 vol 47.9% bill 22.4%
meta/muse-wonder 12/12 vol 22.1% bill 8.8%
mistralai/mistral-small-2603 7/4 vol -30.1% bill -4.5%
moonshotai/kimi-k3 12/12 vol -8.8% bill -34.9%
openai/gpt-6-luna 12/12 vol 0.6% bill 3.9%
openai/gpt-6.1-sol 12/12 vol 0.1% bill 0.1%
qwen/qwen4-max 12/12 vol -25.3% bill -10.5%
x-ai/grok-4.3 12/12 vol -6.2% bill -0.8%
x-ai/grok-4.7 12/12 vol 0.6% bill -1.0%
xiaomi/mimo-v2.6-flash 12/12 vol -15.7% bill -15.9%
xiaomi/mimo-v2.6-pro-ultraspeed 12/12 vol -25.2% bill -8.6%
z-ai/glm-5.3 12/12 vol 3.8% bill 22.4%
NO-VALID-PAIR: tencent/hy4-flash,tencent/hy4-preview

**抢救结论**：约 60% 可核验（全行 528 行 / bill / -16.1% 与表 A 10 行逐模型可复现；有效行计数、19 模型中位数、10 模型 -0.2/+0.9 聚合不可）。


## ADDENDUM-A（10 模型聚合法检验；脚本 salvage/parse3.cjs；日志冻结，results/ 未动）
行数：10 个报告模型 × 12 行 × 2 臂 = 120/120；240 行全部 trunc=n，故全行集与有效行集相同。
Volume = in - cached，bill = bill_usd。目标（RUN-REPORT 原值，不可复算；报告已订正为 +0.3% / +0.4%）：volume -0.2% / bill +0.9%，容差 0.3pp。

| 统计法 | vol% | bill% | 命中？ |
|---|---|---|---|
| (a) 行池化、每臂均值、求比 | +2.34 | +3.06 | 否（差 2.5pp / 2.2pp） |
| (b) 行池化、每臂中位、求比 | -8.58 | +9.27 | 否 |
| (c) 逐模型 Δ、跨 10 模型取中位 | +0.33 | +0.36 | 否（差 0.53pp / 0.54pp） |
| (d) 逐模型 Δ、跨 10 模型取均值 | +3.15 | +3.99 | 否 |

结果：无任何统计法可复现（NO-STATISTIC-REPRODUCES）。
每列最接近值：volume (c) +0.33%（目标 -0.2%，差 0.53pp）；bill (c) +0.36%（目标 +0.9%，差 0.54pp）。
两个最接近值都来自 (c)——与报告自述「逐模型取中位」口径一致的统计法——但都超出 0.3pp 容差。
10 行逐模型数字本身与报告完全一致，所以缺口在最终聚合方式，或在逐轮 volume（log[i].prompt - cached），后者日志给不出。
注意 (c) 取偶数集合的真中位数应为第 5/6 个已排序 Δ 的平均：按报告表 vol (0.1+0.6)/2、bill (0.1+0.6)/2；报告表数字给出同样的 +0.3/+0.4。

**聚合判定**：没有任何已试统计法能复现 -0.2%/+0.9%；最接近的逐模型 Δ 中位数给出 +0.33%/+0.36%，故报告原头条数字对既不能由日志、也不能由其自身的表推出——RUN-REPORT 已据此订正为 +0.3% / +0.4%（2026-11-29）。
