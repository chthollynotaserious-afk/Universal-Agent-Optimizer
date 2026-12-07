import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ratesAt, observeProvider, resetProviderState, getPricingMetrics, providerPriceSpread, loadEnvPriceModels, DEFAULT_PRICE_TABLE,
  createPriceTable,
} from '../../src/core/model-prices.js';
import { resolveModelProfile } from '../../src/core/model-profile.js';
import { UniversalAgentOptimizer } from '../../src/core/optimizer.js';

const MODEL = 'deepseek/deepseek-v4.1-flash';
const noEnv = {};
const dir = mkdtempSync(join(tmpdir(), 'uao-prov-'));
let seq = 0;

// OpenRouter-style per-token USD. Wafer = cheapest node (top-level), Baidu = official-like.
const WAFER = { prompt: '0.000000051', completion: '0.000000567', input_cache_read: '0.000000018' }; // 2.83x / 11.1x
const BAIDU = { prompt: '0.00000015', completion: '0.0000006', input_cache_read: '0.000000003' }; // 50x / 4x

function withTable(json, fn) {
  const path = join(dir, `t${seq += 1}.json`);
  writeFileSync(path, JSON.stringify(json));
  const prev = process.env.UAO_PRICE_TABLE;
  process.env.UAO_PRICE_TABLE = path;
  resetProviderState();
  const restore = () => {
    if (prev === undefined) delete process.env.UAO_PRICE_TABLE; else process.env.UAO_PRICE_TABLE = prev;
    resetProviderState();
  };
  let out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(restore);
  restore();
  return out;
}
const providersTable = { [MODEL]: { pricing: WAFER, providers: { wafer: { pricing: WAFER }, baidu: { pricing: BAIDU } } } };
const silenceWarn = (fn) => {
  const orig = console.warn; const lines = [];
  console.warn = (m) => lines.push(String(m));
  try { return { value: fn(), lines }; } finally { console.warn = orig; }
};

test('same model id, two providers -> different profiles', () => withTable(providersTable, () => {
  const wafer = resolveModelProfile(MODEL, { env: noEnv, provider: 'wafer' });
  const baidu = resolveModelProfile(MODEL, { env: noEnv, provider: 'Baidu' }); // case-insensitive
  assert.equal(wafer.name, 'output-first');
  assert.equal(baidu.name, 'cache-protect');
  assert.equal(wafer.source, 'price-table:provider');
  assert.ok(Math.abs(wafer.outputRatio - 11.12) < 0.05);
  assert.ok(Math.abs(baidu.cacheDiscount - 50) < 0.01);
  // rates follow the node too
  assert.ok(Math.abs(ratesAt(MODEL, 0, undefined, 'baidu').cacheHit - 0.003) < 1e-9);
  assert.ok(Math.abs(ratesAt(MODEL, 0, undefined, 'wafer').cacheHit - 0.018) < 1e-9);
}));

test('observed upstream provider drives the NEXT classification; unknown provider falls back to the most conservative node', () => withTable(providersTable, () => {
  const { value, lines } = silenceWarn(() => {
    const first = resolveModelProfile(MODEL, { env: noEnv }); // nothing observed -> most conservative node (Baidu, 50x discount)
    observeProvider(MODEL, 'baidu');
    const second = resolveModelProfile(MODEL, { env: noEnv });
    observeProvider(MODEL, 'some-new-node'); // not in the table -> conservative node again
    const third = resolveModelProfile(MODEL, { env: noEnv });
    return [first.name, second.name, third.name];
  });
  assert.deepEqual(value, ['cache-protect', 'cache-protect', 'cache-protect']);
  assert.ok(lines.some((l) => l.includes('price spread')));
}));

test('optimizer.afterResponse reads response.provider and exposes pricing metrics', () => withTable(providersTable, async () => {
  const opt = new UniversalAgentOptimizer({});
  const ctx = { model: MODEL, conversationKey: 'c1', sessionId: 's1' };
  const { lines } = silenceWarn(() => resolveModelProfile(MODEL, { env: noEnv }));
  assert.equal(lines.length, 1);
  await opt.afterResponse(ctx, { usage: { prompt_tokens: 10, completion_tokens: 5 }, provider: 'Baidu' });
  assert.equal(resolveModelProfile(MODEL, { env: noEnv }).name, 'cache-protect');
  assert.equal(opt.getMetrics().pricing.pricingProviderSpread, 1);
  // a provider-less response (Anthropic) leaves the observation alone
  await opt.afterResponse(ctx, { usage: { prompt_tokens: 10, completion_tokens: 5 } });
  assert.equal(resolveModelProfile(MODEL, { env: noEnv }).name, 'cache-protect');
}));

test('spread > 2x warns and counts exactly once per model; <= 2x stays silent', () => withTable(providersTable, () => {
  const { lines } = silenceWarn(() => {
    for (let i = 0; i < 3; i += 1) { ratesAt(MODEL); resolveModelProfile(MODEL, { env: noEnv }); }
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /wafer, baidu/);
  assert.equal(getPricingMetrics().pricingProviderSpread, 1);
  // a known provider is not a silent pick -> no extra warning
  const quiet = silenceWarn(() => { observeProvider(MODEL, 'baidu'); ratesAt(MODEL); });
  assert.equal(quiet.lines.length, 0);

  const close = { 'acme/m': { pricing: { prompt: '0.000001', completion: '0.000002', input_cache_read: '0.0000005' }, providers: { a: { pricing: { prompt: '0.0000015', completion: '0.000003', input_cache_read: '0.0000006' } } } } };
  const path = join(dir, `t${seq += 1}.json`);
  writeFileSync(path, JSON.stringify(close));
  process.env.UAO_PRICE_TABLE = path;
  try {
    const q = silenceWarn(() => ratesAt('acme/m'));
    assert.equal(q.lines.length, 0);
    assert.ok(providerPriceSpread(loadEnvPriceModels()['acme/m']) <= 2);
  } finally { delete process.env.UAO_PRICE_TABLE; }
}));

test('array listing with repeated id + provider field builds the provider dimension; UAO_PRICE_TABLE validation + STRICT intact', () => {
  const list = { data: [
    { id: MODEL, provider: 'wafer', pricing: WAFER },
    { id: MODEL, provider: 'baidu', pricing: BAIDU },
  ] };
  withTable(list, () => {
    assert.equal(resolveModelProfile(MODEL, { env: noEnv, provider: 'baidu' }).name, 'cache-protect');
    assert.equal(resolveModelProfile(MODEL, { env: noEnv, provider: 'wafer' }).name, 'output-first');
  });
  const path = join(dir, `t${seq += 1}.json`);
  writeFileSync(path, JSON.stringify({ x: { pricing: { prompt: 'abc', completion: '1' }, providers: { p: { pricing: { prompt: '1', completion: '1' } } } } }));
  process.env.UAO_PRICE_TABLE = path;
  try { assert.throws(() => loadEnvPriceModels(), /invalid prompt/); } finally { delete process.env.UAO_PRICE_TABLE; }
  process.env.UAO_PRICE_STRICT = '1';
  try { assert.throws(() => ratesAt('nope/never-heard-of-it', 0, undefined, 'baidu'), /UAO_PRICE_STRICT/); } finally { delete process.env.UAO_PRICE_STRICT; }
});
test('unknown provider + two nodes in table -> cache-protect, never output-first (conservative fallback)', () => withTable(providersTable, () => {
  const { value } = silenceWarn(() => ({
    none: resolveModelProfile(MODEL, { env: noEnv }),
    stranger: resolveModelProfile(MODEL, { env: noEnv, provider: 'never-seen' }),
  }));
  assert.equal(value.none.name, 'cache-protect');
  assert.equal(value.stranger.name, 'cache-protect');
  assert.ok(value.none.cacheDiscount >= 50 - 0.01);
  // order in the table must not matter
  const rev = { [MODEL]: { pricing: WAFER, providers: { baidu: { pricing: BAIDU }, wafer: { pricing: WAFER } } } };
  withTable(rev, () => assert.equal(silenceWarn(() => resolveModelProfile(MODEL, { env: noEnv })).value.name, 'cache-protect'));
}));

test('adapter passes response.provider through; afterResponse observes it', () => withTable(providersTable, async () => {
  const { OpenAICompatibleAdapter } = await import('../../src/adapters/openai-compatible.js');
  const optimizer = new UniversalAgentOptimizer({});
  const adapter = new OpenAICompatibleAdapter({ optimizer, provider: 'openrouter' });
  silenceWarn(() => resolveModelProfile(MODEL, { env: noEnv }));
  await adapter.recordResponse({ conversationKey: 'k', sessionId: 's' }, { model: MODEL, provider: 'Wafer', usage: { prompt_tokens: 10, completion_tokens: 5 } });
  assert.equal(resolveModelProfile(MODEL, { env: noEnv }).name, 'output-first');
}));

test('each response uses its own provider, with unassigned routes excluded from monetary subtotals', () => withTable(providersTable, async () => {
  const opt = new UniversalAgentOptimizer();
  const ctx = { model: MODEL, provider: 'wafer', conversationKey: 'priced' };
  const usage = { prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 1_000_000, completion_tokens: 0 };
  const baselineUsage = { prompt_tokens: 1_000_000, completion_tokens: 0 };
  // Prior response/provider observations cannot replace the current identity.
  observeProvider(MODEL, 'wafer');
  const exact = await opt.afterResponse(ctx, { usage, baselineUsage, upstreamProvider: 'Baidu' });
  assert.equal(exact.provider, 'wafer');
  assert.equal(exact.upstreamProvider, 'Baidu');
  assert.equal(exact.estimatedPrice, false);
  assert.ok(Math.abs(exact.cost.total - 0.003) < 1e-9);
  assert.equal(opt.costTracker.records[0].optimizedApiCost, exact.cost.total);
  assert.ok(Math.abs(opt.costTracker.records[0].baselineCost - 0.15) < 1e-9);
  const configured = await opt.afterResponse(ctx, { usage });
  assert.ok(Math.abs(configured.cost.total - 0.018) < 1e-9);
  const unknown = await opt.afterResponse({ ...ctx, provider: 'unknown-node' }, { usage, baselineUsage });
  assert.equal(unknown.estimatedPrice, null);
  assert.equal(unknown.cost.total, null);
  assert.equal(unknown.unmatchedProvider, true);
  assert.equal(opt.costTracker.records.at(-1).netSavings, null);
  assert.equal(opt.costTracker.report().unavailableSavingsSteps, 1);
  const absent = await opt.afterResponse({ ...ctx, provider: undefined }, { usage });
  assert.equal(absent.provider, null);
  assert.equal(absent.cost.total, null);
  const free = await opt.afterResponse(ctx, { usage: { ...usage, total_cost: 0 }, baselineUsage });
  assert.equal(free.cost.costSource, 'upstream');
  assert.equal(free.cost.total, 0);
  assert.equal(opt.costTracker.records.at(-1).optimizedApiCost, 0);
  const summary = opt.ledger.summary();
  assert.equal(summary.unavailableCostCalls, 2);
  assert.equal(summary.upstreamApiCost, 0);
  assert.equal(summary.upstreamCostCalls, 1);
  assert.ok(Math.abs(summary.tableApiCost - 0.021) < 1e-9);
}));

test('billing identity for a direct provider is chosen by the configured route even when upstream reports a vendor', () => withTable({
  [MODEL]: { providers: { byteplus: { pricing: WAFER }, deepseek: { pricing: BAIDU } } },
}, async () => {
  const opt = new UniversalAgentOptimizer();
  const ctx = { model: MODEL, provider: 'byteplus', conversationKey: 'direct' };
  const usage = { prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 1_000_000, completion_tokens: 0 };
  const entry = await opt.afterResponse(ctx, { usage, upstreamProvider: 'deepseek' });
  assert.equal(entry.upstreamProvider, 'deepseek');
  assert.ok(Math.abs(entry.cost.total - 0.018) < 1e-9);
  const alias = await opt.afterResponse({ ...ctx, provider: 'deepseek-official' }, { usage, upstreamProvider: 'byteplus' });
  assert.ok(Math.abs(alias.cost.total - 0.003) < 1e-9);
}));

test('an explicitly estimated provider rate remains estimated and missing model metadata cannot borrow a default', async () => {
  const node = { ...DEFAULT_PRICE_TABLE.models['deepseek-chat'], estimated: true };
  const priceTable = createPriceTable({
    models: { fixture: { ...node, estimated: false, providers: { deepseek: node } } },
  });
  const opt = new UniversalAgentOptimizer({ priceTable });
  const ctx = { provider: 'deepseek', conversationKey: 'estimated' };
  const usage = { prompt_tokens: 100, completion_tokens: 1 };
  const estimate = await opt.afterResponse({ ...ctx, model: 'fixture' }, { usage });
  assert.equal(estimate.estimatedPrice, true);
  assert.equal(estimate.cost.costSource, 'table');
  const unknown = await opt.afterResponse(ctx, { usage });
  assert.equal(unknown.model, null);
  assert.equal(unknown.cost.total, null);
});
// ---- streaming provider passthrough ----
const sseChunks = (provider) => [
  `data: ${JSON.stringify({ id: '1', model: MODEL, choices: [{ delta: { content: 'Hi' } }] })}\n\n`,
  `data: ${JSON.stringify({ id: '1', model: MODEL, ...(provider ? { provider } : {}), choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\n`,
  'data: [DONE]\n\n',
].join('');

test('streaming: extractUsageFromSseBuffer returns provider only when present', async () => {
  const { extractUsageFromSseBuffer } = await import('../../src/proxy/server.js');
  assert.equal(extractUsageFromSseBuffer(sseChunks('Wafer')).provider, 'Wafer');
  assert.equal(extractUsageFromSseBuffer(sseChunks(null)).provider, null);
});

test('streaming: provider on the usage chunk is observed by afterResponse; absent provider does not overwrite', () => withTable(providersTable, async () => {
  const http = await import('node:http');
  const { createProxyServer } = await import('../../src/proxy/server.js');
  let next = 'Wafer';
  const up = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sseChunks(next)); });
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const optimizer = new UniversalAgentOptimizer({});
  const proxy = createProxyServer({ optimizer, upstreamBaseUrl: `http://127.0.0.1:${up.address().port}`, provider: 'openai' });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const call = () => fetch(`http://127.0.0.1:${proxy.address().port}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 's-stream' },
    body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  }).then((r) => r.text());
  try {
    silenceWarn(() => resolveModelProfile(MODEL, { env: noEnv }));
    assert.equal(resolveModelProfile(MODEL, { env: noEnv }).name, 'cache-protect'); // unknown -> conservative
    await call();
    assert.equal(resolveModelProfile(MODEL, { env: noEnv }).name, 'output-first');   // observed Wafer via stream
    next = null;
    await call();                                                                    // no provider field
    assert.equal(resolveModelProfile(MODEL, { env: noEnv }).name, 'output-first');   // not overwritten
  } finally { proxy.close(); up.close(); }
}));

test('billing == judging node: unknown provider bills the mostConservativeNode prices, never the wildcard sheet', () => withTable(providersTable, () => {
  const { value } = silenceWarn(() => ({
    rates: ratesAt(MODEL, 0, undefined, null), // provider unknown and nothing observed yet
    profile: resolveModelProfile(MODEL, { env: noEnv }),
  }));
  // most conservative node = BAIDU (50x discount): miss 0.15 / hit 0.003 / output 0.6, USD per 1M
  assert.ok(Math.abs(value.rates.cacheMiss - 0.15) < 1e-9);
  assert.ok(Math.abs(value.rates.cacheHit - 0.003) < 1e-9);
  assert.ok(Math.abs(value.rates.output - 0.6) < 1e-9);
  // the top-level wildcard (WAFER: hit 0.018) must NOT be what gets billed (that was the 94ac343 bug)
  assert.ok(Math.abs(value.rates.cacheHit - 0.018) > 1e-3, 'billing fell back to the wildcard sheet: regression');
  // same node, same numbers on the judging side
  assert.equal(value.profile.name, 'cache-protect');
  assert.ok(Math.abs(value.profile.cacheDiscount - value.rates.cacheMiss / value.rates.cacheHit) < 1e-9);
}));

test('unknown model absent from BOTH the env price table and the built-in table -> cache-protect fail-safe, rewriteHistory false', () => {
  const envOnly = { 'some-other-model': { pricing: { prompt: '0.000001', completion: '0.000002', input_cache_read: '0.0000004' } } };
  withTable(envOnly, () => {
    assert.equal(DEFAULT_PRICE_TABLE.models['totally-unknown-model'], undefined); // not in the built-in sheet either
    const p = resolveModelProfile('totally-unknown-model', { env: noEnv });
    assert.equal(p.name, 'cache-protect');
    assert.equal(p.source, 'default');
    assert.equal(p.rewriteHistory, false);
    assert.equal(p.toolOutput, 'freeze');
    // and the same via an injected custom table that also lacks it (both table dimensions miss together)
    const custom = { version: 't', currency: 'USD', unit: 'per_1m_tokens', models: { 'other-known': DEFAULT_PRICE_TABLE.models['gpt-4o'] } };
    const q = resolveModelProfile('totally-unknown-model', { table: custom, env: noEnv });
    assert.equal(q.name, 'cache-protect');
    assert.equal(q.rewriteHistory, false);
  });
});
