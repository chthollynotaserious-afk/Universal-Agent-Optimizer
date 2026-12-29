[English](RESULTS.md) | [简体中文](RESULTS.zh-CN.md)

# Replaying real usage and tool outputs

**Both versions agreed on the first pass.** After submitting the same 10,448 real usage receipts again, the base counted 20,896 calls and the candidate still counted 10,448. Default and reference tool settings showed no incremental token savings. At a lower retention threshold, the candidate used 1,059 fewer tokens according to an independent tokenizer.

The comparison used [base 6b6f5bf](https://github.com/chthollynotaserious-afk/Universal-Agent-Optimizer/commit/6b6f5bf4b4d4dbf932d1a29f27b22b242080939a) and [candidate e6a37da](https://github.com/chthollynotaserious-afk/Universal-Agent-Optimizer/commit/e6a37dac4a9e99fa93867c4f1a040246b8f0b919). Both replays ran locally without model calls or deployment. Costs use historical rates. Actual provider debits and realized savings remain unknown.

## 1. Real receipts and task accounting

[Receipt results and rate buckets](results/real-receipts.json) · [Replay code](replay-receipts.mjs)

The archive covers seven full UTC days from November 25 through December 1, 2026. Of 12,894 attempts, we excluded 27 with ambiguous attribution, 2,413 on other routes and six failures without usage, in that order. All remaining combinations of session, turn, step and retry were unique.

| Currency | Turns | First-pass calls | First estimate, both versions | Base after replay | Candidate after replay |
| --- | ---: | ---: | ---: | ---: | ---: |
| CNY | 2,703 | 6,368 | 33.00420252 | 66.00840504 | 33.00420252 |
| USD | 1,304 | 4,080 | 2.43525524 | 4.87051048 | 2.43525524 |

We deliberately repeated receipts to test in-process deduplication. There is no evidence of duplicate provider charges. One optimizer per currency kept each set below the 10,000-receipt limit. Grouping by session and turn yielded 4,007 turns. The source has no final delivery labels, so observed success rate and cost per completion are null. Model acceptance alone cannot establish delivery. Handoff recovery remains covered by regression tests.

**Checking the amounts**　Multiply hit, miss, write and output counts by their corresponding per-million rates, add the products and divide by one million. The archived schedule used weekday peaks of 09:00–12:00 and 14:00–18:00 in Asia/Shanghai. An independent recalculation matched both totals. The published groups by model class and tier allow arithmetic checks without reconstructing individual events.

## 2. Real tool outputs

[Results by source and threshold](results/real-tools.json) · [Replay code](replay-tools.mjs)

We used the first 100 trajectories from each stored public snapshot of [Nebius SWE-agent](https://huggingface.co/datasets/nebius/SWE-agent-trajectories) and [SWE-Gym OpenHands](https://huggingface.co/datasets/SWE-Gym/OpenHands-Sampled-Trajectories). They contributed 2,299 and 487 observations respectively, totaling 1,098,196 original tokens. Each version received the same text through `manageToolResult`. We counted with `js-tiktoken@1.0.21` and `o200k_base`, and checked every returned reference against the full original.

| Inline / head / tail characters | Total tokens, base → candidate | Longer than original | More tokens than original | Candidate recall checks passed |
| --- | ---: | ---: | ---: | ---: |
| Default 2400 / 700 / 500 | 640,989 → 640,989 | 0 → 0 | 2 → 2 | 729 |
| Reference 2000 / 700 / 500 | 625,580 → 625,580 | 0 → 0 | 2 → 2 | 833 |
| Boundary test 700 / 350 / 250 | 459,939 → 458,880 | 43 → 0 | 38 → 16 | 1,284 |

The boundary setting reproduces a short-preview edge case. Total tokens fell by about 0.23% there. The built-in guard uses characters and estimated tokens. The independent tokenizer still measured growth on 16 observations. Exact recall establishes recoverability only. This experiment did not measure answer quality, later retrieval costs or provider tokenization.

## 3. Historical field observations

[De-identified aggregates](results/real-field.json) · [Prerequisites and settings](../../docs/TASK-ACCOUNTING.md)

From November 25 through December 29, 2026 at 18:00 UTC, an existing host recorded 19,961 metered steps across 7,060 turns. This period overlaps section 1. Do not add the two samples. These observations predate the candidate.

- **Light-path advice.** From December 26 at 17:45 UTC, light work on the same model took 98 turns and 98 steps at an estimated CNY 0.1311. Full work took 125 turns and 463 steps at CNY 2.2283. Task difficulty varied. Light decisions included 55 replies, 35 silent turns, seven requests for full handling and one exception fallback. The data cannot establish linked fallback costs or delivery rates.
- **Wake and context updates.** The host recorded 255 batch recomputations and 22 priority upgrades. There is no event-level comparison to estimate extra user requests served. Context revisions and retractions have functional tests only.
- **Retention.** All 124 previews in the historical host grew, adding 8,279 characters. Section 2 uses different observations and a different preview implementation.

## Reproduction

Run from a Node.js 20+ checkout. The first two commands use repository inputs only. A4 checks plan coverage against a [historical model list](../../tests/benchmark/empirical/results/real-a4-model-projection.jsonl) containing only 33 distinct model names projected from 176 records across 19 historical result files.

```sh
node --test tests/regression/real-results.test.mjs
npm run accept
# Optional, with a base checkout, two dataset JSON snapshots and a separate tokenizer installation
node benchmarks/task-accounting/replay-tools.mjs BASE NEBIUS.json GYM.json DEPS
```

Install the pinned tokenizer in `DEPS/node_modules`. Use dataset-server `rows` snapshots with indices 0–99. The result JSON records the source file digests. Nebius uses the first user observation after each AI response. SWE-Gym uses tool messages. Inputs are treated as text. Repeating the private receipt experiment requires your own compatible local records. Published artifacts contain only aggregates, rates and public dataset digests.
