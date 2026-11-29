[English](BENCHMARK.md) | [简体中文](BENCHMARK.zh-CN.md)

# Universal Optimizer Benchmark Specification

## 1. Core Principles & Anti-Cheating Rules

1. **Never report "token compression ratio" alone:** Always report `Total API Cost`, `Cache Hit/Miss`, `Task Success Rate`, and `Regression Rate` alongside token reduction.
2. **Strict Data Provenance Separation:**
   - `empirical`: real requests sent to live provider endpoints with observed response billing/usage headers.
   - `simulated`: deterministic offline replay using unified token/character estimation + simulated agent state machines + real pricing formulas (`model-prices.js`).
   - `theoretical`: formula-based projections.
   - **Never label `simulated` or `theoretical` numbers as `empirical`; never report scores for uninstalled third-party tools.**
3. **Controlled Variables:** Within each comparison arm, lock **model ID, task suite, tool definitions, model hyperparameters (`temperature`/`max_tokens`), and price table version**.

---

## 2. Ten Standard Benchmark Scenarios

| ID | Scenario Name | Key Workload Characteristics | Primary Verification Metrics |
|---|---|---|---|
| **S1** | Normal Multi-Turn Chat | 8–12 short turns, low tool usage | Optimizer overhead, prefix stability, zero baseline regression |
| **S2** | Long Conversation | 60+ turns with repeated static rules & growing history | Total cost & compaction avalanche prevention (Rotation vs. Compaction) |
| **S3** | Multi-turn Tool Calling | 6–15 tool steps/turn including retry & loop triggers | Turn Guard loop-stop rate, wasted continuation reduction |
| **S4** | Large Tool Output | 20KB–100KB JSON / logs / file output per tool call | Retention compression ratio, on-demand recovery accuracy |
| **S5** | Long Coding Agent | Read -> edit -> test -> debug loops (30+ steps, 80+ tools) | Task Success Rate, Cache Hit Rate, Net Savings |
| **S6** | Multi-Agent Workflow | Coordinator + 2 Workers (shared rules + private scopes) | Zero Scope ACL leaks, cross-agent static dedup |
| **S7** | Proactive Wakeups | 50 scheduled triggers (40 idle + 5 minor + 5 urgent user events) | Zero-output wake suppression, **0% urgent false suppression** |
| **S8** | Session Rotation & Recovery | Rotation at limit followed immediately by anaphora / recall queries | Context recovery integrity, transactional rollback on fault |
| **S9** | Memory Retrieval & Isolation | Multi-tenant / multi-channel pool + sensitive + expired records | Fail-Closed block rate (100%), relevant recall rate |
| **S10** | Mixed-Model Routing | Primary reasoning on frontier model + cheap model for flush/judge | Blended Net Savings, output quality consistency |

---

## 3. Comparison Arms

| Arm | Description | Current Execution Contract |
|---|---|---|
| **Baseline (Unoptimized Agent)** | No context pruning, no rotation, all schemas injected, no wake gate | Runs deterministically (`simulated`) |
| **Agent + Universal Optimizer (Core)** | Opt-1~5 core + Retention + Cache Economics | Runs deterministically (`simulated`); live `empirical` pending user budget |
| **Agent + Headroom** | Integrated via `HeadroomPlugin` (requires local Headroom service/SDK) | Mock contract & circuit-breaker fallback tested when uninstalled |
| **Agent + ContextPilot** | Reference comparator arm (requires local `contextpilot-ai`) | Pending local install |
| **Agent + context-compress** | Mounted via `ContextCompressPlugin` / MCP | Mock contract & fallback tested when uninstalled |
| **Agent + Combined Stack** | Universal Optimizer + external compression plugin | Verifies Single-Compressor Guard (no double compression) & net economics |

---

## 4. Metrics & Formulas

| Metric | Definition / Formula | Source |
|---|---|---|
| **Total API Cost** | $\sum (\text{Miss}\cdot P_{\text{miss}} + \text{Hit}\cdot P_{\text{hit}} + \text{Write}\cdot P_{\text{write}} + \text{Out}\cdot P_{\text{out}})$ | `TokenLedger` + `model-prices.js` |
| **Input / Output Tokens** | Bucketed `cacheMiss`, `cacheHit`, `cacheWrite`, `output`, `reasoning` | Provider `usage` / simulator |
| **Cache Hit / Miss Ratio** | $\text{cacheHit} / (\text{cacheHit} + \text{cacheMiss} + \text{cacheWrite})$ | Same as above |
| **Net Savings** | $\text{Baseline Cost} - (\text{Optimized API Cost} + \text{Optimizer Overhead Cost})$ | `CacheEconomicsEngine` |
| **Task Success Rate** | Passed assertions / total tasks | Deterministic verifier |
| **Context Recovery Rate** | Correct recall rate after rotation or tool-output retention | S4 / S8 probes |
| **Latency & Overhead** | End-to-end + middleware processing time (ms) | `performance.now()` |
| **Regression Rate** | Fraction where Baseline passes and Optimized fails (target $\le 0\%$–$2\%$) | Paired comparator |

---

## 5. Immutable Artifact Format

Each benchmark run emits immutable telemetry containing:
- `dataSourceMode`: `'simulated' | 'empirical'`
- `priceTableVersion`, `model`, `scenarioId`, `arm`
- `rawCalls[]`: per-step raw `usage`, `latencyMs`, `overheadMs`, `gateDecision`, `assertionsPassed`
- Timestamp, Git Commit Hash, and environment metadata.

---

## 6. Run records: NDJSON (`results/run.jsonl`)

`tests/benchmark/empirical/real-ab.mjs` writes **NDJSON** — one JSON object per line, no wrapping
array, appended as each run finishes so an interrupted run still leaves a readable prefix:

```bash
# real runs: --output is REQUIRED, and its parent directory must already exist (exit 2 otherwise)
node tests/benchmark/empirical/real-ab.mjs --plan <plan.json> --output <existing-dir>/run.jsonl
node bin/uao.js run --plan --dry-run                                               # same schema, zero requests
```

`--plan` decides the schedule: `runs: N` means **N runs per arm** (`runsSemantics`), i.e. `2*N` lines
per model; `runs: 0` entries are never executed and must be listed in the README exclusion table.
`--plan` overrides `--cycles`/`--n`. Without `--plan` the harness keeps the historical
`results/<vendor>-<UTC>.jsonl` naming so archived `real-`/`dump-` batches are never overwritten.

`--plan` real runs must pass an explicit `--output` whose parent directory already exists (otherwise exit 2); `--dry-run` without `--output` defaults to `tests/benchmark/empirical/results/dry-run.jsonl` — a dry run can **never** touch the production `results/run.jsonl`; overwriting a non-empty output file requires `--force`, and writing the production path additionally needs env `UAO_ALLOW_PROD_OVERWRITE=1`.

| Field | Meaning |
| --- | --- |
| `model`, `vendor` | judged model id as it appears in the plan, and the billing route (`openrouter` / `tokenplan` / `moonshot` / …) |
| `arm` | `baseline` \| `treatment` (or `pre-slim`); one line = one arm-run, so a full A/B group is two lines |
| `cycle` | per-arm run index, `1..plan_runs_per_arm` |
| `plan_runs_per_arm` | the plan's `runs` value this line was executed under (`null` without `--plan`) |
| `nonce` | unique id of this single run (`<arm>-c<cycle>-<base36 time>`); it is *not* a pair key |
| `turns`, `log[]` | completed turn count and the per-turn records (`prompt`, `completion`, `cached`, `reasoning`, `usd`, …) |
| `tokensIn`, `tokensOut`, `cached` | arm totals of the trace arm |
| `cost`, `bill_usd` | **the money number, always USD** — every aggregate uses this |
| `bill_cny` | raw CNY delta, audit trail only (moonshot balance route); never summed with USD |
| `currency` | always `USD` in the reporting layer |
| `fx` | the USD→CNY rate actually applied (`--usd-cny` > `UAO_USD_CNY` > 7.10), `null` when billing is `credits-unknown` |
| `rawBillCurrency` | currency of the provider's own number: `USD` / `CNY` / `credits` |
| `billing` | how money was obtained: `token-table` \| `balance-delta` \| `credits-unknown` |
| `noCacheCost` | what the same run would have cost with zero cache reads (hit price = 0) |
| `balance` | `{ before, after, before_usd, after_usd, error }` for balance-delta vendors |
| `priceSource` | which price row answered for this id (`model-table`, `provider-slug-table`, `alias:<id>`) |
| `judgePrice`, `judgeCanonical`, `profile`, `profileSource` | judging-layer identity: the price row and cache-protection profile used to decide prefix protection |
| `lockedProvider`, `provider`, `providers`, `providerDrifted` | provider pin, the provider actually used, all seen providers |
| `fail`, `correctness`, `quotaCorrectness`, `traceReply`, `quotaReply` | per-run failure count and the two probe verdicts |
| `truncated`, `fail_reason` | `empty-content`, `auth`, `http-*`, `cap` … truncated lines are excluded from summaries and re-archived under a `dump-` prefix |
| `no_thinking`, `rpm` | harness switches in force for this line |
| `gitRevStart`, `gitRevEnd`, `invalid` | a commit landed mid-run ⇒ `invalid: true`, the whole batch is void |
| `dry_run` | only present on `--dry-run` lines: schedule placeholders, all money fields `0`, `log[]` empty |

## 7. Statistics recipes (median, IQR, 95 % CI)

Quantiles must use **linear interpolation on the position `(n − 1) * p`** (type-7 — the definition
NumPy and `statistics.quantiles(method="inclusive")` use). `arr[Math.floor(n * p)]` is **wrong**: on
four samples it silently returns a value that is not the first quartile.

```js
const quantile = (xs, p) => {                 // xs pre-sorted, 0 <= p <= 1
  if (!xs.length) return null;
  const pos = (xs.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, xs.length - 1);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
};
const sorted = [...values].sort((a, b) => a - b);
const median = quantile(sorted, 0.5);
const q1 = quantile(sorted, 0.25);
const q3 = quantile(sorted, 0.75);
const iqr = q3 - q1;
console.log({ median, q1, q3, iqr });
```

Worked check: `[1, 2, 3, 4]` ⇒ `median 2.5`, `q1 1.75`, `q3 3.25` (`iqr 1.5`).

For the per-run paired delta (treatment − baseline, one value per A/B group) report the mean with a
95 % confidence interval `mean ± 1.96 * sd / sqrt(n)` using the **sample** sd (`n − 1` denominator).
The result is significant only when the interval excludes 0.

```js
const n = deltas.length;
const mean = deltas.reduce((a, b) => a + b, 0) / n;
const sd = Math.sqrt(deltas.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1));
const half = 1.96 * sd / Math.sqrt(n);
console.log({ mean, lo: mean - half, hi: mean + half, significant: mean - half > 0 || mean + half < 0 });
```

Worked check: `[-0.5, -0.1, 0.3, -0.2]` ⇒ interval crosses 0, **not** significant.
`[-0.5, -0.4, -0.6, -0.45]` ⇒ interval strictly negative, significant.

Pair lines by `(model, cycle)` inside one batch (both arms share the cycle index), keep only lines where both arms are `truncated: false` and
`fail_reason` is null, and run one arm at a time (`--rpm` gating) so latency is not contaminated.

## 8. Unified recomputation: `_truth22.js`

Every published per-model percentage comes from one script, not from hand-copied tables:
[`tests/benchmark/empirical/_truth22.js`](../tests/benchmark/empirical/_truth22.js). It is the
repository-maintained equivalent of the out-of-repo ledger script `_truth22.js` (output
`truth22.json`, kept outside the repo) and reproduces that file exactly for the 22 budgeted models; the repo copy
takes the results directory as an argument instead of hardcoding it, and it refuses to emit `null`
percentages for models without USD billing.

It applies the filter that defines the sample: `real-*.jsonl` only (never `mock-*`), no `dry_run` lines,
`turns === 7`, `!truncated`, `!fail`, `arm ∈ {baseline, treatment}`, ≥2 surviving lines per arm, and every
line must carry a positive USD `cost` — models whose billing is `credits-unknown` or whose balance probe
returned nothing are listed under `noUsdCost=` instead of producing a `null` percentage. Everything else is
dropped and counted in `dropped=`. `noCacheDelta` compares mean non-cached prompt tokens per arm,
`billDelta` compares mean `cost` (USD) per arm, `basePerRun` is the mean baseline cost of one run —
which is what `benchmark/plan.full.json` multiplies by `runs / runsPerArm` to get `costN12USD`.

```bash
node tests/benchmark/empirical/_truth22.js <dir-with-real-*.jsonl> [out.json]
node bin/uao.js plan check            # re-derives Σ costN12USD × runs/12 from the plan
npm run accept                        # A–G, including the budget sum and the 528-line NDJSON schedule
```
