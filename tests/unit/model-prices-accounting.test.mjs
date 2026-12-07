import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPriceTable, isPeakAt, priceUsage, ratesAt } from '../../src/core/model-prices.js';
import { UniversalAgentOptimizer } from '../../src/core/optimizer.js';
import { createProxyServer } from '../../src/proxy/server.js';

function tmpJson(name, data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-price-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
}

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

test('ratesAt flags unknown models but not known / fuzzy-matched ones', () => {
  const unknown = ratesAt('totally-new-model-x');
  assert.equal(unknown.unknownModel, true);
  assert.equal(unknown.estimated, true);
  assert.equal(ratesAt('deepseek-chat').unknownModel, false);
  assert.equal(ratesAt('deepseek-flash', undefined, undefined, 'deepseek').estimated, true);
  assert.equal(ratesAt('deepseek-chat', undefined, undefined, 'byteplus').estimated, true);
  assert.equal(ratesAt('openai/gpt-4o-mini').unknownModel, false);
});

test('UAO_PRICE_TABLE accepts per-1M and OpenRouter-native pricing', () => {
  const file = tmpJson('t.json', {
    'acme/flat-1': { cacheMiss: 1, cacheHit: 0.1, cacheWrite: 1.5, output: 4 },
    'acme/or-1': { pricing: { prompt: '0.000002', completion: '0.000008', input_cache_read: '0.0000005', input_cache_write: '0.0000025' } },
  });
  withEnv({ UAO_PRICE_TABLE: file }, () => {
    const flat = ratesAt('acme/flat-1');
    assert.equal(flat.unknownModel, false);
    assert.deepEqual([flat.cacheMiss, flat.cacheHit, flat.cacheWrite, flat.output], [1, 0.1, 1.5, 4]);
    const or = ratesAt('acme/or-1');
    assert.ok(Math.abs(or.cacheMiss - 2) < 1e-9);
    assert.ok(Math.abs(or.output - 8) < 1e-9);
    assert.ok(Math.abs(or.cacheHit - 0.5) < 1e-9);
    assert.ok(Math.abs(or.cacheWrite - 2.5) < 1e-9);
  });
});

test('UAO_PRICE_TABLE load failures throw instead of failing silently', () => {
  withEnv({ UAO_PRICE_TABLE: path.join(os.tmpdir(), 'uao-does-not-exist.json') }, () => {
    assert.throws(() => ratesAt('deepseek-chat'), /UAO_PRICE_TABLE/);
  });
  withEnv({ UAO_PRICE_TABLE: tmpJson('bad.json', '{not json') }, () => {
    assert.throws(() => ratesAt('deepseek-chat'), /UAO_PRICE_TABLE/);
  });
  withEnv({ UAO_PRICE_TABLE: tmpJson('neg.json', { m: { cacheMiss: -1, output: 1 } }) }, () => {
    assert.throws(() => ratesAt('m'), /invalid cacheMiss/);
  });
});

test('UAO_PRICE_STRICT=1 throws on unmatched models only', () => {
  withEnv({ UAO_PRICE_STRICT: '1' }, () => {
    assert.throws(() => ratesAt('totally-new-model-x'), /UAO_PRICE_STRICT/);
    assert.equal(ratesAt('deepseek-chat').unknownModel, false);
  });
});

test('price windows use the configured timezone, weekday and local holiday', () => {
  const table = createPriceTable({
    timeZone: 'Asia/Kuala_Lumpur',
    peakWindows: ['09:00-12:00', '14:00-18:00'],
    peakWeekdays: [1, 2, 3, 4, 5],
    holidays: ['2026-12-08'],
  });
  const peak = (value) => isPeakAt(Date.parse(value), table);
  assert.equal(peak('2026-12-07T00:59:59Z'), false);
  assert.equal(peak('2026-12-07T01:00:00Z'), true);
  assert.equal(peak('2026-12-07T04:00:00Z'), false);
  assert.equal(peak('2026-12-07T06:00:00Z'), true);
  assert.equal(peak('2026-12-07T10:00:00Z'), false);
  assert.equal(peak('2026-12-08T01:00:00Z'), false);
  assert.equal(peak('2026-12-12T01:00:00Z'), false);
});

test('aggregate-only or partial token usage cannot be priced as zero on a known route', () => {
  const opts = { model: 'gpt-4o-mini', provider: 'openai', accounting: true };
  for (const usage of [{ total_tokens: 123 }, { unrecognized: 1 }, {}, { prompt_tokens: 123 }]) {
    const { cost } = priceUsage(usage, opts);
    assert.equal(cost.costSource, 'unavailable');
    assert.equal(cost.total, null);
  }
  assert.equal(priceUsage({ prompt_tokens: 0, completion_tokens: 0 }, opts).cost.total, 0);
  const reported = priceUsage({ total_tokens: 123, total_cost: 0 }, opts).cost;
  assert.equal(reported.costSource, 'upstream');
  assert.equal(reported.total, 0);
  assert.equal(reported.cacheMiss, null);
});

test('proxy /metrics uses the injected price table and warns once per unknown model', async () => {
  const knownModel = 'fixture/qwen';
  const unknownModel = 'mystery/model-z';
  const fetchImpl = async (_url, { body }) => new Response(JSON.stringify({
    model: JSON.parse(body).model,
    usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 }, cost: 0.002 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const optimizer = new UniversalAgentOptimizer({
    priceTable: createPriceTable({
      models: { [knownModel]: { label: 'Fixture', provider: 'dashscope', off: { cacheMiss: 1, cacheHit: 0.2, output: 2 } } },
    }),
  });
  const proxy = createProxyServer({
    optimizer, upstreamBaseUrl: 'http://upstream.invalid', provider: 'dashscope', fetchImpl, passthrough: true,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${proxy.address().port}`;

  const warnings = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    if (String(chunk).includes('[uao] WARNING')) { warnings.push(String(chunk)); return true; }
    return origWrite.call(process.stderr, chunk, ...rest);
  };
  try {
    for (const model of [knownModel, unknownModel, unknownModel]) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200);
      await res.text();
    }
    const { billing } = await (await fetch(`${base}/metrics`)).json();
    assert.deepEqual(billing, {
      requests: 3, successfulResponses: 3, usageMissingResponses: 0, upstreamAttempts: 3, upstreamRetries: 0,
      promptTokens: 300, completionTokens: 30, cachedTokens: 120, cacheWriteTokens: 0, cacheReadReports: 3,
      cost: 0.006, costReports: 3,
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /mystery\/model-z/);
  } finally {
    process.stderr.write = origWrite;
    await new Promise((r) => proxy.close(r));
  }
});
