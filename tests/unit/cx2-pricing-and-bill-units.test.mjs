import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BILL_UNITS,
  CN_PUBLIC_HOLIDAYS_2026,
  CNY_DEEPSEEK_PRICE_TABLE,
  DEFAULT_PRICE_TABLE,
  createPriceTable,
  isPeakAt,
  priceBillItem,
  priceUsage,
  ratesAt,
} from '../../src/core/model-prices.js';
import {
  computeCacheRatios,
  evaluateOptimizationEconomics,
  getCacheProfile,
  shouldRewritePrefix,
} from '../../src/core/cache-economics.js';
import { UniversalTokenLedger } from '../../src/observability/token-ledger.js';
import { CostTracker } from '../../src/observability/cost-tracker.js';

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  Object.assign(process.env, vars);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

test('isPeakAt enforces Asia/Shanghai workday peak windows, Saturday off-peak, and CN public holidays', () => {
  // 2026-11-25 is Wednesday (weekday, not holiday)
  const cases = [
    ['2026-11-25T00:59:00Z', false], // 08:59 CST
    ['2026-11-25T01:00:00Z', true],  // 09:00 CST
    ['2026-11-25T03:59:00Z', true],  // 11:59 CST
    ['2026-11-25T04:00:00Z', false], // 12:00 CST
    ['2026-11-25T05:59:00Z', false], // 13:59 CST
    ['2026-11-25T06:00:00Z', true],  // 14:00 CST
    ['2026-11-25T09:59:00Z', true],  // 17:59 CST
    ['2026-11-25T10:00:00Z', false], // 18:00 CST
    ['2026-11-28T02:00:00Z', false], // Saturday 10:00 CST
    ['2026-10-01T02:00:00Z', false], // National Day holiday 10:00 CST
  ];
  for (const [iso, expected] of cases) {
    assert.equal(isPeakAt(Date.parse(iso), CNY_DEEPSEEK_PRICE_TABLE), expected, `Failed for ${iso}`);
  }
  assert.ok(CN_PUBLIC_HOLIDAYS_2026.includes('2026-10-01'));
});

test('isPeakAt supports per-table and per-model IANA timezones and asymmetric peak rates', () => {
  const custom = createPriceTable({
    version: '2026-12-02-ny',
    currency: 'USD',
    timezone: 'America/New_York', // 2026-11-25 is EST (UTC-5)
    peakMultiplier: 1.5,
    peakWindows: ['09:00-17:00'],
    peakWeekdays: [1, 2, 3, 4, 5],
    models: {
      'asym-model': {
        label: 'Asymmetric Model',
        provider: 'custom',
        effective_from: '2026-12-01',
        source: 'official_page',
        currency: 'USD',
        off: { cacheMiss: 1.0, cacheHit: 0.1, cacheWrite: 1.0, output: 4.0, reasoning: 4.0 },
        peak: { cacheMiss: 1.5, cacheHit: 0.25 }, // asymmetric hit (2.5x instead of 1.5x)
      },
    },
  });

  // 14:00Z = 09:00 EST (peak); 13:59Z = 08:59 EST (off)
  const peakRates = ratesAt('asym-model', Date.parse('2026-11-25T14:00:00Z'), custom);
  const offRates = ratesAt('asym-model', Date.parse('2026-11-25T13:59:00Z'), custom);
  assert.equal(peakRates.tier, 'peak');
  assert.equal(peakRates.timezone, 'America/New_York');
  assert.equal(peakRates.cacheHit, 0.25);
  assert.equal(peakRates.output, 6.0);
  assert.equal(offRates.tier, 'off');
  assert.equal(offRates.cacheHit, 0.1);
});

test('unknown models default to UNKNOWN without silent fallback, while UAO_PRICE_FALLBACK opts in explicitly', () => {
  const unknownRates = ratesAt('nonexistent-model-xyz');
  assert.equal(unknownRates.unknownModel, true);
  assert.equal(unknownRates.priceStatus, 'UNKNOWN');
  assert.equal(unknownRates.cacheMiss, null);

  const unknownUsage = priceUsage({ cacheMiss: 1000, output: 200 }, { model: 'nonexistent-model-xyz' });
  assert.equal(unknownUsage.cost.total, 'UNKNOWN');
  assert.equal(unknownUsage.cost.costSource, 'UNKNOWN');

  withEnv({ UAO_PRICE_FALLBACK: 'deepseek-chat' }, () => {
    const fbRates = ratesAt('nonexistent-model-xyz');
    assert.equal(fbRates.unknownModel, true);
    assert.equal(fbRates.estimated, true);
    assert.equal(fbRates.priceStatus, 'estimated');
    assert.equal(fbRates.fallbackModel, 'deepseek-chat');
    assert.equal(fbRates.cacheMiss, DEFAULT_PRICE_TABLE.models['deepseek-chat'].off.cacheMiss);
  });

  const ledger = new UniversalTokenLedger();
  const entry = ledger.record({ model: 'nonexistent-model-xyz', usage: { cacheMiss: 500, output: 100 } });
  assert.equal(entry.totalCost, 'UNKNOWN');
  assert.equal(ledger.summary().unknownCostCalls, 1);

  const tracker = new CostTracker();
  tracker.trackStep({
    sessionId: 's-unk',
    model: 'nonexistent-model-xyz',
    provider: 'custom',
    baselineUsage: { cacheMiss: 1000, output: 100 },
    optimizedUsage: { cacheMiss: 500, output: 100 },
  });
  assert.equal(tracker.report().unknownCount, 1);
  assert.equal(tracker.report().costCompleteness, 'unknown');
  assert.equal(tracker.report().savingsPct, 'UNKNOWN');
  assert.equal(Number.isNaN(tracker.report().netSavings), false);
});

test('missing usage, fuzzy matches, partial completeness, and currency isolation behave safely', () => {
  const missingUsage = priceUsage({}, { model: 'deepseek-chat' });
  assert.equal(missingUsage.usageMissing, true);
  assert.equal(missingUsage.cost.total, 'UNKNOWN');
  assert.equal(missingUsage.cost.costSource, 'UNKNOWN');

  const nullUsage = priceUsage(null, { model: 'deepseek-chat' });
  assert.equal(nullUsage.usageMissing, true);
  assert.equal(nullUsage.cost.total, 'UNKNOWN');

  const fuzzy = priceUsage({ cacheMiss: 1_000_000, output: 0 }, { model: 'openai/gpt-4o-mini-2024-07-18' });
  assert.equal(fuzzy.cost.estimated, true);
  assert.equal(fuzzy.cost.costSource, 'estimated');
  assert.equal(fuzzy.cost.matchType, 'fuzzy');

  // Partial completeness in UniversalTokenLedger & CostTracker must not emit a definite total or savingsPct
  const ledger = new UniversalTokenLedger();
  ledger.record({ model: 'gpt-4o-mini', usage: { prompt_tokens: 1000, completion_tokens: 100 } });
  ledger.record({ model: 'nonexistent-model-xyz', usage: { prompt_tokens: 1000, completion_tokens: 100 } });
  const partialSum = ledger.summary();
  assert.equal(partialSum.costCompleteness, 'partial');
  assert.equal(partialSum.totalCost, 'UNKNOWN');
  assert.ok(partialSum.knownTotalCost > 0);
  assert.equal(partialSum.unknownCostCalls, 1);

  // Mixed currency isolation (USD + CNY)
  ledger.record({ model: 'deepseek-flash', usage: { cacheMiss: 1000, output: 100 }, priceTable: CNY_DEEPSEEK_PRICE_TABLE });
  const mixedSum = ledger.summary();
  assert.equal(mixedSum.currency, 'MIXED');
  assert.equal(mixedSum.currencyMixed, true);
  assert.equal(mixedSum.costCompleteness, 'mixed_currency');
  assert.equal(mixedSum.totalCost, 'UNKNOWN');
  assert.ok(mixedSum.byCurrency.USD && mixedSum.byCurrency.CNY);

  const tracker = new CostTracker();
  tracker.trackStep({
    sessionId: 's1', model: 'gpt-4o-mini', provider: 'openai',
    baselineUsage: { prompt_tokens: 10000, completion_tokens: 100 },
    optimizedUsage: { prompt_tokens: 2000, completion_tokens: 100 },
  });
  tracker.trackStep({
    sessionId: 's2', model: 'nonexistent-model-xyz', provider: 'custom',
    baselineUsage: { prompt_tokens: 10000, completion_tokens: 100 },
    optimizedUsage: { prompt_tokens: 2000, completion_tokens: 100 },
  });
  const rep = tracker.report();
  assert.equal(rep.costCompleteness, 'partial');
  assert.equal(rep.savingsPct, 'UNKNOWN');
  assert.equal(rep.netSavings, 'UNKNOWN');
  assert.ok(rep.knownNetSavings > 0);
});

test('cache-economics derives readMultiplier from real price table and rejects r=0.02, T=12, S/I=0.5 rewrite', () => {
  const ratios = computeCacheRatios({
    model: 'deepseek-flash',
    at: Date.parse('2026-11-25T18:00:00Z'), // off-peak CST
    table: CNY_DEEPSEEK_PRICE_TABLE,
  });
  assert.ok(Math.abs(ratios.readMultiplier - 0.02) < 1e-9);
  assert.equal(getCacheProfile('deepseek').readMultiplier, 0.02);

  // S/I = 50_000 / 100_000 = 0.5, r = 0.02, T = 12 -> must be rejected
  const gate = shouldRewritePrefix({
    tokensSaved: 50_000,
    invalidatedPrefixTokens: 100_000,
    expectedRemainingTurns: 12,
    model: 'deepseek-flash',
    at: Date.parse('2026-11-25T18:00:00Z'),
    table: CNY_DEEPSEEK_PRICE_TABLE,
  });
  assert.equal(gate.worthwhile, false);
  assert.ok(gate.netExpectedSavings < 0);

  // Unknown price is fail-safe
  const unkGate = shouldRewritePrefix({ tokensSaved: 1000, invalidatedPrefixTokens: 0, model: 'unknown-x' });
  assert.equal(unkGate.worthwhile, false);
  assert.equal(unkGate.netExpectedSavings, 'UNKNOWN');
  const unkEcon = evaluateOptimizationEconomics({
    baselineUsage: { cacheMiss: 1000, output: 100 },
    optimizedUsage: { cacheMiss: 500, output: 100 },
    model: 'unknown-x',
  });
  assert.equal(unkEcon.dataSource, 'UNKNOWN');
  assert.equal(unkEcon.netSavings, 'UNKNOWN');
});

test('priceBillItem preserves UNKNOWN for malformed non-token billing values', () => {
  for (const value of [false, true, '   ', [], [2]]) {
    assert.equal(priceBillItem({bill_unit:'search_call', unitPrice:value, quantity:1}).cost, 'UNKNOWN');
    assert.equal(priceBillItem({bill_unit:'image', unitPrice:1, quantity:value}).cost, 'UNKNOWN');
    assert.equal(priceBillItem({bill_unit:'discount', amount:value}).cost, 'UNKNOWN');
  }
  for (const [tokens, hours] of [[null, 2], [1000, ' '], [false, 2], [1000, [2]]]) {
    assert.equal(priceBillItem({bill_unit:'cache_storage', unitPrice:1, tokens, hours}).cost, 'UNKNOWN');
  }
  assert.equal(priceBillItem({bill_unit:'image', unitPrice:Number.MAX_VALUE, quantity:2}).cost, 'UNKNOWN');
  assert.equal(priceBillItem({bill_unit:'image', unitPrice:'2.5', quantity:' 2 '}).cost, 5);
  assert.equal(priceBillItem({bill_unit:'image', unitPrice:0, quantity:2}).cost, 0);
  assert.equal(priceBillItem({bill_unit:'image', unitPrice:2, quantity:'0'}).cost, 0);
  assert.equal(priceBillItem({bill_unit:'discount', amount:'-2.5'}).cost, -2.5);
});

test('priceBillItem supports token, search_call, image, cache_storage, discount and returns UNKNOWN on missing price', () => {
  assert.deepEqual([...BILL_UNITS], ['token', 'search_call', 'image', 'cache_storage', 'discount']);

  const custom = createPriceTable({
    version: '2026-12-02-units',
    currency: 'USD',
    unitPrices: {
      search_call: { 'web-search-std': { unitPrice: 0.001 } },
      image: { 'img-std': { unitPrice: 0.04 } },
      cache_storage: { 'ctx-cache': { unitPrice: 0.008 } },
    },
  });

  const searchRes = priceBillItem({ bill_unit: 'search_call', sku: 'web-search-std', quantity: 5 }, { table: custom });
  assert.ok(Math.abs(searchRes.cost - 0.005) < 1e-9);

  const imgRes = priceBillItem({ bill_unit: 'image', sku: 'img-std', quantity: 3 }, { table: custom });
  assert.ok(Math.abs(imgRes.cost - 0.12) < 1e-9);

  const storageRes = priceBillItem({ bill_unit: 'cache_storage', sku: 'ctx-cache', tokens: 500_000, hours: 2 }, { table: custom });
  assert.ok(Math.abs(storageRes.cost - 0.008) < 1e-9);

  const discRes = priceBillItem({ bill_unit: 'discount', amount: 0.25 }, { table: custom });
  assert.equal(discRes.cost, -0.25);

  const missingRes = priceBillItem({ bill_unit: 'search_call', sku: 'unpriced-search', quantity: 2 }, { table: custom });
  assert.equal(missingRes.cost, 'UNKNOWN');
  assert.equal(missingRes.unknownPrice, true);
});
test('partial usage and absent applicable rates stay UNKNOWN even for a known model', () => {
  const sample = { cacheMiss: 1_000, output: 0 };
  const table = createPriceTable({
    currency: 'USD',
    models: { 'fixture-price': { off: { cacheMiss: 2, cacheHit: null, output: 1 } } },
  });
  for (const usage of [{ cacheMiss: 1_000 }, { output: 4 }, { cacheMiss: 1_000, output: null }]) {
    const priced = priceUsage(usage, { model: 'fixture-price', table });
    assert.equal(priced.usageMissing, true);
    assert.equal(priced.cost.total, 'UNKNOWN');
  }
  assert.equal(priceUsage({ ...sample, cacheHit: 30 }, { model: 'fixture-price', table }).cost.total, 'UNKNOWN');
  assert.equal(priceUsage(sample, { model: 'fixture-price', table }).cost.total, 0.002);
  assert.equal(priceUsage({ ...sample, cost: 1 }, { model: 'missing-model', table }).cost.total, 'UNKNOWN');
  const priced = priceUsage({ ...sample, cost: 1, currency: 'CNY' }, { model: 'fixture-price', table });
  assert.equal(priced.cost.total, 1);
  assert.equal(priced.currency, 'CNY');
  assert.equal(priced.cost.cacheMiss, 'UNKNOWN');
});

test('same-model and account-wide monetary totals retain their currency units', () => {
  const usage = { cacheMiss: 1_000_000, output: 0 };
  const table = (currency) => createPriceTable({
    currency, models: { 'fixture-currency': { currency, off: { cacheMiss: 2, cacheHit: 1, output: 1 } } },
  });
  const ledger = new UniversalTokenLedger();
  const tracker = new CostTracker();
  for (const currency of ['USD', 'CNY']) {
    const priceTable = table(currency);
    ledger.record({ model: 'fixture-currency', usage, overheadCost: 1, priceTable });
    tracker.trackStep({ model: 'fixture-currency', baselineUsage: usage, optimizedUsage: usage, overheadCost: 1, priceTable });
  }
  const summary = ledger.summary();
  assert.equal(summary.knownApiCost, 'UNKNOWN');
  assert.equal(summary.knownTotalCost, 'UNKNOWN');
  assert.equal(summary.overheadCost, 'UNKNOWN');
  assert.equal(summary.byModel[0].knownCost, 'UNKNOWN');
  assert.deepEqual(summary.byModel[0].byCurrency, { USD: 3, CNY: 3 });
  assert.equal(summary.byCurrency.USD.overheadCost, 1);
  const report = tracker.report();
  assert.equal(report.knownBaselineCost, 'UNKNOWN');
  assert.equal(report.knownOptimizedTotalCost, 'UNKNOWN');
  assert.equal(report.knownNetSavings, 'UNKNOWN');
  assert.equal(report.byCurrency.CNY.knownOptimizedTotalCost, 3);
});
