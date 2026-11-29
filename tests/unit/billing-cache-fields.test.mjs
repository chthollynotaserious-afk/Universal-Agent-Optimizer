import test from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../../src/proxy/server.js';

const CASES = [
  { name: 'deepseek', usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 }, prompt: 1000, cached: 900 },
  { name: 'deepseek (no prompt_tokens)', usage: { completion_tokens: 10, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 300 }, prompt: 1000, cached: 700 },
  { name: 'openai', usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 400 } }, prompt: 1000, cached: 400 },
  { name: 'anthropic', usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 800, cache_creation_input_tokens: 100 }, prompt: 1000, cached: 800 },
  { name: 'responses', usage: { input_tokens: 1000, output_tokens: 10, input_tokens_details: { cached_tokens: 250 } }, prompt: 1000, cached: 250 },
  { name: 'no cache field', usage: { prompt_tokens: 1000, completion_tokens: 10 }, prompt: 1000, cached: 0 },
];

test('proxy /metrics billing recognises cache-hit fields of all four provider shapes', async () => {
  for (const c of CASES) {
    const fetchImpl = async () => new Response(JSON.stringify({ model: 'deepseek-chat', usage: c.usage }), { status: 200, headers: { 'content-type': 'application/json' } });
    const proxy = createProxyServer({ upstreamBaseUrl: 'http://upstream.invalid', fetchImpl, passthrough: true });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${proxy.address().port}`;
    try {
      const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }) });
      await res.text();
      const { billing } = await (await fetch(`${base}/metrics`)).json();
      assert.equal(billing.promptTokens, c.prompt, `${c.name} promptTokens`);
      assert.equal(billing.cachedTokens, c.cached, `${c.name} cachedTokens`);
      assert.equal(billing.completionTokens, 10, `${c.name} completionTokens`);
    } finally {
      await new Promise((r) => proxy.close(r));
    }
  }
});