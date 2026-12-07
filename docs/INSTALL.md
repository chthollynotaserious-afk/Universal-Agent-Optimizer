[English](./INSTALL.md) | [简体中文](./INSTALL.zh-CN.md)

# Installation & Diagnostics Guide

## 1. Important Package Status Note

- `universal-agent-optimizer` (`2.0.0-alpha.2`) and `universal-agent-optimizer-dsh` (`2.0.0-alpha.2`) are **not yet published** on the public npm registry (`npm view universal-agent-optimizer` returns `E404`).
- **Do not run `npx uao ...`**: on npm, the unscoped name `uao` belongs to an unrelated `0.0.0` package.
- Until published to npm, install from a local clone or packed `.tgz` tarballs. Once published, use the package-qualified invocation:

```bash
npm exec --yes --package=universal-agent-optimizer -- uao --help
```

## 2. Local / Development Installation (Current Pre-Release Path)

```bash
git clone https://github.com/chthollynotaserious-afk/Agent-token-optimizer.git
cd Agent-token-optimizer
node bin/uao.js --help
```

Or install globally from the local directory:

```bash
npm install --global .
uao --help
```

## 3. Guided Setup (`uao setup`)

Run the interactive setup wizard (or pass `--yes` for non-interactive mode):

```bash
# Local HTTP proxy mode (safe default bind: 127.0.0.1)
uao setup --mode proxy --upstream https://api.openai.com --yes

# Preview without writing any files
uao setup --mode proxy --upstream https://api.openai.com --dry-run
```

Security defaults:
- Default proxy bind address is `127.0.0.1` (never `0.0.0.0`).
- API keys are never written to config files; UAO reads them from environment variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`).
- Existing config files are backed up (`*.uao-backup-*`) before modification.

## 4. DSH (DeepSeek Harness) Bundle Installation

Always test in a disposable DSH profile first (never modify your active production profile directly):

```bash
# 1. Pack core and DSH bundle tarballs
npm pack --pack-destination /tmp/uao-pkg
npm pack ./packages/dsh-bundle --pack-destination /tmp/uao-pkg

# 2. In a disposable profile (e.g. uao-test), install via dsh plugin add
dsh plugin --profile uao-test add /tmp/uao-pkg/universal-agent-optimizer-dsh-2.0.0-alpha.2.tgz

# 3. Verify bundle registration and Cordis patch application
dsh --profile uao-test --dump-config
```

Note for pre-publish local testing: because `universal-agent-optimizer` is not yet on npm, add a `pnpm-workspace.yaml` `overrides` entry pointing `universal-agent-optimizer` to the packed core `.tgz` inside the disposable test profile before running `dsh plugin add`.

## 5. Diagnostics (`uao doctor`)

```bash
# Human-readable bilingual output (--lang auto|en|zh-CN)
uao doctor --lang en

# Machine-readable JSON output (language-neutral keys and error codes)
uao doctor --json

# Verify a specific DSH profile
uao doctor --profile uao-test
```

Possible overall statuses: `verified`, `partially_configured`, `unsupported`, `not_installed`.

## 6. Safe Uninstall (`uao uninstall`)

```bash
# Preview removal
uao uninstall --dry-run

# Remove UAO-created config and/or DSH bundle (preserves ledgers and user-authored files)
uao uninstall --profile uao-test --yes

# Also purge UAO-generated ledger/backup files (requires explicit second flag)
uao uninstall --purge-data --confirm-purge --yes
```

## 7. Connect Your Agent or IDE (Copy & Paste)

### 7.1 Local proxy (any OpenAI- or Anthropic-compatible client)

```bash
# Terminal 1: start the proxy (your API key stays in your own client)
uao proxy --upstream https://api.openai.com --provider openai --port 8787

# Terminal 2: print a ready-to-paste snippet (never written to disk)
uao print-config --client openai-compatible      # OPENAI_BASE_URL=http://127.0.0.1:8787/v1
uao print-config --client claude-code --json     # ANTHROPIC_BASE_URL=http://127.0.0.1:8787 (no /v1)
uao print-config --client cursor                 # Models settings: "Override OpenAI Base URL" (menu location varies by version)
uao print-config --client generic                # curl example + /health
```

For Claude Code start the proxy with `--upstream https://api.anthropic.com` (it serves `POST /v1/messages`). `uao setup --mode proxy --client <name>` prints the same snippet; add `--write` to also save it as `client-<name>.snippet.txt` next to the UAO config. Your global agent/IDE config is never modified. Run `uao doctor --check-connectivity` to verify the upstream is reachable and that no shell `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` bypasses the proxy.

#### Direct-provider usage and optional price tables

Run one proxy per authenticated upstream. Use `--provider deepseek` (or `deepseek-official`) with `https://api.deepseek.com`, `--provider byteplus` with the SDK base `https://ark.ap-southeast.bytepluses.com/api/v3`, or `--provider dashscope` with your regional SDK base ending in `/compatible-mode/v1`. Point the OpenAI-compatible client to the local `/v1` base. For these direct routes the configured provider determines accounting. The provider reported in a response can name the model vendor.

On a supported BytePlus or DashScope Chat Completions route, set `"stream_options": {"include_usage": true}` together with `"stream": true` in the client. Check the BytePlus model exceptions first. DeepSeek documents usage in the final content chunk, even if `include_usage` is omitted. UAO forwards the client's stream options. On `GET /metrics`, `billing.successfulResponses` counts completed 2xx responses, `billing.requests` counts those with usage, and `billing.usageMissingResponses` counts the others. Use `costReports` to distinguish upstream-reported zero from an absence of reported cost. [DeepSeek Chat API](https://api-docs.deepseek.com/api/create-chat-completion/), [BytePlus streaming](https://docs.byteplus.com/en/docs/modelark/streaming-output?redirect=1), [DashScope streaming](https://docs.modelstudio.console.alibabacloud.com/en/model-studio/stream).

The following opt-in ESM example builds a dedicated price table per proxy. It uses public rates checked on 2026-12-07, in USD per million tokens. DeepSeek Flash refers to `deepseek-flash` (V4.1-Flash-1017 at the time of the check) and Pro to `deepseek-v4-pro` (V4-Pro-0813). Pass a verified list of Chinese public holidays for every date range priced on the DeepSeek route. BytePlus covers Standard for the Singapore SDK surface and uses its published UTC+8 weekday schedule. DashScope covers the Singapore International deployment scope for `qwen3.8-flash`. Prices are model, service tier and region dependent. Verify the account's actual model ID, deployment scope, effective dates, promotions and credits before using these examples for estimates. [DeepSeek model pricing](https://api-docs.deepseek.com/quick_start/pricing/), [BytePlus Standard prices and schedule](https://docs.byteplus.com/en/docs/modelark/model-pricing?redirect=1), [BytePlus full precision](https://docs.byteplus.com/ja/docs/modelark/model-pricing), [Qwen3.8-Flash regional prices](https://docs.modelstudio.console.alibabacloud.com/en/model-studio/qwen3-8-flash#pricing).

```js
import { createPriceTable, createProxyServer, UniversalAgentOptimizer } from 'universal-agent-optimizer';

const rates = (cacheMiss, cacheHit, output, cacheWrite = cacheMiss) => ({
  cacheMiss, cacheHit, cacheWrite, output, reasoning: output,
});
const weekdays = [1, 2, 3, 4, 5];
const quotes = {
  deepseek: {
    timeZone: 'Asia/Shanghai', peakWeekdays: weekdays, peakWindows: ['09:00-12:00', '14:00-18:00'],
    models: {
      'deepseek-flash': {
        label: 'DeepSeek V4.1 Flash', provider: 'deepseek',
        off: rates(0.15, 0.003, 0.60), peak: rates(0.30, 0.006, 1.20),
      },
      'deepseek-v4-pro': {
        label: 'DeepSeek V4 Pro', provider: 'deepseek',
        off: rates(0.66, 0.022, 1.98), peak: rates(1.32, 0.044, 3.96),
      },
    },
  },
  byteplus: {
    timeZone: 'Asia/Singapore', peakWeekdays: weekdays, peakWindows: ['09:00-12:00', '14:00-18:00'],
    models: {
      'deepseek-v4-1-flash-economy-261017': {
        label: 'ModelArk Economy Standard', provider: 'byteplus',
        off: rates(0.12, 0.0024, 0.48), peak: rates(0.24, 0.0048, 0.96),
      },
    },
  },
  dashscope: {
    models: {
      'qwen3.8-flash': {
        label: 'Qwen3.8 Flash Singapore International', provider: 'dashscope',
        off: rates(0.15, 0.016, 0.47, 0.20),
      },
    },
  },
};

export function createPricedProxy(provider, upstreamBaseUrl, holidays = []) {
  if (!Object.hasOwn(quotes, provider)) throw new Error(`No quote for ${provider}`);
  const priceTable = createPriceTable({ ...quotes[provider], holidays, version: 'public-list-2026-12-07' });
  const optimizer = new UniversalAgentOptimizer({ priceTable });
  return createProxyServer({ optimizer, upstreamBaseUrl, provider });
}
```

The DeepSeek and BytePlus sample rates cover request-token pricing for the implicit cache. Explicit cache storage uses a separate token-time unit and requires storage metering. DashScope image generation charges per image and requires image billing evidence. The token ledger reports upstream amounts separately in `upstreamApiCost`, table estimates in `tableApiCost`, and unpriced calls in `unavailableCostCalls`. Table pricing requires a mapped route and model plus both input and output token counts. A provider-reported amount can still be recorded when token or pricing details are unavailable. `UAO_PRICE_TABLE` can override the example's model entries with a flat per-model or per-provider price file. Use the programmatic table above for timezone, peak rates, and holiday configuration. [BytePlus cache billing](https://docs.byteplus.com/en/docs/modelark/context-cache?redirect=1), [DashScope image pricing](https://www.alibabacloud.com/help/en/model-studio/model-pricing?tool=qwen).

### 7.2 DSH bundle

```bash
uao setup --mode dsh --profile uao-test --yes
uao doctor --profile uao-test
```

### 7.3 Library (Node.js)

```bash
npm install universal-agent-optimizer   # after npm publication; until then: npm install --global .
```

```js
import { UniversalAgentOptimizer } from 'universal-agent-optimizer';
const optimizer = new UniversalAgentOptimizer();
```

## 8. What Is Not Supported

- Tool output carried inside `role: 'user'` messages is **not** compressed (only dedicated tool-result messages/blocks are).
- Multimodal inputs (images, audio, files) are **not verified**; treat them as pass-through.
- UAO is **not a gateway router**: it does no model routing, fallback, load balancing, or multi-upstream dispatch — one proxy process talks to one `--upstream`.
- Cursor may call providers from its own servers, so a `127.0.0.1` proxy can be unreachable there without a tunnel you control.
