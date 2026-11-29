[English](CHANGELOG.md) | [简体中文](CHANGELOG.zh-CN.md)

# Changelog

All notable changes to **Universal Agent Optimizer** (formerly `agent-token-optimizer (v1)`) are documented in this file.

## [Unreleased] - 2026-11-28 (releasable benchmark)

### Added
- **`benchmark/plan.full.json`**: release benchmark plan (`schemaVersion: 1`, `budgetUSD: 15.02`, `autoTopUpUSD: 2`, `runsPerArm: 12`). 22 models carry `runs: 12` with `costN12USD` copied verbatim from the ledger recomputation; the remaining entries carry `runs: 0` plus a non-empty `reason`, so the excluded set is data-derived (`union(model)` of `real-*.jsonl` minus the recorded 22) instead of remembered.
- **Plan-driven harness**: `real-ab.mjs --plan <path>` overrides `--cycles`/`--n` per model (entries with `runs: 0` are skipped), writes **NDJSON** (one line per arm-run). Real `--plan` runs must pass an explicit `--output` (parent directory must exist); `--dry-run` without `--output` writes `tests/benchmark/empirical/results/dry-run.jsonl` and can never touch the production `results/run.jsonl`; `--force` is required to overwrite a non-empty file, and the production path additionally needs env `UAO_ALLOW_PROD_OVERWRITE=1`. Existing flags (`--vendor`, `--rpm`, `--usd-cny`, `--no-thinking`, `--dry-run`, …) keep working; `--dry-run --plan` emits the full schedule with `requests_sent=0`.
- **2026-11-29**: `--dry-run` can no longer overwrite the production `results/run.jsonl` (incident fix + 9 regression test cases).
- **CLI**: `uao run --plan [<path>] [harness flags…]` (thin passthrough to the harness) and `uao plan check --plan <path>` (no new runtime dependencies).
- **`uao doctor` plan checks**: `plan.file`, `plan.schema`, `plan.runs` (`runs` must be `runsPerArm` or `0`), `plan.cost` (priced rows required before spending, reasons required for `runs: 0`), `plan.budget` (`Σ costN12USD × runs/runsPerArm ≤ budgetUSD + autoTopUpUSD`).
- **`uao setup` plan template**: creates `benchmark/plan.full.json` if missing and never overwrites an existing plan; respects `--dry-run` and `--plan <path>`.
- **`tests/acceptance/*.test.mjs` + `npm run accept`**: criteria A–G (plan shape and recorded/excluded split, budget sum `16.38 ± 0.01` and `≤ 17.02`, 528-line NDJSON schedule split 264/264, `(n−1)·p` interpolated quantiles, `mean ± 1.96·sd/√n` CI with `n−1` denominator, README exclusion table vs plan compared in both directions, and a zero-network `uao run --plan --dry-run` guard).
- **Docs**: `docs/BENCHMARK.md` §6–§8 (NDJSON field reference, median/IQR/95 % CI recipes with worked examples, `_truth22.js` as the single recomputation source); `tests/benchmark/empirical/_truth22.js`; README “Why this exists” positioning section and the excluded-model table in both languages.

### Notes
- License was already MIT (`LICENSE`, unchanged); this entry records the releasable-plan work only.
- Known spec deviation (counts): the written spec expects 34 plan models / 12 excluded. The `real-*.jsonl` union on disk is 33 ids (the 32 models in `budget-n12.json` plus the bare `kimi-k3` rows billed through the Moonshot balance API), so the plan carries 33 entries / 11 excluded. No id was invented to reach 34 — the spec also requires ids to come from the data, and the data says 33.
- Known spec deviation (file name): the spec asks for a new `docs/benchmark.md`. The repository already ships `docs/BENCHMARK.md` (+ `docs/BENCHMARK.zh-CN.md`), and on case-insensitive filesystems (Windows/APFS-default) `benchmark.md` and `BENCHMARK.md` are the same file — publishing both would produce a checkout that corrupts itself on Linux vs. Windows. The §6–§8 content therefore went into the existing `docs/BENCHMARK.md` instead of creating a case-duplicate.
- The plan budget gate uses `Σ costN12USD × runs/runsPerArm` (measured dollars), not the theoretical worst case (zero cache hits + full `max_tokens`), which is inherently larger than any budget sized on measured spend; worst-case is still printed for reference and per-run `--modelcap` remains a hard stop.

## [2.0.0-alpha.2] - 2026-11-14 (`feature/p2-5-cli-types-sdk`)

### Added
- **CLI Entrypoint (`bin/uao.js`)**: Added `uao proxy`, `uao benchmark`, `uao inspect-ledger`, `--help`, and `--version`, wired via `package.json` `"bin"`.
- **TypeScript Declarations (`types/index.d.ts`)**: Full type coverage for all exports in `src/index.js`, wired via `"types"` and `"exports['.'].types"`.
- **Python Lightweight Proxy Client (`python/uao_client.py`, `python/README.md`)**: Zero-dependency Python 3.9+ stdlib client for `/v1/chat/completions`, `/v1/messages`, `/health`, and `/metrics`, plus OpenAI/LangGraph proxy examples.
- **Ergonomic API & Packaging**: Added `UniversalAgentOptimizer.optimizeRequest()`, default optimizer instantiation in `createProxyServer()`, `"files"` whitelist for clean `npm pack` distribution, and bilingual `README.md` (English) + `README.zh-CN.md` (Simplified Chinese).
- **Verification**: Added `tests/unit/cli-and-types.test.mjs` and `tests/integration/python-client.test.mjs`.

## [2.0.0-alpha.1] - 2026-11-14 (`feature/universal-agent-optimizer`, merged into `main`)

### Added
- **Architecture & Research Docs**: Added `docs/COMPETITOR_AUDIT.md`, `docs/ARCHITECTURE_GAP_ANALYSIS.md`, `docs/DIFFERENTIATION.md`, `docs/ARCHITECTURE.md`, `docs/BENCHMARK.md`, and `docs/ROADMAP.md`.
- **Missing Price Table Fixed**: Added `src/core/model-prices.js` (with `src/model-prices.js` compatibility shim) supporting DeepSeek, OpenAI, Anthropic (cache read/write), Google Gemini, and Local LLMs, plus `LEGACY_CNY_PRICE_TABLE`.
- **Cache-Aware Cost Model (`src/core/cache-economics.js`)**: Computes real `Net Savings = Baseline Cost - (Optimized API Cost + Overhead + Cache Rebuild Penalty)` and explicitly separates `observed` vs `estimated` data.
- **Universal Adapters (`src/adapters/*`)**: Added `BaseAgentAdapter`, `OpenAICompatibleAdapter`, `AnthropicAdapter`, `CustomAgentAdapter`, `MCPToolAdapter`, and `LangGraphAdapter`.
- **Core Differentiators**:
  - `src/core/session-lifecycle.js`: 7-step transactional session rotation with async flush verification, handoff envelope, recovery verification, and automatic rollback.
  - `src/core/invocation-controller.js`: Event deduplication, cooldown/exponential backoff, budget gating, and a guaranteed high-priority bypass channel.
  - `src/core/tool-governance.js`: Scene/role-based tool schema filtering, dead tool removal, and schema jitter detection.
  - `src/core/tool-output-retention.js`: Zero-dependency lossless tool output retention with line-range and keyword retrieval.
  - `src/core/static-context-dedup.js` & `src/core/context-selector.js`: Domain-agnostic static dedup and multi-tenant Fail-Closed Scope ACL.
- **Plugins & Local Proxy**:
  - `src/plugins/state-provider.js`: Optional `StateProvider` interface (`NoopStateProvider` default + `CompanionStateProvider` reference).
  - `src/plugins/compression.js` & `src/plugins/external-optimizer.js`: Single-Compressor Coordinator with quality/cost gates, circuit breaker, and safe fallback adapters for Headroom, context-compress, and RTK.
  - `src/proxy/server.js`: Zero-dependency HTTP transparent proxy (`/v1/chat/completions`, `/v1/messages`, `/health`, `/metrics`).
- **Tests & Simulated Benchmark**: Added unit, integration, legacy regression suites (`tests/`) and 10-scenario simulated benchmark (`tests/benchmark/run-benchmark.mjs`) plus GitHub Actions CI (`.github/workflows/ci.yml`).

### Backward Compatibility
- All legacy root modules (`src/session-rotation.js`, `src/static-context-dedup.js`, `src/token-ledger.js`, `src/proactive-gate.js`, `src/turn-guard.js`, `src/context-selector.js`, etc.) remain intact and verified by `tests/regression/legacy-compat.test.mjs`.
