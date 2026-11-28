[English](REPORT-2026-11-28-qq-bot.md) | [简体中文](REPORT-2026-11-28-qq-bot.zh-CN.md)

# QQ-bot workload A/B (2026-11-28, OpenRouter, real billing)

> **Basis:** n=2–4 per arm. Directional, not statistically significant. Every number is upstream
> `usage.cost`; the "no-cache" column is a self-computed hypothetical (same tokens priced at the
> miss rate) so that a provider-side cache wobble cannot be mistaken for a saving.

- Channel: OpenRouter `deepseek/deepseek-v4.1-flash`, **provider locked to Baidu** (the node whose
  sheet is ¥0.02 / ¥1 / ¥4 per 1M hit / miss / out). All 9 accepted runs: 60/60 requests Baidu, zero
  fallback, zero drift.
- Workload: QQ-bot shape — ~13.6k-char system prompt, ~16.7k-char first user message, 24 turns at
  2–4 steps each, one MCP tool output of 10,009B raw / 231B slimmed.
- Arms: `baseline` (UAO passthrough via `x-uao-passthrough: true`), `treatment` (UAO on),
  `pre-slim` (serialize-then-slim, the theoretical ceiling).
- Revision: `ade168e` for every accepted record (rev start == rev end inside each run).
- Probes at turn 20: `TRACE_ID: ZQ-77341` (string id) and `quota_limit=8742` (bare number) planted
  inside the MCP JSON.

## Results

| arm | n | mean bill/run | sd | no-cache mean | delta bill | delta no-cache | cache hit | TRACE_ID | quota_limit |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | 3 | $0.01235 | $0.00133 | $0.03320 | — | — | 65.2% | 3/3 | 3/3 |
| treatment (UAO) | 4 | $0.00738 | $0.00135 | $0.02445 | **−40.2%** | **−26.4%** | 72.8% | **4/4** | 4/4 |
| pre-slim (ceiling) | 2 | $0.00716 | $0.00023 | $0.02040 | −42.0% | −38.6% | 67.8% | 2/2 | 2/2 |

Per-run bills, treatment: `0.00785 / 0.00908 / 0.00631 / 0.00628`; baseline: `0.01166 / 0.01151 / 0.01388`.

## What this does and does not say

1. **On the bill, UAO is at the ceiling** (−40.2% vs −42.0%), a 1.8-point gap inside one sd. Do not
   claim UAO beats serialize-then-slim; it does not, measurably.
2. **On volume, UAO reaches ~68% of the ceiling** (−26.4% vs −38.6% no-cache). The bill gap is mostly
   the provider's own cache behaviour, not UAO.
3. **The data-loss fix holds.** Both probes answered correctly in 9/9 runs. Before `f429f48` the
   structured-JSON outputs were head/tail sliced and `ZQ-77341` was lost; the fix (skip lossy
   truncation once the lossless slim already fits, and never slice structured JSON) closes it.
4. **4 runs were discarded**, not averaged in: `truncated=true`, turns 2–10 instead of 12, killed
   when the desktop app restarted mid-batch. Their partial bills are excluded everywhere above.

## Caveats that would invalidate a stronger claim

- n<5 per arm; baseline spans two batches started at different times of day.
- One arm's hit ratio can move ±12 points from upstream cache jitter alone (baseline ranged 60.1%→70%+),
  which is why the no-cache column exists and why the bill delta is labelled directional.
- Budget is spent: USD 4.9782 of 5.00 used, USD 0.0218 remaining. A single 12-turn run costs
  $0.006–0.014, so no further run is possible without a top-up.

## Reproduce

```bash
node tests/benchmark/empirical/real-ab.mjs --arm all --turns 12 --cycles 2 --cap 0.15
```

The harness archived here is the exact file that produced these numbers
(`sha256 342784403dc5f7b0127a6d98ae385c27d168165336d99558f662f2fb2c677839`). It is copied from the
working `bench/` directory because that directory is not under version control; the hash is the
contract.
