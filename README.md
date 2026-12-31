[English](README.md) | [简体中文](README.zh-CN.md)

# Usage-Aware Optimizer (UAO)

**UAO tracks API input, output and cache usage and can reduce repeated work.** If a coding assistant sends the same long build log every turn, start with input costs. Short conversations usually leave little room for savings.

Lite includes a local proxy, usage counters and an offline guide. Developers can also use the Node.js library, Python client and DSH plugin. [Cost examples](#costs) · [Test appendix](#evidence)

## Which file do I open?

**Windows x64** · Extract all of `UAO-Lite-Windows-x64.zip` and double-click **首次使用.cmd** (first use). The candidate includes its runtime. You need no Node, Git or npm installation. Lite is still in testing. GitHub **Source code** and the old archive in `mirror/` are developer files. There is no official Lite release yet.

**Check your client first.** It must run on this PC, support OpenAI-compatible Chat Completions and let you edit its API base URL. The official DeepSeek web and mobile chats cannot connect this way. Remote bots, Docker and WSL may have a different loopback address.

1. **Choose the upstream.** Save your original Base URL. Choose 1 for DeepSeek, or select OpenAI or a trusted custom service. Keep your key in the client. The service receives authentication headers and messages, so verify its domain. Never send your key or folder to a chatbot.
2. **Change the address.** Open **启动优化.cmd** (start) and keep it open. Replace the original base, for example `https://api.deepseek.com`, with the displayed URL, normally `http://127.0.0.1:8787/v1`. Omit the final `/v1` if the client appends it.
3. **Verify traffic.** Open **查看节省情况.cmd** (usage) before and after sending one test message. Wait for the full reply. Check that both received requests and successful upstream responses increased and the client got a usable reply. The test can incur a charge.
4. **Switch back.** Open **恢复原配置.cmd** (instructions), manually restore the original address and save it. Verify that direct requests work and proxy counts stop increasing. Then open **停止优化.cmd** (stop). Closing the window does not restore the address.

Open **使用说明.html** for the offline Chinese guide. If counts stay at zero, check that the final path is `/v1/chat/completions`. If traffic arrives but fails, check the upstream, key, model and available credit.

<a id="costs"></a>

## What is included and where can it save money?

**The Lite local proxy** can affect three parts of an API bill.

- **Input.** Tool messages can carry long file reads, logs or test results. Depending on the model, UAO can compact eligible tool results, including verbose JSON. Logs pasted into ordinary user messages are left alone. Some strategies truncate content, so verify important results.
- **Cache.** Reusing previously processed content can keep repeated prefixes stable. The provider decides whether a prefix qualifies for a cache hit and what discount applies.
- **Output.** Some model profiles constrain generation or reasoning budgets. A truncated answer that needs another attempt can cost more overall.

**An integrated agent** can also decide when to call the model, select relevant tools, avoid duplicate context and transfer key facts when rotating a long session. For example, a host can skip a scheduled call when no new events arrive, saving both input and output. Changing a Base URL alone cannot prevent those calls.

**Worked example.** Sending 2,000 fewer uncached input tokens on each of 100 calls saves ¥0.40 at a hypothetical ¥2 per million. If those same 200,000 tokens would have been cached at ¥0.20 per million, the saving is only ¥0.04. These illustrative rates assume equal outcomes, retries and other usage.

**Check your own costs.** Compare total charges for equivalent completed tasks on the same model and route, including retries and cache effects. Lite shows usage and cost fields reported since startup. Without a comparable baseline, savings are unknown. Check the provider invoice for final charges. A fixed subscription fee stays the same.

In the historical controlled run, the 10 models with at least 12 valid records per arm had a median per-model cost change of **+0.4%**, close to flat. See the [appendix](#evidence) and [run report](./RUN-REPORT.en.md).

## Developer quick start

Use Node.js 20+ from the root of a checkout containing this fix. Avoid `npx uao`. Choose one shell below to save the DeepSeek configuration and start the proxy. Leave the terminal open.

**Windows PowerShell**

```powershell
node .\bin\uao.js setup --mode proxy --provider deepseek --upstream https://api.deepseek.com --yes
node .\bin\uao.js proxy --port 8787
```

**macOS / Linux**

```bash
node bin/uao.js setup --mode proxy --provider deepseek --upstream https://api.deepseek.com --yes
node bin/uao.js proxy --port 8787
```

Back up the client base URL and follow the steps above. Open [local metrics](http://127.0.0.1:8787/metrics) in a browser. Compare `billing.upstreamAttempts` and `billing.successfulResponses` before and after a message. Health checks only confirm readiness. Restore direct access before Ctrl+C.

**Key documents:** [Install & diagnostics](./docs/INSTALL.md) · [Update channels & signing](./docs/UPDATE.md) · [Compatibility matrix](./docs/COMPATIBILITY.md) · [Benchmark spec](./docs/BENCHMARK.md) · [Stage 2 run report](./RUN-REPORT.en.md)

## Why this exists

Gateways and SDKs — LiteLLM, the official OpenAI / Anthropic / DeepSeek clients, vLLM- and SGLang-facing
proxies — expose caching as a **whole-prompt** property: the provider either finds a matching prefix and
bills it as a cache read, or it does not. None of them can answer the question a long-running agent
actually needs answered, which is *"is this one tool result worth keeping byte-identical?"*

UAO moves that decision into the judgment layer and answers it with the **price ratio** of the sheet that
is serving the request right now: the cache discount (`miss ÷ hit`) compared against the output price
(`miss ÷ out`). When the discount dominates, prefix protection wins and the record is kept verbatim; when
output dominates, compressing the tail is cheaper than paying to regenerate it. The same code therefore
protects a prefix on one model and shrinks it on another — which is precisely why the rule cannot be a
fixed policy inside a gateway that only ever sees opaque strings.

This is an **interim patch, not a replacement** for provider caching. UAO never creates a cache and never
bills cheaper than the provider's own sheet; it only avoids destroying a prefix the provider was already
willing to discount. The durable home for this decision is upstream — an API that accepts per-segment
protection hints — and the day a provider ships one, this layer collapses into a hint producer. Until
then, the decision needs something that sees both the message list and the price table, which is what
[`src/core/cache-economics.js`](./src/core/cache-economics.js) and the tool-output retention store are.

## Feature maturity, in detail

> [!IMPORTANT]
> **Verified vs. Mocked vs. Future:** We explicitly distinguish what has been executed locally from mocked integrations and planned empirical work.

- **Verified in Local Tests (Node.js + Python CLI/Proxy + Package Check):**
  - Core engine: `UniversalAgentOptimizer`, `cache-economics`, `model-prices`, `session-lifecycle`, `invocation-controller`, `tool-governance`, `static-context-dedup`, `tool-output-retention`, `context-selector`
  - Built-in adapters: `BaseAgentAdapter`, `OpenAICompatibleAdapter`, `AnthropicAdapter`, `CustomAgentAdapter`, `MCPToolAdapter`, `LangGraphAdapter`
  - State providers & single-compressor gate: `NoopStateProvider`, `CompanionStateProvider`, `SingleCompressorCoordinator`
  - Observability: `UniversalTokenLedger`, `CostTracker`, `CacheTracker`, `AuditLog`
  - Local HTTP transparent proxy & Python client (`createProxyServer`, `python/uao_client.py`) verified end-to-end against local HTTP stub upstreams
  - CLI (`bin/uao.js`), TypeScript declaration export coverage (`types/index.d.ts`), `npm pack` tarball verification, and v1 legacy compatibility (`src/session-rotation.js`, `src/static-context-dedup.js`, `src/token-ledger.js`, etc.)
- **Tested Against Local Mocks Only (Pending Live Integration):**
  - External optimizer adapters: `HeadroomPlugin`, `ContextCompressPlugin`, `RTKPlugin` (`src/plugins/external-optimizer.js`) — HTTP/CLI contracts, circuit-breaker failover, and fallback paths are verified against local mocks; live external daemon runs have not yet been executed in CI.
  - The default benchmark uses simulated traffic. The appendix separately documents historical paid runs. Repeating live calls incurs charges.
- **Out of Scope by Design:**
  - Multi-provider billing/routing gateways (delegated to gateway layers such as LiteLLM).
  - Real-time GPU token-scoring inference (`LLMLingua`-style local model compression).

---

## What UAO Does Not Do

- It does not bypass a model provider's web/app quotas or access restrictions.
- It does not provide free API credits or API credentials.
- It does not guarantee a fixed percentage of savings.
- It must not sacrifice task correctness, critical memory, authorization boundaries, or user data to reduce tokens.

---

## Effectiveness Contract

1. **Only `role: 'tool'` outputs are compressed.** Tool results carried in `role: 'user'` messages are passed through untouched.
2. **Unknown models need an injected price table.** A model with no price entry silently falls back to the default (`deepseek-chat`) rates, which distorts net savings. `ratesAt()` flags this with `unknownModel: true`, and the source CLI proxy logs a one-time stderr warning per model. Point `UAO_PRICE_TABLE` at a JSON file (`{ "<model-id>": { "cacheMiss", "cacheHit", "cacheWrite", "output" } }`, USD per 1M tokens; OpenRouter `/models` `pricing` fields are also accepted). Set `UAO_PRICE_STRICT=1` to throw on any unmatched model instead of estimating.
3. **Rewriting history breaks the provider's prefix cache.** Any change to earlier messages invalidates vendor prefix caching; in measurements on Gemini, cache hits dropped to zero. Weigh compression savings against lost cache discounts (see the cross-provider measurement report; link to be added once it is published in this repo).

In `/metrics`, `billing.requests` only counts successes with usage. Check `costReports` first. Zero reports means cost is unknown.

---

## Supported Integrations & Compatibility Matrix

For host integrations, see [task receipts, prerequisites and reference settings](./docs/TASK-ACCOUNTING.md).
The [real-data replay](./benchmarks/task-accounting/RESULTS.md) covers 10,448 usage receipts and 2,786 tool observations, with results for all three retention settings.
Run `node docs/task-example.mjs` offline to check a rejected attempt, a paid fallback and a replayed receipt.

See the full [Compatibility Matrix](./docs/COMPATIBILITY.md) for per-path status (`Verified`, `Partial`, `Mock-only`, `Unsupported`, `Planned`).

- **Core API (`universal-agent-optimizer`)**: Framework-neutral Node.js (`>=20.0.0`) ESM library — all core modules verified.
- **Local HTTP Proxy (`uao proxy`)**: OpenAI / Anthropic / DeepSeek compatible transparent proxy (`127.0.0.1` default bind) — token ledger, cache gate, and external optimizer coordination verified; higher-level lifecycle signals (invocation control, session rotation, context ACL) require framework integration.
- **DSH Bundle Adapter ([`packages/dsh-bundle`](./packages/dsh-bundle/README.md))**: Separate `universal-agent-optimizer-dsh` package with `dsh.bundle.patch` -> `cordis.patch.yml` — verified on `@deepseek-ai/dsh@0.2.1-rc.5`.

---

## Installation reference & integration modes

### 1. Source CLI

The project keeps the repository URL, package name `universal-agent-optimizer`, class `UniversalAgentOptimizer` and `uao` command for compatibility. Existing integrations need no rename.

Proxy options take precedence in this order — flags, environment, saved configuration. Use the same `--profile` for setup and proxy. For OpenAI, change both provider and upstream to `openai` and `https://api.openai.com`. See the [installation guide](./docs/INSTALL.md).

These are independent offline checks. Paid benchmarks, updates and uninstall are separate operations. The old `mirror/` archive contains historical maintenance scripts and reports. Do not run them.

```bash
node bin/uao.js doctor --json
node bin/uao.js benchmark
node bin/uao.js plan check
node bin/uao.js run --plan --dry-run
```

See the [update channel contract](./docs/UPDATE.md) for the manifest fields and mirror build process.
`uao update` never runs automatically. `--check` only reads the configured update manifest;
`--channel alpha|stable` selects a release channel (alpha is the default), and `--auto` is an
explicit non-interactive invocation for scripts, not a background updater. Update sources are tried
sequentially in `src/cli/update-sources.js`: the static mirror first, then GitHub Releases. The
manifest SHA-256 is required before either a fast-forward-only Git pull or an archive replacement.
Set `UAO_UPDATE_MIRROR_URL` / `UAO_UPDATE_RELEASE_URL` to override the source URLs.

---

## Security Model & Safe Defaults

- **Loopback-only proxy by default:** `uao setup` and `uao proxy` bind to `127.0.0.1` (never `0.0.0.0` unless explicitly requested).
- The proxy forwards client authentication headers. Keys stay out of proxy config.
- **Backup & reversible uninstall:** `uao setup` and `uao uninstall` back up existing config files before writing/removing, and `uao uninstall` never deletes token ledgers or user-authored files without explicit `--purge-data --confirm-purge`.

---

### 2. Embedded Middleware Mode (JS / TypeScript)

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
    // Call your OpenAI / Anthropic / local LLM client using preparedPayload.messages & preparedPayload.tools
    return {
      content: 'Done.',
      usage: { prompt_tokens: 1200, prompt_cache_hit_tokens: 900, completion_tokens: 45 },
    };
  },
});

console.log(result.telemetry);
```

### 3. Local HTTP Proxy + Python Client Mode

```js
import { createProxyServer } from 'universal-agent-optimizer';

const proxy = createProxyServer({
  upstreamBaseUrl: 'https://api.openai.com', // or DeepSeek / Anthropic / local Ollama / vLLM
});

proxy.listen(8787, '127.0.0.1');
// Routes: POST /v1/chat/completions | POST /v1/messages | GET /health | GET /metrics
```

See [python/README.md](./python/README.md) and [python/uao_client.py](./python/uao_client.py) for zero-dependency Python 3.9+ and OpenAI/LangGraph SDK examples.

---

## Repository Structure

```text
bin/
└── uao.js                           # CLI (`proxy`, `benchmark`, `inspect-ledger`)
python/
├── uao_client.py                    # Zero-dependency Python 3.9+ HTTP proxy client
└── README.md                        # Python / OpenAI SDK / LangGraph integration guide
types/
└── index.d.ts                       # Full TypeScript declarations matching `src/index.js`
src/
├── index.js                         # Public exports for v2 Usage-Aware Optimizer
├── model-prices.js                  # Compatibility shim for legacy token-ledger imports
├── core/
│   ├── optimizer.js                 # Unified prepareRequest / afterResponse / optimizeRequest pipeline
│   ├── cache-economics.js           # Provider cache profiles & net-savings cost gate
│   ├── model-prices.js              # Multi-provider USD & legacy CNY pricing tables
│   ├── session-lifecycle.js         # 7-step transactional rotation + rollback
│   ├── invocation-controller.js     # Dedup, backoff, budget gate, urgent priority bypass
│   ├── tool-governance.js           # Scene/role filtering, schema hash, loop/dead-tool guards
│   ├── tool-output-retention.js     # Lossless stdout retention + line/keyword retrieval
│   ├── static-context-dedup.js      # Generic fingerprint-based system/reference dedup
│   └── context-selector.js          # Multi-tenant Fail-Closed Scope ACL selection
├── adapters/
│   ├── base.js                      # Provider-neutral NormalizedAgentTurn contract
│   ├── openai-compatible.js         # OpenAI / DeepSeek / OpenRouter / vLLM / Ollama
│   ├── anthropic.js                 # Anthropic Messages + cache_control + cache_read/write
│   ├── custom-agent.js              # Custom Node.js agent loop integration
│   ├── mcp.js                       # MCP tool schema & result metadata normalization
│   └── langgraph.js                 # LangGraph node/state wrapper
├── plugins/
│   ├── state-provider.js            # Optional StateProvider (NoopStateProvider, CompanionStateProvider)
│   ├── compression.js               # Single-Compressor Coordinator + quality/cache gates
│   └── external-optimizer.js        # CircuitBreaker + Headroom / context-compress / RTK plugins
├── observability/
│   ├── token-ledger.js              # Session/model/provider ledger (observed vs estimated)
│   ├── cost-tracker.js              # Net savings attribution & cache rebuild tracking
│   ├── cache-tracker.js             # Prefix stability & cache hit tracking
│   └── audit-log.js                 # Structured optimization decision & ACL audit log
├── proxy/
│   └── server.js                    # Zero-dependency HTTP transparent proxy
└── *.js                             # Original v1 legacy modules (preserved for compatibility)
tests/
├── unit/                            # Core, CLI & TypeScript declaration tests
├── integration/                     # OpenAI/Anthropic/MCP/LangGraph/Proxy/Python & benchmark smoke tests
├── regression/                      # V1 backward-compatibility & legacy shim verification
└── benchmark/run-benchmark.mjs      # 10-scenario zero-cost simulated benchmark harness
lite/                                # Windows candidate builder, launcher and offline smoke test
scripts/                             # Internal legacy production tools — NOT shipped in the npm package; do not run (see scripts/README.md)
tests/benchmark/empirical/results/   # Raw benchmark run output — not shipped in the npm package
docs/                                # Research, audit, architecture, benchmark, roadmap docs
```

---

## Development & Testing

Requirements: **Node.js >= 20.0.0** (optional **Python >= 3.9** for Python proxy integration test; zero third-party runtime dependencies).

```bash
# Run all unit, integration, and legacy compatibility tests
npm test

# Run individual test suites
npm run test:unit
npm run test:integration
npm run test:regression

# Run the 10-scenario zero-cost simulated benchmark
npm run benchmark

# Validate the release plan and the zero-request dry-run schedule (no API calls)
npm run plan:check
npm run plan:dry-run

# Acceptance suite A–G: plan shape, budget sum, NDJSON schedule, quantile / CI math
npm run accept
```

`npm run accept` is the release gate: it reads `benchmark/plan.full.json` as the single source of truth,
re-derives `Σ costN12USD × runs/12`, and proves `uao run --plan --dry-run` emits 528 NDJSON lines
(264 baseline / 264 treatment) without touching the network.

A4 requires historical `real-*.jsonl` files absent from the public checkout. A failure there alone does not diagnose proxy startup.

## License

MIT — what you may and may not do:

**You may:** use it commercially, modify it, deploy it privately, redistribute it, embed it in a closed-source product. Keep the copyright notice and `LICENSE`.
**You may not:** claim the author endorses your product; advertise "-50 %" as a guarantee for any model or workload; remove `LICENSE` and claim authorship; present our measurements as results for *your* workload without re-measuring.

<a id="evidence"></a>

## Appendix · Measurements and feature comparisons

### Historical cost comparison

Bill uses the reported `usage.cost`. Volume prices tokens at the cache-miss rate. Neither predicts an individual bill.

Volume first, because it is the column that does not move with the provider's cache luck. Every arm
below has n≥2 on a 7-turn protocol; "volume" is the same tokens priced at the cache-miss rate, so a
provider-side cache wobble cannot masquerade as a saving.

> **Source and conditions of the 22-model table below:** 7-turn protocol, n=2–5 per arm, run through OpenRouter with **no provider lock** (routing drifts, so parts of the bill column reflect cache luck); that batch recorded no git rev per row. None of the old numbers were deleted — for the adequately sampled models, these conclusions are superseded by the Stage 2 section below. Full reconciliation: [RUN-REPORT.en.md](./RUN-REPORT.en.md).

| Model | Volume ↓ | Bill ↓ | n (base/UAO) | Notes |
|---|---:|---:|---:|---|
| `deepseek-v4-pro` | -27.3 % | **-56.9 %** | 3/3 | bill wins, volume only -27 %; high variance — one UAO run cost 3× the other two, dropping it gives -75 %, so read the range as -57 %…-75 % |
| `glm-5.3` | -2.7 % | -39.7 % | 2/2 | almost all of the win is cache survival |
| `claude-haiku-5.5` | -39.5 % | -32.5 % | 2/2 | |
| `seed-2-1-turbo` | -38.1 % | -32.3 % | 3/3 | |
| `gemini-3.8-flash` | -31.0 % | -32.0 % | 2/2 | |
| `gpt-6.1-sol` | -40.0 % | -31.3 % | 2/2 | |
| `claude-opus-5.5` | -45.6 % | -29.7 % | 2/2 | |
| `claude-sonnet-5.5` | -42.4 % | -29.3 % | 2/2 | |
| `kimi-k3` | -35.9 % | -26.0 % | 2/2 | |
| `mistral-small-2603` | -36.0 % | -18.2 % | 3/3 | |
| `muse-ember` | -52.7 % | -16.8 % | 2/2 | biggest volume cut, mid-pack on bill |
| `grok-4.7` | -35.7 % | -15.4 % | 2/2 | |
| `gpt-6-luna` | -24.7 % | -14.1 % | 5/5 | |
| `muse-wonder` | -39.3 % | -12.7 % | 2/2 | |
| `mimo-v2.6-pro-ultraspeed` | -35.5 % | -11.1 % | 2/2 | |
| `qwen4-max` | -24.1 % | -10.1 % | 2/2 | |
| `hy4-preview` | -47.5 % | -9.6 % | 2/2 | volume cut thrown away by cache loss |
| `gemini-4-hydrogen` | -6.1 % | -6.4 % | 3/2 | cache-protect guard: both columns near zero |
| `grok-4.3` | ⚠ +8.2 % | -6.4 % | 2/2 | volume regression, bill still down |
| `mimo-v2.6-flash` | ⚠ +4.2 % | ⚠ +1.5 % | 2/2 | both columns up |
| `hy4-flash` | ⚠ +6.7 % | ⚠ +16.4 % | 3/3 | both columns up, worst bill |
| `deepseek-v4.1-flash` (before our fix) | -33.9 % | ⚠ **+81.0 %** | 2/2 | see below |
| **per-model median of 22 models** | **-35.6 %** | **-16.1 %** | | 19 of 22 cut volume, 19 cut the bill, 18 do both |

The -16.1 % printed in the table above is the per-model bill median across the 22 models; the -16.1 % in the Stage 2 section below is the pooled sum over all 528 rows — the same number, different calibers, different data.

End-to-end, on a QQ-bot-shaped workload (12 turns, one provider locked):

| Arm | n | Mean bill / run | Volume ↓ |
|---|---:|---:|---:|
| baseline | 3 | $0.01235 | — |
| UAO | 4 | $0.00738 | -26.4 % |
| serialize-then-slim ceiling | 2 | $0.00716 | -38.6 % |

That is a -40.2 % bill against a -42.0 % ceiling: **UAO sits *on* the ceiling, it does not beat it.**
Anyone who quotes a bigger number is quoting the cache, not the optimizer.

### Stage 2 (2026-11-29): full 528-row controlled run

**Conditions:** 22 models × n=12 × two arms, via OpenRouter, **no provider lock**; code state rev `c71fd28` + one uncommitted harness diff; 528/528 rows in ~8.5 hours, fail=0, 429=0; total spend $16.8211; valid rows (`turns===7 && !truncated && !fail && !invalid`) baseline 186 / treatment 182. Full method and audit: [RUN-REPORT.en.md](./RUN-REPORT.en.md).

**Headline — the 10 models with ≥12 valid rows in both arms: volume +0.3% / bill +0.4% (10 models, 12 valid rows per arm; median of the per-model deltas; per-model values in the table below and Table A of [RUN-REPORT.en.md](./RUN-REPORT.en.md)) — essentially flat.** The previously printed -0.2% / +0.9% contradicted the run report’s own Table A and is corrected. The previously reported -35.6% volume median did not reproduce this round.

> **PROVENANCE (2026-11-29):** the original results/run.jsonl was overwritten by a `--dry-run` and lost on 2026-11-29; the numbers here were cross-checked against the 528 per-row records in the run log stage2b-run.out.log.
> The all-rows -16.1% recomputes from the log; the 19-model -13.0% / -6.6% pair depends on the turns==7 filter, is not recomputable (under trunc=n in the run log: 19 models excluding ds-v4-pro yield -8.8% / -4.5%, while 20 models yield -10.3% / -5.3%), and is kept only as the audited record.
> Recomputable / not-recomputable inventory: [docs/SALVAGE-RECAPTURE.md](./docs/SALVAGE-RECAPTURE.md).

Per model (volume = non-cached input tokens, bill = USD; b/t = valid rows per arm):

| Model | b/t | volume Δ | bill Δ |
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

Into no conclusion: `tencent/hy4-flash` and `tencent/hy4-preview` (0 valid rows per arm; reasoning consumed the max_tokens=700 cap and nearly every row was truncated), `deepseek/deepseek-v4-pro` (0 valid baseline rows). Exploratory numbers, never headline: pooled across all 528 rows bill -16.1% (recomputable from the log — this is the pooled sum over 528 rows, not the per-model median of 22 models above); medians over the 19 comparable models volume -13.0% / bill -6.6% — exploratory: the original 528-row data is lost and cannot be recomputed; under trunc=n in the run log, the 19-model median (excluding ds-v4-pro) is -8.8% / -4.5% (20-model median: -10.3% / -5.3%).


### Limitations (this run)

1. Truncation is asymmetric between arms — treatment 19.7%, baseline 17.4% (run-log caliber; the previously printed 22%/15% cannot be derived from any surviving evidence and are withdrawn) — and can bias the comparison either way.
2. Truncated outputs are shorter, which deflates the treatment arm’s actual generation and bill; its savings may be overstated.
3. OpenRouter routes across providers between requests; price and cache behavior follow the route, so the A/B deltas cannot all be attributed to UAO.
4. The `correctness` field is unreliable; no task-accuracy conclusions are drawn from it.
5. The `no_thinking` metadata was written unconditionally this run, so its real effect cannot be proven from it (the code was fixed after the run; the existing 528 rows are unchanged).

**The conclusion, in one sentence:** savings depend on binding a provider; in environments where routing is not controllable, the benefit cannot be measured.

### When it does *not* help (read before installing)

- **High prefix-cache hit rate.** If the provider serves ~99 % of the prompt from cache, editing earlier messages turns 50× cheaper cache reads into expensive misses. UAO now *freezes* such sessions (`cacheGuards`) instead of compressing them: the honest outcome is "no loss, no gain".
- **Small prompts near the cache threshold.** Below the vendor's minimum cacheable prefix, compression and caching are mutually exclusive. UAO chooses the cache.
- **One huge JSON dump that contains facts.** Blind head/tail slicing loses information. Measured: bill -32.9 % while the buried `TRACE_ID` probe went from **1/1 (baseline) to 0/1 (optimized)**. Fixed in `f429f48` — structured payloads are never sliced, IDs are preserved verbatim, and any truncation is labelled `MIDDLE OMITTED: N chars (this is NOT the full output)`. Re-measurement pending; until then treat this row as `pending`.
- **Reducing tokens is not the goal.** A 40 % token cut can produce a 5 % bill cut, or a bill *increase*, when it damages the prefix cache.

### The same model can have two price sheets

Fatal trap when choosing a strategy: on OpenRouter one model id can expose several third-party routes with **opposite cache economics**, and the top-level `pricing` is simply whichever route is listed first.

| Route for `deepseek/deepseek-v4.1-flash` | miss : hit : out (per 1M) | cache discount | output ratio | strategy UAO picks |
|---|---|---|---|---|
| top-level (Wafer) | $0.051 : $0.018 : $0.567 | 2.83× | 11.1× | output-first |
| Baidu / official route | $0.150 : $0.003 : $0.600 | **50×** | **4×** | **cache-protect** |
| DeepSeek official (CNY) | ¥1.00 : ¥0.02 : ¥4.00 | **50×** | **4×** | **cache-protect** |

UAO therefore resolves prices per `(model, provider)` and, when the provider is unknown, assumes the **most cache-friendly** sheet. Guessing wrong towards "compress" costs an order of magnitude more than guessing wrong towards "keep the cache".

### How to read the results

The three sets of numbers answer three different questions, and the only difference is the conditions: the QQ-bot batch (12 turns, **one Baidu node locked**, rev `ade168e`, n=3/4/2 → bill -40.2%, volume -26.4%) shows what UAO does when the route is fixed; the Stage 2 batch (528 rows, OpenRouter, **no lock**) shows what happens when routing drifts (adequately-sampled headline: volume +0.3% / bill +0.4%, the median of the Table-A per-model deltas); the pooled all-528-row bill -16.1% is appendix-level evidence only, because truncation is asymmetric between the arms. The three do not contradict each other: UAO’s benefit rides the cache-pricing path, and a route change removes that path — Stage 2 measured “no visible saving there”, not “the saving was disproven”. Full reconciliation: [RUN-REPORT.en.md](./RUN-REPORT.en.md).

### Limitations (honest boundaries)

- Works **only on `role:"tool"` outputs.** `role:"user"` messages are never touched.
- One process, one middleware: no routing, no key pooling, no multi-tenant quota.
- Unknown models fall back to a conservative price sheet; inject `UAO_PRICE_TABLE` for accuracy.
- Provider-based pricing needs the upstream to report `provider`; streaming paths only see it when the upstream includes it in the usage chunk.
- The compaction ledger is in-memory and bounded: after a restart or eviction a session may pay one prefix rebuild.
- Multimodal content is not verified.
- Measurement basis: the 22-model and QQ-bot batches are n=1–5 directional runs, not statistical significance; Stage 2 reached n=12 per arm, and its own limitations are listed in its section above.

### How UAO differs from existing tools

Most existing tools focus on **stateless, per-turn prompt compression** or **LLM routing**. Long-running agents fail economically and reliably for different reasons:

| Layer | Existing Ecosystem | Usage-Aware Optimizer Differentiator |
|---|---|---|
| **KV-Cache Economics** | Generic token reduction (can accidentally bust cached prefixes and cost *more*) | **Cache-Aware Cost Gate (`src/core/cache-economics.js`)**: computes `Net Savings = Baseline - (Optimized + Overhead + Cache Rebuild Penalty)` and blocks prefix rewrites unless net ROI is positive. |
| **Session Lifecycle** | Hard resets or lossy rolling summaries | **7-Step Transactional Rotation (`src/core/session-lifecycle.js`)**: `await` flush -> verify persistence -> build structured handoff -> reset -> verify recovery -> atomic rollback on failure. |
| **Autonomous Wakeups** | Polls / heartbeats billed at full rate | **Invocation Controller (`src/core/invocation-controller.js`)**: event dedup, cooldown & exponential backoff, budget gates, plus a guaranteed **Priority Bypass** (`urgent` / `user_direct`). |
| **Tool Governance & Output** | All schemas sent every turn; raw stdout truncated blindly | **Tool Governance (`src/core/tool-governance.js`) & Retention Store (`src/core/tool-output-retention.js`)**: scene/role schema pruning, loop/dead-tool guards, lossless line-range/keyword retrieval. |
| **Multi-Tenant Isolation** | Flat context pools | **Fail-Closed Scope ACL (`src/core/context-selector.js`)**: strict scope isolation across tenants, channels, workspaces, and sub-agents. |
| **External Optimizers** | Isolated tools competing over the same prefix | **Single-Compressor Coordinator + Circuit Breaker (`src/plugins/compression.js`, `src/plugins/external-optimizer.js`)**: safe adapter integration for Headroom, `context-compress`, and RTK with quality gates and fallback. |

For detailed design rationale and competitive analysis, see [`docs/`](./docs/):
- [Competitor Audit](./docs/COMPETITOR_AUDIT.md)
- [Architecture Gap Analysis](./docs/ARCHITECTURE_GAP_ANALYSIS.md)
- [Differentiation Strategy](./docs/DIFFERENTIATION.md)
- [Universal Architecture](./docs/ARCHITECTURE.md)
- [Layered Memory Architecture (Opt-In)](./docs/MEMORY_ARCHITECTURE.md)
- [Installation & Diagnostics Guide](./docs/INSTALL.md)
- [Compatibility Matrix](./docs/COMPATIBILITY.md)
- [Benchmark Specification](./docs/BENCHMARK.md)
- [Roadmap](./docs/ROADMAP.md)

---

### Simulated Benchmark Summary (`S1`–`S10`)

> **Disclaimer:** Results below were measured by running `npm run benchmark` (`node tests/benchmark/run-benchmark.mjs`) in **SIMULATED mode (`ZERO API SPEND`)**. They validate the cost model, cache-gate math, invocation throttling, retention compression, and rotation mechanics deterministically—they do **not** claim empirical live production API savings.

| Scenario | Model | Baseline | Optimized | Net Savings | TaskOK | Regression | Overhead |
|---|---|---:|---:|---:|---:|---:|---:|
| S1: Normal Multi-Turn Chat (10 turns) | `deepseek-chat` | \$0.00626 | \$0.00557 | 11.1% | 100% | 0% | 12.89ms |
| S2: Long Conversation (60 turns) | `deepseek-chat` | \$0.23480 | \$0.03602 | 84.7% | 100% | 0% | 5.69ms |
| S3: Multi-turn Tool Calling & Loop Guard | `gpt-4o-mini` | \$0.01122 | \$0.00285 | 74.6% | 100% | 0% | 1.87ms |
| S4: Large Tool Output & Retention Recovery | `claude-sonnet-4` | \$0.06099 | \$0.01089 | 82.1% | 100% | 0% | 0.93ms |
| S5: Long Coding Agent (30 steps, 80 tools) | `claude-sonnet-4` | \$0.19689 | \$0.17131 | 13.0% | 100% | 0% | 4.19ms |
| S6: Multi-Agent Workflow & Scope ACL | `gpt-4o-mini` | \$0.00324 | \$0.00162 | 50.0% | 100% | 0% | 0.48ms |
| S7: Proactive Wakeups (50 triggers, 5 urgent) | `deepseek-chat` | \$0.34190 | \$0.04103 | 88.0% | 100% | 0% | 0.45ms |
| S8: Session Rotation & Recovery | `deepseek-chat` | \$0.00335 | \$0.00051 | 84.6% | 100% | 0% | 0.17ms |
| S9: Memory Retrieval & Cross-Scope Isolation | `gpt-4o-mini` | \$0.00065 | \$0.00012 | 82.2% | 100% | 0% | 0.18ms |
| S10: Mixed-Model Routing (Claude + GPT-4o-mini Flush) | `claude-sonnet-4` | \$0.05100 | \$0.01959 | 61.6% | 100% | 0% | 0.03ms |

---

### Real-Billing Results (2026-11-28, OpenRouter)

> **How this relates to the table above:** the table above is SIMULATED (proves the accounting math); this section is **real money** (proves the bill). Different accounting basis — do not mix the numbers.
> Basis: directional smoke test, n=1–2 per arm, no statistical-significance claim. Every number comes from the upstream `usage.cost` plus a self-computed "no-cache hypothetical cost"; **UAO's own metrics are not used** (`metrics.costComparison.steps` is always 0 on the proxy path).
>
> **Superseded where it overlaps:** this is the earlier, narrower 12-turn coding-agent run over 9 models. Where it overlaps the 22-model 7-turn table at the top of this file, the top table takes precedence; and for the adequately sampled models, the Stage 2 section above supersedes both. Kept because the fidelity probe (`TRACE_ID` recall) and the Kimi output-cost lesson only exist here.

Scenario: 12-turn coding agent, 3KB static system prompt, three 3.9KB `role:'tool'` outputs, and at turn 10 the agent is asked to recall a `TRACE_ID` buried in the second output (information-fidelity probe). Each run uses a unique nonce for a cold start; arm order alternates per cycle.

| Model | No-cache cost delta | Real billing delta | Input token delta | Cache hits (optimized) | Correctness |
|---|---:|---:|---:|---:|---|
| `deepseek/deepseek-v4-pro` | 38.0% | **50.2%** | -46% | 10880 | **1/2** |
| `openai/gpt-6-luna` | 41.0% | 27.6% | -48% | 11024 | 2/2 |
| `google/gemini-4-hydrogen` | 37.9% | **6.7%** | -46% | **0** (baseline 11308) | 2/2 |
| `anthropic/claude-sonnet-5.5` | 29.3% | 29.3% | -42% | 0 (baseline 0) | 2/2 |
| `z-ai/glm-5.3` | 14.1% | 39.7% | -41% | 9216 | 2/2 |
| `moonshotai/kimi-k3` | **-11.3%** | 26.0% | -34% | 14208 | 2/2 |
| `openai/gpt-6.2-astra` | 43.7% | 34.3% | -47% | 11457 | 1/1 |
| `anthropic/claude-fable-5.2` | 25.5% | 25.5% | -36% | 0 | 1/1 |
| `google/gemini-4-neon` | 36.3% | **8.9%** | -44% | **1050** (baseline 11358) | 1/1 |

**How to read it**

1. **The gap between the two delta columns is cache damage.** "No-cache cost" only measures how much the request shrank; the real-billing column is what you pay. The difference is what rewriting history cost you in lost prefix cache.
2. **Near-useless for Gemini**: baseline hit 11.3k cached tokens, optimized hits **0** — 46% fewer tokens, only 6.7%/8.9% lower bill.
3. **Potentially negative for Kimi K3**: no-cache cost went **up** 11.3%, because responses grew from 1794 to 2634 tokens and output is priced 83× higher than input. For output-heavy/input-cheap models compression can lose money.
4. **Cleanest on Claude**: no prefix caching is in play (requires explicit `cache_control`), so bill savings = token savings.
5. **Functional risk**: `deepseek-v4-pro` lost the `TRACE_ID` in 1 of 2 runs. Savings must never be bought with information loss.

**Activation contract (confirmed empirically; previously undocumented)**

- Only tool outputs in `role:'tool'` are compressed. The same content in `role:'user'` is **left untouched (no-op)**. Custom agents must use standard tool messages.
- Unknown models need an injected price table: the built-in table **silently falls back to `deepseek-chat` pricing** for unrecognised models (only `estimated:true` as a hint), which skews accounting by an order of magnitude (83× for Kimi). The empirical harness injects real prices to avoid this.
- Rewriting history breaks provider prefix caches. Decide per model using the table above; do not enable globally.

Reproduce: `node tests/benchmark/empirical/real-ab.mjs --mock --cycles 1` (zero cost, plumbing only).
Full report: [`tests/benchmark/empirical/REPORT-2026-11-28.md`](./tests/benchmark/empirical/REPORT-2026-11-28.md).

#### Excluded models: `runs: 0` in `benchmark/plan.full.json`

The release plan runs 22 models, 12 runs per arm: \$16.3812 USD, inside the $15.02 balance + $2.00 auto top-up. The **11** ids below stay **in the file** with `runs: 0` and a reason, because every one of them already appears in `real-*.jsonl` — the gap is measured, not imagined. (`real-*.jsonl` contains 33 distinct model ids: 22 with a budget record plus these 11; the plan deliberately lists the intersection of data, never a round number filled in from memory.) `uao plan check` refuses a `runs: 0` entry without a reason, and `npm run accept` diffs this table against the plan in both directions, so the count cannot quietly drift.

<!-- uao:plan-exclusions:start -->
| Model | Why it is not in the 22 (`reason`, verbatim from `benchmark/plan.full.json`) |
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
