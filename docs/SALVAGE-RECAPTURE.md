[English](SALVAGE-RECAPTURE.md) | [简体中文](SALVAGE-RECAPTURE.zh-CN.md)

# RECAPTURE: salvage of Stage 2 numbers from the out-of-repo run log stage2b-run.out.log
(read-only; uao/ untouched; scripts: salvage/parse.cjs, parse2.cjs; ASCII only)

## Source facts
- 528 per-row lines "[c1..c12] model arm ... bill_usd nocache in out cached trace quota trunc total": 44 per cycle x 12 cycles, 22 models x 2 arms x 12. No duplicates, no retries.
- Model strings: only "moonshotai/kimi-k3" occurs. Bare "kimi-k3" does NOT occur in the log.
- Fields present: bill_usd, nocache$, in, out, cached, trace, trunc (n | Y/empty-content), provider, DRIFT flag.
- Fields ABSENT: turns, fail, invalid, truncated as a JSON flag, log[i] per-turn prompt/cached, correctness, no_thinking, rpm.

## Comparison with RUN-REPORT.md (tolerance 1% relative)
| item | report | log-derived | status |
|---|---|---|---|
| rows | 528 | 528 | MATCH |
| sum bill_usd | $16.8211 | $16.82112 | MATCH |
| all-row bill delta | -16.1% | -16.11% | MATCH |
| all-row volume delta (in-cached) | -13.8% | -14.38% | MISMATCH 0.6pp (report volume = sum log[i].prompt-cached, log has only tokensIn-cached totals) |
| trunc count baseline/treatment | 15% / 22% | 46/264=17.4% / 52/264=19.7% | MISMATCH; log trunc flag is narrower than report 'truncated' |
| valid rows b/t | 186 / 182 | 218 / 212 (trunc=n only) | NOT VERIFIABLE: turns==7 / fail / invalid not in log |
| Table A, 10 models (haiku, ds-flash, ember, wonder, luna, sol, qwen4, grok-4.3, grok-4.7, glm-5.3) volume/bill per model | see report s3 | identical to 0.1pp | MATCH (all 10 rows, trunc=n filter is enough for them) |
| Table A membership (10 models) | 10 | log gives 13 with >=12 valid under trunc=n (adds kimi-k3 12/12, mimo-flash 12/12, mimo-ultraspeed 12/12) | NOT VERIFIABLE (report excluded them via turns!=7/other; log cannot show) |
| s4 valid counts: kimi 11/12, opus 7/5, sonnet 3/6, seed 6/4, mimo-flash 10/9, mimo-ultra 12/11, gemini-3.8 8/5, gemini-4 4/4, mistral 5/4, ds-v4-pro 0/2 | as stated | log trunc=n: kimi 12/12, opus 12/11, sonnet 7/9, seed 11/11, mimo-flash 12/12, mimo-ultra 12/12, g3.8 10/5, g4 8/10, mistral 7/4, ds-v4-pro 7/5 | NOT VERIFIABLE (differences are turns/invalid rows, absent in log) |
| tencent hy4-flash / hy4-preview: 0 valid | 0/0 | trunc=Y 11-12 of 12 per arm; hy4-flash treatment has 1 trunc=n row | CONSISTENT (the 1 row likely fails turns/invalid; not provable) |
| 10-model aggregate volume -0.2%, bill +0.9% | -0.2 / +0.9 | from the 10 report rows: sum-of-means +2.3% / +3.1%; median-of-models +0.3% / +0.4%; mean of deltas +3.1%; this file recomputes the median-of-models at +0.33% / +0.36% | SUPERSEDED (2026-11-29): RUN-REPORT corrected to +0.3% / +0.4%; no tested aggregation reproduces the original pair |
| 19-model median volume -13.0%, bill -6.6% | -13.0 / -6.6 | trunc=n only: 20 models -10.3% / -5.3%; 19 (w/o ds-v4-pro) -8.8% / -4.5% | NOT VERIFIABLE (depends on turns==7 filter) |

## What the log cannot recover
- turns==7, fail, invalid: no valid-row filter -> every "valid row" count, Table A membership, and the 19-model median.
- log[i] per-turn prompt/cached: volume is only approximated by in-cached; 0.6pp drift seen on the all-row figure.
- Per-row bill and in/cached ARE recoverable, so every all-row figure (bill total, bill delta, per-model/arm sums) is recoverable.

## Per-model/arm aggregates from log (rows, trunc count, bill, in, cached, in-cached, trunc=n rows)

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
> Note (2026-11-29 correction): The six `full10_*` fields above were corrected from stale values (`-0.010609 / -0.035509 / -0.002718 / -0.008025`) to the ADDENDUM-A recomputed values for the 10 Table-A models (`(a) +2.34% / +3.06%`, `(c) +0.33% / +0.36%`; source: ADDENDUM-A below).
PER-MODEL (valid=trunc=n)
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

SALVAGE VERDICT: ~60% verifiable (all-row 528/bill/-16.1% and 10 Table-A per-model rows reproduce; valid-row counts, 19-model median, 10-model -0.2/+0.9 aggregate do not)



## ADDENDUM-A  (10-model pooling check; script salvage/parse3.cjs; log frozen, results/ untouched)
Rows: 10 report models x 12 rows x 2 arms = 120/120; all 240 are trunc=n, so the all-row and valid-row sets are identical.
Volume = in - cached, bill = bill_usd. Target (RUN-REPORT original value, not reproducible; the report has been corrected to +0.3% / +0.4%): -0.2% volume / +0.9% bill, tolerance 0.3pp.

| statistic | vol% | bill% | matches? |
|---|---|---|---|
| (a) pooled rows, mean per arm, ratio | +2.34 | +3.06 | NO (2.5pp / 2.2pp off) |
| (b) pooled rows, median per arm, ratio | -8.58 | +9.27 | NO |
| (c) per-model delta, MEDIAN across 10 | +0.33 | +0.36 | NO (0.53pp / 0.54pp off) |
| (d) per-model delta, MEAN across 10 | +3.15 | +3.99 | NO |

Result: NO-STATISTIC-REPRODUCES
Closest value per column: volume (c) +0.33% (target -0.2%, gap 0.53pp); bill (c) +0.36% (target +0.9%, gap 0.54pp).
Both closest values come from (c), the statistic consistent with the report's stated median-of-models caliber, but both miss the 0.3pp tolerance.
The 10 per-model rows themselves match the report exactly, so the gap is in the final aggregation or in per-turn volume (log[i].prompt - cached), which the log cannot show.
Note (c) with the true median of an even set is the mean of the 5th/6th sorted deltas: vol (0.1+0.6)/2, bill (0.1+0.6)/2 per the report table; the report table values give the same +0.3/+0.4.

POOLING VERDICT: No tested statistic reproduces -0.2%/+0.9%; the closest, median of per-model deltas, gives +0.33%/+0.36%, so the report's original headline pair was not derivable from the log or its own table — RUN-REPORT has been corrected to +0.3%/+0.4% (2026-11-29).