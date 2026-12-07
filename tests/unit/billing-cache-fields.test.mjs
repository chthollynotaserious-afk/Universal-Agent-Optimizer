import test from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer, extractUsageFromSseBuffer } from '../../src/proxy/server.js';
import { UniversalAgentOptimizer } from '../../src/core/optimizer.js';
import { inputTokensOf, normalizeUsage } from '../../src/core/model-prices.js';

const CASES = [
  { name: 'deepseek', usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 }, prompt: 1000, cached: 900 },
  { name: 'deepseek (no prompt_tokens)', usage: { completion_tokens: 10, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 300 }, prompt: 1000, cached: 700 },
  { name: 'openai', usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 400 } }, prompt: 1000, cached: 400 },
  { name: 'anthropic', usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } }, prompt: 1000, cached: 800, written: 100 },
  { name: 'responses', usage: { input_tokens: 1000, output_tokens: 10, input_tokens_details: { cached_tokens: 250 } }, prompt: 1000, cached: 250 },
  { name: 'responses fields outrank chat aliases', usage: { input_tokens: 1000, output_tokens: 10, input_tokens_details: { cached_tokens: 250 }, prompt_tokens_details: { cached_tokens: 999 } }, prompt: 1000, cached: 250 },
  { name: 'gemini', usage: { promptTokenCount: 1000, candidatesTokenCount: 10, cachedContentTokenCount: 300 }, prompt: 1000, cached: 300 },
  { name: 'legacy alias', usage: { inputTokens: 1000, outputTokens: 10, cachedTokens: 200 }, prompt: 1000, cached: 200 },
  { name: 'authoritative totals', usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 700, completion_tokens_details: { reasoning_tokens: 15 } }, prompt: 1000, cached: 700 },
  { name: 'dashscope explicit cache', usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 700, cache_creation_input_tokens: 700 } }, prompt: 1000, cached: 0, written: 700 },
  { name: 'dashscope native', usage: { input_tokens: 1000, output_tokens: 10, cached_tokens: 400 }, prompt: 1000, cached: 400 },
  { name: 'no cache field', usage: { prompt_tokens: 1000, completion_tokens: 10 }, prompt: 1000, cached: 0 },
];

test('proxy and optimizer keep the same cache buckets and distinguish a missing read field from zero', async () => {
  for (const c of CASES) {
    const cost = c.name === 'no cache field' ? {} : { total_cost: 0 };
    const fetchImpl = async () => new Response(JSON.stringify({ model: 'deepseek-chat', usage: { ...c.usage, ...cost } }), { status: 200, headers: { 'content-type': 'application/json' } });
    const optimizer = new UniversalAgentOptimizer();
    const proxy = createProxyServer({ optimizer, upstreamBaseUrl: 'http://upstream.invalid', fetchImpl });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${proxy.address().port}`;
    try {
      const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }) });
      await res.text();
      const { billing } = await (await fetch(`${base}/metrics`)).json();
      assert.equal(billing.promptTokens, c.prompt, `${c.name} promptTokens`);
      assert.equal(billing.cachedTokens, c.cached, `${c.name} cachedTokens`);
      assert.equal(billing.cacheWriteTokens, c.written ?? 0, `${c.name} cacheWriteTokens`);
      assert.equal(billing.completionTokens, 10, `${c.name} completionTokens`);
      assert.equal(billing.cost, 0);
      const missing = c.name === 'no cache field';
      assert.equal(billing.cacheReadReports, missing ? 0 : 1, c.name);
      assert.equal(billing.costReports, missing ? 0 : 1, c.name);
      const [entry] = optimizer.ledger.entries;
      assert.equal(entry.buckets.cacheHit, c.cached, c.name);
      assert.equal(entry.buckets.cacheWrite, c.written ?? 0, c.name);
      assert.equal(inputTokensOf(entry.buckets), c.prompt, c.name);
      assert.equal(entry.reportedCacheHitTokens, missing ? null : c.cached, c.name);
    } finally {
      await new Promise((r) => proxy.close(r));
    }
  }
});

test('proxy forwards each Chat Completions SDK base without duplicating or replacing the upstream version', async () => {
  const routes = [
    { provider: 'deepseek', base: 'https://api.deepseek.com', path: '/v1/chat/completions' },
    { provider: 'byteplus', base: 'https://ark.ap-southeast.bytepluses.com/api/v3/', path: '/api/v3/chat/completions' },
    { provider: 'dashscope', base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', path: '/compatible-mode/v1/chat/completions' },
  ];
  for (const route of routes) {
    const attempts = [];
    const fetchImpl = async (url) => {
      attempts.push(new URL(url).pathname);
      return Response.json({ usage: { prompt_tokens: 5, completion_tokens: 1 } });
    };
    const optimizer = new UniversalAgentOptimizer();
    const proxy = createProxyServer({ optimizer, upstreamBaseUrl: route.base, provider: route.provider, fetchImpl });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: 'unknown/model-from-request', messages: [] }),
      });
      assert.equal(res.status, 200);
      await res.text();
      assert.deepEqual(attempts, [route.path]);
      const [entry] = optimizer.ledger.entries;
      assert.equal(entry.provider, route.provider);
      assert.equal(entry.model, 'unknown/model-from-request');
      assert.equal(entry.unknownModel, true);
      assert.equal(entry.estimatedPrice, null);
      assert.equal(entry.cost.costSource, 'unavailable');
      assert.equal(entry.cost.total, null);
      const summary = optimizer.ledger.summary();
      assert.equal(summary.unknownModelCalls, 1);
      assert.equal(summary.unavailableCostCalls, 1);
      assert.equal(summary.upstreamCostCalls, 0);
      assert.equal(summary.tableApiCost, 0);
    } finally {
      await new Promise((r) => proxy.close(r));
    }
  }
});

test('vanilla SSE 200 without usage is counted as missing without changing the client request or bytes', async () => {
  const stream = 'data: {"choices":[{"delta":{"content":"ok"}}],"usage":null}\n\ndata: [DONE]\n\n';
  const sent = [];
  const fetchImpl = async (_url, { body }) => {
    sent.push(JSON.parse(body));
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  };
  const optimizer = new UniversalAgentOptimizer();
  const proxy = createProxyServer({ optimizer, upstreamBaseUrl: 'https://upstream.invalid', fetchImpl, provider: 'dashscope' });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${proxy.address().port}`;
  try {
    const request = { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hello' }] };
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: JSON.stringify(request) });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), stream);
    assert.equal(Object.hasOwn(sent[0], 'stream_options'), false);
    const { billing } = await (await fetch(`${base}/metrics`)).json();
    assert.equal(billing.successfulResponses, 1);
    assert.equal(billing.usageMissingResponses, 1);
    assert.equal(billing.requests, 0);
    assert.equal(billing.costReports, 0);
    assert.equal(optimizer.ledger.summary().calls, 0);
  } finally {
    await new Promise((r) => proxy.close(r));
  }
});

test('proxy counts a rejected reasoning request and its retry once each, with one usage report', async () => {
  const optimizer = new UniversalAgentOptimizer({ modelProfile: 'deepseek-chat=output-first' });
  const requests = [];
  const fetchImpl = async (_url, { body }) => {
    const payload = JSON.parse(body);
    requests.push(payload.reasoning);
    if (payload.reasoning.max_tokens !== undefined) {
      return new Response('reasoning.max_tokens unsupported', { status: 400 });
    }
    return Response.json({ model: 'deepseek-chat', usage: { prompt_tokens: 5, completion_tokens: 1 } });
  };
  const proxy = createProxyServer({ optimizer, upstreamBaseUrl: 'https://upstream.invalid', fetchImpl });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${proxy.address().port}`;
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(typeof requests[0].max_tokens, 'number');
    assert.deepEqual(requests[1], { effort: 'low' });
    const { billing } = await (await fetch(`${base}/metrics`)).json();
    assert.equal(billing.upstreamAttempts, 2);
    assert.equal(billing.upstreamRetries, 1);
    assert.equal(billing.requests, 1);
  } finally {
    await new Promise((r) => proxy.close(r));
  }
});

test('Messages SSE keeps start-event input usage and the final cumulative output count', () => {
  const sse = [
    { type: 'message_start', message: { model: 'fixture', usage: { input_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 50, output_tokens: 1 } } },
    { type: 'message_delta', usage: { output_tokens: 7 } },
    { type: 'message_delta', usage: { output_tokens: 15 } },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
  const { usage, model } = extractUsageFromSseBuffer(sse);
  assert.equal(model, 'fixture');
  assert.deepEqual(normalizeUsage(usage), { cacheMiss: 20, cacheHit: 30, cacheWrite: 50, output: 15, reasoning: 0 });
});
