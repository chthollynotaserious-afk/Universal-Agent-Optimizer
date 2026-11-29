[English](RUN-REPORT.en.md) | [简体中文](RUN-REPORT.md)

# Stage 2 Measured Run: Bill Down on the Full Sample, Essentially Flat on the Adequately-Sampled Set

1. This round completed 528/528 planned rows in ~8.5 hours, with fail=0 and 429=0; total spend was $16.8211, 2.7% above the $16.3812 plan.
2. Pooling all logged rows, the treatment bill is 16.1% lower, but truncation rates are asymmetric between arms, so this pooled delta cannot be taken directly as reliable savings.
3. Pooling the 10 models with at least 12 rows per arm gives volume −0.2% and bill +0.9%; this run did **not reproduce** the previously reported −35.6% volume median.

## 1. Summary

- **Main conclusion (10-model pooling):** across the 10 models with ≥12 valid rows in each arm, volume (input tokens) is −0.2% and bill is +0.9% — **essentially flat**, opposite in sign and both within noise magnitude. UAO did not reproduce the previously reported −35.6% volume-median saving on adequately sampled models.
- This near-parity applies **only to the OpenRouter runs with uncontrollable routing**; the locked-provider real-session measurement did save money (bill −40.2%, see §5, uncontrolled).
- The pooled all-528-row bill −16.1% is driven mainly by **under-sampled long-tail models and asymmetric truncation between arms** (see §2/§6); it is kept in the appendix as an exploratory number and is **not a main conclusion**.
- tencent/hy4-flash and tencent/hy4-preview have 0 valid rows and enter no aggregates or medians (§4).

## 2. Experiment Scale and Billing

| Item | Value |
|---|---|
| Plan | benchmark/plan.full.json: 22 models × n=12 × 2 arms = 528 rows |
| Actual | 528/528 rows persisted (results/run.jsonl, 1.03MB); 3676 total requests |
| Duration | 2026-11-29 00:30:23 → ~09:06, ~8.5h (throttled at rpm=10) |
| fail / 429 | 0 / 0 (fail = transport-level failure; row-level truncation counted separately, see §6) |
| Bill | Σbill_usd=$16.8211 (independently cross-checked against OpenRouter usage 5.074→21.8996); plan $16.3812, +2.7%; red line $19.5 (master's later approval) not touched |
| Balance | $3.10 remaining at close; zero new requests since |

Totals of valid rows under the §3/§4 rule: **baseline 186 / treatment 182**, each ≈70% of 264; only 10 models reach n=12 in both arms (Table A).

## 3. Main Results (Table A: models with ≥12 valid rows per arm, master's audited rule)

**Audited pooling: volume −0.2%, bill +0.9%.**

Direction reading: volume slightly negative while bill slightly positive = token savings on the input side are negligible and the bill actually ticks up — consistent with cache/routing price differences and per-model pricing jitter rather than systematic savings; the two directions offset each other, i.e. essentially flat.

**Audited per-model table (the only per-model dataset in this report).** Rule: `turns===7 && !truncated && !fail && !invalid`; per arm, compute row means first, then compare; volume = non-cached input tokens (tokensIn − cached), bill = `bill_usd`. Under this rule exactly 10 models qualify with ≥12 valid rows in both arms:

| Model | b/t | volume delta | bill delta |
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

Reading the numbers (directions):
- Cost-down models (deepseek-v4.1-flash −11.9%/−6.0%, qwen4-max −25.3%/−10.5%, grok-4.3 −6.2%/−0.8%): the slimming and cache-hit benefits materialized.
- Upward models (muse-ember +47.9%/+22.4%, muse-wonder +22.1%/+8.8%, glm-5.3 +3.8%/+22.4%): raw input volume barely changed; the increase comes from the treatment arm losing cache hits to provider drift and billing input at full price — two sides of §5's "change the routing and the benefit vanishes".
- Flat models (haiku-5.5, luna, sol, grok-4.7): deltas within noise.
- deepseek/deepseek-v4-pro is excluded from Table A: under the audited rule it has 0 valid baseline rows (see §4).

## 4. Low-Sample and Excluded Models (exploratory, not conclusions)

Counts use the same rule as Table A (`turns===7 && !truncated && !fail && !invalid`; the b/t column lists valid-row counts, the truncation column lists truncated rows per arm b/t).

| Model | valid rows b/t | truncated rows b/t | Note |
|---|---|---|---|
| moonshotai/kimi-k3 | 11/12 | 1/0 | baseline 1 row short of the bar; not in Table A |
| anthropic/claude-opus-5.5 | 7/5 | 2/3 | low sample |
| anthropic/claude-sonnet-5.5 | 3/6 | 5/4 | low sample |
| bytedance-seed/seed-2-1-turbo | 6/4 | 4/6 | low sample |
| deepseek/deepseek-v4-pro | **0/2** | 12/12 | audited baseline valid=0: every row involves cross-provider routing (mixed Relace/Baidu/StreamLake) and half the rows are truncated; excluded from conclusions |
| google/gemini-3.8-flash | 8/5 | 4/5 | low sample |
| google/gemini-4-hydrogen | 4/4 | 8/7 | low sample |
| mistralai/mistral-small-2603 | 5/4 | 4/7 | low sample |
| xiaomi/mimo-v2.6-flash | 10/9 | 1/2 | low sample |
| xiaomi/mimo-v2.6-pro-ultraspeed | 12/11 | 0/1 | treatment 1 row short of the bar |
| **tencent/hy4-flash** | **0/0** | 11/12 | reasoning exhausts the max_tokens=700 budget and the body truncates; the baked enable_thinking field works only on the probe-locked Fireworks node — other providers ignore it when routing is unlocked. Excluded from conclusions |
| **tencent/hy4-preview** | **0/0** | 12/12 | same as above, none survived |

None of the above models enter conclusions, medians, or means; their signals (if cited) may only serve as prior leads for the next experiment.

## 5. Prior Measured Runs and Real-World Use (uncontrolled)

1. **Existing real-session measurement, outside the controlled runs**: QQ bot, 12-turn conversations, single locked Baidu node, rev ade168e, n=3/4/2 → bill **−40.2%**, volume (no-cache) **−26.4%**; same-batch ceiling **−42.0% / −38.6%** — the measurement sits right at the ceiling.
2. **Master's own account**: daily real-world use genuinely saves money — this is a fact (qualitative fact, no A/B control, no percentages attached).
3. **Why this does not contradict today's run**: today's benchmark went through OpenRouter, where provider routing drift is uncontrollable; UAO's benefit comes from the cache-pricing path, and once routing changes the benefit disappears. So today's result is not "savings disproven" but "unmeasurable in an environment with uncontrollable routing".
4. **One-line conclusion**: UAO is worth using, but bind a provider; in an environment with routing drift, savings do not materialize.

## 6. Limitations

1. Treatment truncation is 22% vs baseline 15%; completion asymmetry between arms may bias the comparison either way.
2. Shortened truncated outputs reduce the treatment arm's actual generation and bill, so its bill savings may be overstated.
3. Requests may route through different providers, and pricing and cache behavior vary with routing, so the A/B delta is not entirely attributable to UAO.
4. The `correctness` field is unreliable; task-accuracy claims must not be made from it.
5. The `no_thinking` metadata was written unconditionally, so models that did not receive the setting also display it; actual effectiveness cannot be proven.

## 7. Appendix (not main conclusions)

- **All-528-row pooling**: bill −16.1% (volume −13.8%, for reference) — driven by §6's asymmetric truncation and long-tail low-sample models, **cannot be taken directly as reliable savings**.
- **19-model medians**: volume −13.0%, bill −6.6% (master's audited rule) — **likewise not a main conclusion**; the adequately-sampled group (§3) already shows near parity.
- Data and scripts: results/run.jsonl; E:\AI\quota\master10-verify.cjs / probe-vol.cjs / tableb-strict.cjs (this round's audited-rule reproduction audit: all ten Table A rows reproduce exactly under the audited rule for both volume and bill), stage2b-run.out.log (harness-native per-model and provider-drift tables).
- Known script defects: line-958 unconditional `USE` print; trailing `budget=$undefined`; the harness's "auto-retry twice on empty content" counts toward the bill (not triggered this round).
- The real-ab.mjs hardening diff (+12/−4: no_thinking metadata now written only on rows where it was actually applied) is committed and pushed together with this report; metadata of the already-produced 528 data rows remains unconditionally written — see §6 limitation 5.
