import test from 'node:test';
import assert from 'node:assert/strict';
import { UniversalAgentOptimizer } from '../../src/core/optimizer.js';
import { OpenAICompatibleAdapter } from '../../src/adapters/openai-compatible.js';
import { SingleCompressorCoordinator } from '../../src/plugins/compression.js';
import { ToolResultRetentionStore } from '../../src/core/tool-output-retention.js';
import { createPriceTable } from '../../src/core/model-prices.js';
import {
  resolveModelProfile, classifyProfile, ratiosFromRates, applyOutputControl, parseProfileOverrides, missingProtectedLines, OUTPUT_CONCISE_HINT, downgradeReasoning,
} from '../../src/core/model-profile.js';

const noEnv = {}; // isolate from the real process env

const BIG = (tag) => `${tag}\n${'x'.repeat(3000)}`;

function countingCompressor() {
  const c = { calls: 0 };
  c.compressOnce = async () => { c.calls += 1; return { ok: true, applied: true, content: `SUMMARY#${c.calls}`, compressedBy: 'test' }; };
  return c;
}

test('profile derivation from measured ratios: three tiers', () => {
  // hydrogen 1.50/0.075 = 20x, gpt-6-luna 0.10/0.01 = 10x, deepseek 0.89/0.20 = 4.5x -> cache-protect
  assert.equal(classifyProfile(ratiosFromRates({ cacheMiss: 1.5, cacheHit: 0.075, output: 7.5 })), 'cache-protect');
  assert.equal(classifyProfile({ cacheDiscount: 0.89 / 0.20, outputRatio: 1 }), 'cache-protect');
  // kimi-k3 output 16 / input 0.192 = 83x -> output-first
  assert.equal(classifyProfile({ cacheDiscount: 1, outputRatio: 16 / 0.192 }), 'output-first');
  // ~1x discount, small output ratio -> aggressive
  assert.equal(classifyProfile({ cacheDiscount: 1, outputRatio: 5 }), 'aggressive');
  // gap (2-3x discount) stays conservative
  assert.equal(classifyProfile({ cacheDiscount: 2.5, outputRatio: 4 }), 'cache-protect');

  for (const m of ['gemini-hydrogen', 'google/gemini-hydrogen', 'gpt-6-luna', 'deepseek-v4']) {
    const p = resolveModelProfile(m, { env: noEnv });
    assert.equal(p.name, 'cache-protect', m);
    assert.equal(p.rewriteHistory, false);
  }
  assert.equal(resolveModelProfile('kimi-k3', { env: noEnv }).name, 'output-first');
  for (const m of ['claude-opus-5', 'glm-5']) assert.equal(resolveModelProfile(m, { env: noEnv }).name, 'aggressive', m);
  // never seen before, no price data: fail safe toward the cache, never toward rewriting history
  assert.equal(resolveModelProfile('totally-unknown-model', { env: noEnv }).name, 'cache-protect');
  assert.equal(resolveModelProfile('totally-unknown-model', { env: noEnv }).rewriteHistory, false);
  assert.equal(resolveModelProfile('gemini-hydrogen', { env: noEnv }).cacheDiscount, 20);
});

test('injected price table beats measured hints; overrides beat everything', () => {
  const table = createPriceTable({
    models: { 'claude-opus-5': { label: 'x', provider: 'anthropic', off: { cacheMiss: 10, cacheHit: 1, cacheWrite: 10, output: 50, reasoning: 50 } } },
  });
  const p = resolveModelProfile('claude-opus-5', { table, env: noEnv });
  assert.equal(p.name, 'cache-protect');
  assert.equal(p.source, 'price-table');

  const forced = resolveModelProfile('claude-opus-5', { table, env: { UAO_MODEL_PROFILE: 'claude-opus-5=aggressive' } });
  assert.equal(forced.name, 'aggressive');
  assert.equal(forced.source, 'override');
});

test('UAO_MODEL_PROFILE: model / vendor / wildcard keys, exact wins, programmatic wins over env, bad input throws', () => {
  const env = { UAO_MODEL_PROFILE: 'gemini=aggressive, gemini-hydrogen=output-first, glm-*=cache-protect' };
  assert.equal(resolveModelProfile('gemini-hydrogen', { env }).name, 'output-first'); // exact beats vendor
  assert.equal(resolveModelProfile('gemini-2.5-pro', { env }).name, 'aggressive'); // vendor
  assert.equal(resolveModelProfile('glm-5', { env }).name, 'cache-protect'); // wildcard
  assert.equal(resolveModelProfile('gemini-hydrogen', { env, overrides: { 'gemini-hydrogen': 'cache-protect' } }).name, 'cache-protect');
  assert.throws(() => parseProfileOverrides('kimi-k3=nonsense'), /unknown profile/);
  assert.throws(() => parseProfileOverrides('no-equals-sign'), /model=profile/);
});

test('aggressive: tool output is re-compressed on every request (legacy behaviour)', async () => {
  const compressor = countingCompressor();
  const opt = new UniversalAgentOptimizer({ compressor, modelProfile: { 'glm-5': 'aggressive' } });
  const msgs = [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 't1', content: BIG('out') }];
  await opt.prepareRequest({ conversationKey: 'a', model: 'glm-5', messages: msgs });
  await opt.prepareRequest({ conversationKey: 'a', model: 'glm-5', messages: msgs });
  assert.equal(compressor.calls, 2);
});

test('cache-protect: compressed once, then frozen byte-for-byte on later requests', async () => {
  const compressor = countingCompressor();
  const opt = new UniversalAgentOptimizer({ compressor, minCompressedTokens: 0 });
  const msgs = [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 't1', content: BIG('out') }];
  const r1 = await opt.prepareRequest({ conversationKey: 'a', model: 'gemini-hydrogen', messages: msgs });
  const r2 = await opt.prepareRequest({ conversationKey: 'a', model: 'gemini-hydrogen', messages: msgs });
  assert.equal(r1.profile.name, 'cache-protect');
  assert.equal(compressor.calls, 1);
  assert.equal(r1.messages[1].content, 'SUMMARY#1');
  assert.equal(r2.messages[1].content, r1.messages[1].content);
  // a new tool result is compressed once; the earlier one is still untouched
  const r3 = await opt.prepareRequest({
    conversationKey: 'a', model: 'gemini-hydrogen',
    messages: [...msgs, { role: 'tool', tool_call_id: 't2', content: BIG('other') }],
  });
  assert.equal(compressor.calls, 2);
  assert.equal(r3.messages[1].content, 'SUMMARY#1');
  assert.equal(r3.messages[2].content, 'SUMMARY#2');
  assert.equal(opt.getMetrics().profiles['cache-protect'], 3);
});

test('output-first: input untouched, max_tokens capped, concise hint injected once', async () => {
  const compressor = countingCompressor();
  const opt = new UniversalAgentOptimizer({ compressor });
  const adapter = new OpenAICompatibleAdapter({ optimizer: opt });
  const payload = {
    model: 'kimi-k3',
    max_tokens: 100000,
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'hi' },
      { role: 'tool', tool_call_id: 't1', content: BIG('out') },
    ],
  };
  const { payload: out, prepared } = await adapter.transformRequest(payload, { sessionId: 's1' });
  assert.equal(prepared.profile.name, 'output-first');
  assert.equal(compressor.calls, 0);
  assert.equal(out.messages[2].content, payload.messages[2].content);
  assert.equal(out.max_tokens, 2048);
  // concise hint goes to the tail of the user message, system message untouched
  assert.equal(out.messages[0].content, 'You are helpful.');
  assert.equal(out.messages[1].content, `hi\n\n${OUTPUT_CONCISE_HINT}`);
  assert.deepEqual(out.reasoning, { max_tokens: 512 });
  // idempotent and never raises a smaller client limit
  const again = applyOutputControl({ ...out, max_tokens: 500 }, prepared.outputControl);
  assert.equal(again.max_tokens, 500);
  assert.equal(again.messages[1].content, out.messages[1].content);
  // max_completion_tokens is respected
  const bare = applyOutputControl({ messages: [{ role: 'user', content: 'x' }], max_completion_tokens: 9000 }, prepared.outputControl);
  assert.equal(bare.max_completion_tokens, 2048);
  assert.equal(bare.max_tokens, undefined);
});

test('protected content: IDs, paths, ports and hashes survive compression', async () => {
  const sha = 'a'.repeat(64);
  const lines = [];
  for (let i = 0; i < 120; i += 1) lines.push(`filler line number ${i} with nothing special in it`);
  lines[60] = 'TRACE_ID=7f3e9c2a-1b44-4d0e-8a77-5c1d2e3f4a5b';
  lines[61] = 'listening on port 18443';
  lines[62] = `checksum ${sha}`;
  lines[63] = 'config at E:\\Denia\\keys\\app.json';
  const raw = lines.join('\n');
  assert.ok(raw.length > 2400);

  const retentionStore = new ToolResultRetentionStore();
  const on = new SingleCompressorCoordinator({ retentionStore });
  const res = await on.compressOnce(raw, { contentType: 'tool_output' });
  assert.equal(res.applied, true);
  for (const needle of ['TRACE_ID=7f3e9c2a-1b44-4d0e-8a77-5c1d2e3f4a5b', 'port 18443', sha, 'E:\\Denia\\keys\\app.json']) {
    assert.ok(res.content.includes(needle), `missing ${needle}`);
  }
  assert.ok(res.content.length < raw.length);

  const off = new SingleCompressorCoordinator({ retentionStore: new ToolResultRetentionStore(), protectedContent: false });
  const res2 = await off.compressOnce(raw, { contentType: 'tool_output' });
  assert.ok(!res2.content.includes('TRACE_ID=7f3e9c2a'), 'control: without protection the middle line is dropped');

  // only lines not already present are re-added
  assert.deepEqual(missingProtectedLines('TRACE_ID=abc123\nplain', 'head TRACE_ID=abc123 tail'), []);
});

test('deepseek-flash (discount 5x, output ratio 11.1x): output-first beats cache-protect, with reasoning limited', async () => {
  const table = createPriceTable({
    models: { 'deepseek-v4.1-flash': { label: 'ds-flash', provider: 'deepseek', off: { cacheMiss: 0.051, cacheHit: 0.0102, cacheWrite: 0.051, output: 0.567, reasoning: 0.567 } } },
  });
  const p = resolveModelProfile('deepseek/deepseek-v4.1-flash', { table, env: noEnv });
  assert.equal(p.name, 'output-first');
  assert.ok(p.cacheDiscount >= 3 && p.outputRatio >= 10 && p.outputRatio < 20);
  assert.equal(p.outputControl.reasoningEffort, 'low');
  // just below the new threshold still protects the cache
  assert.equal(classifyProfile({ cacheDiscount: 5, outputRatio: 9.9 }), 'cache-protect');
  assert.equal(classifyProfile({ cacheDiscount: 5, outputRatio: 10 }), 'output-first');
  // explicit override keeps priority
  assert.equal(resolveModelProfile('deepseek-v4.1-flash', { table, env: { UAO_MODEL_PROFILE: 'deepseek-v4.1-flash=cache-protect' } }).name, 'cache-protect');

  const out = applyOutputControl({ messages: [{ role: 'user', content: 'x' }] }, p.outputControl);
  assert.deepEqual(out.reasoning, { max_tokens: 512 });
  // effort-only client settings are swapped for the budget; explicit budgets / reasoning_effort are never overridden
  assert.deepEqual(applyOutputControl({ reasoning: { effort: 'low' }, messages: [] }, p.outputControl).reasoning, { max_tokens: 512 });
  assert.deepEqual(applyOutputControl({ reasoning: { max_tokens: 100 }, messages: [] }, p.outputControl).reasoning, { max_tokens: 100 });
  assert.equal(applyOutputControl({ reasoning_effort: 'minimal', messages: [] }, p.outputControl).reasoning, undefined);
  // fallback shape for providers that reject reasoning.max_tokens
  assert.deepEqual(downgradeReasoning(out, 'low').reasoning, { effort: 'low' });
  assert.equal(downgradeReasoning({ reasoning: { effort: 'low' } }), null);
});

test('min-prefix guard: cache-protect skips compression below threshold, aggressive is never blocked', async () => {
  const mk = (extra = {}) => {
    const compressor = { calls: 0, async compressOnce(content) { this.calls += 1; return { content: content.slice(0, 200), compressedBy: 'stub', applied: true }; } };
    return { compressor, opt: new UniversalAgentOptimizer({ compressor, ...extra }) };
  };
  const msgs = [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 't1', content: BIG('out') }];
  const warn = console.warn; const logs = []; console.warn = (m) => logs.push(m);
  try {
    // gemini = cache-protect, compressed prompt is tiny (<2500) -> original kept, frozen, one log line
    const g = mk();
    const a = await g.opt.prepareRequest({ model: 'gemini-4-hydrogen', conversationKey: 'k', messages: msgs });
    assert.equal(a.messages[1].content, msgs[1].content);
    const b = await g.opt.prepareRequest({ model: 'gemini-4-hydrogen', conversationKey: 'k', messages: msgs });
    assert.equal(b.messages[1].content, a.messages[1].content);
    assert.equal(g.opt.getMetrics().guards.skipCompressBelowCacheThreshold >= 1, true);
    assert.equal(logs.filter((l) => /skip compress: below cache threshold/.test(l)).length, 1);
    // threshold 0 (UAO_MIN_COMPRESSED_TOKENS equivalent) -> compression happens
    const g0 = mk({ minCompressedTokens: 0 });
    const c = await g0.opt.prepareRequest({ model: 'gemini-4-hydrogen', conversationKey: 'k', messages: msgs });
    assert.equal(c.messages[1].content.length, 200);
    // aggressive (claude) is not intercepted by the guard
    const cl = mk();
    const d = await cl.opt.prepareRequest({ model: 'claude-sonnet-4', conversationKey: 'k', messages: msgs });
    assert.equal(d.profile.name, 'aggressive');
    assert.equal(d.messages[1].content.length, 200);
  } finally { console.warn = warn; }
});

test('vendor-prefix hints: xiaomi/meta/tencent/mistralai/x-ai -> cache-protect, minimax/bytedance-seed/unknown -> aggressive', () => {
  const cases = {
    'xiaomi/mimo-v2.6-pro-ultraspeed': 'cache-protect',
    'xiaomi/mimo-v2.6-flash': 'cache-protect',
    'meta/muse-ember': 'cache-protect',
    'meta/muse-wonder': 'cache-protect',
    'tencent/hy4-preview': 'cache-protect',
    'tencent/hy4-flash': 'cache-protect',
    'mistralai/mistral-small-2603': 'cache-protect',
    'x-ai/grok-4.7': 'cache-protect',
    'x-ai/grok-4.3': 'cache-protect',
    'minimax/minimax-m2.7': 'aggressive',
    'bytedance-seed/seed-2-1-turbo': 'aggressive',
    // No price evidence whatsoever -> fail safe. Guessing "aggressive" here would rewrite history
    // every turn on a model that may have a real cache discount; the two mistakes are not symmetric.
    'someco/unheard-of-1': 'cache-protect',
  };
  for (const [m, want] of Object.entries(cases)) {
    const p = resolveModelProfile(m, { env: noEnv });
    assert.equal(p.name, want, m);
    if (m !== 'someco/unheard-of-1') assert.equal(p.source, 'measured-hint', m);
  }
  assert.equal(resolveModelProfile('someco/unheard-of-1', { env: noEnv }).source, 'default');
  assert.equal(resolveModelProfile('x-ai/grok-4.7', { env: noEnv }).cacheDiscount, 4);
  // priority unchanged: injected table > hint, override > everything
  const table = createPriceTable({
    models: { 'mistralai/mistral-small-2603': { label: 'x', provider: 'mistralai', off: { cacheMiss: 1, cacheHit: 1, cacheWrite: 1, output: 2, reasoning: 2 } } },
  });
  assert.equal(resolveModelProfile('mistralai/mistral-small-2603', { table, env: noEnv }).name, 'aggressive');
  assert.equal(resolveModelProfile('meta/muse-ember', { env: { UAO_MODEL_PROFILE: 'meta=aggressive' } }).name, 'aggressive');
});

test('getMetrics().profiles counts each tier for vendor-hinted models', async () => {
  const opt = new UniversalAgentOptimizer({ compressor: countingCompressor() });
  const msgs = [{ role: 'user', content: 'hi' }];
  for (const model of ['meta/muse-ember', 'tencent/hy4-flash', 'minimax/minimax-m2.7']) {
    await opt.prepareRequest({ conversationKey: model, model, messages: msgs });
  }
  const p = opt.getMetrics().profiles;
  assert.equal(p['cache-protect'], 2);
  assert.equal(p.aggressive, 1);
});
test('UAO_REASONING_MAX_TOKENS=0|off => client reasoning fields untouched; default still replaces effort-only', () => {
  const oc = { conciseHint: null, maxTokens: 2048, reasoningEffort: 'low', reasoningMaxTokens: 512 };
  const base = { messages: [{ role: 'user', content: 'x' }] };
  const saved = process.env.UAO_REASONING_MAX_TOKENS;
  try {
    delete process.env.UAO_REASONING_MAX_TOKENS;
    assert.deepEqual(applyOutputControl({ ...base, reasoning: { effort: 'high' } }, oc).reasoning, { max_tokens: 512 });
    for (const v of ['0', 'off', 'OFF', 'false']) {
      process.env.UAO_REASONING_MAX_TOKENS = v;
      assert.deepEqual(applyOutputControl({ ...base, reasoning: { effort: 'high' } }, oc).reasoning, { effort: 'high' }, v);
      assert.equal('reasoning' in applyOutputControl(base, oc), false, `absent stays absent (${v})`);
      assert.equal(applyOutputControl({ ...base, reasoning_effort: 'medium' }, oc).reasoning_effort, 'medium');
    }
    delete process.env.UAO_REASONING_MAX_TOKENS;
    assert.deepEqual(applyOutputControl({ ...base, reasoning: { effort: 'high' } }, { ...oc, reasoningMaxTokens: 0 }).reasoning, { effort: 'high' });
  } finally {
    if (saved === undefined) delete process.env.UAO_REASONING_MAX_TOKENS; else process.env.UAO_REASONING_MAX_TOKENS = saved;
  }
});

test('provider threading: same bare model name -> baidu node cache-protect, wafer node output-first (pure resolver, no network)', () => {
  const bare = 'deepseek-v4.1-flash';
  const node = (miss, hit, out) => ({ label: 'n', provider: 'custom', off: { cacheMiss: miss, cacheHit: hit, cacheWrite: miss, output: out, reasoning: out } });
  const table = createPriceTable({
    models: { [bare]: { ...node(0.051, 0.018, 0.567), providers: { baidu: node(0.15, 0.003, 0.6), wafer: node(0.051, 0.018, 0.567) } } },
  });
  const baidu = resolveModelProfile(bare, { table, env: noEnv, provider: 'baidu' });
  const wafer = resolveModelProfile(bare, { table, env: noEnv, provider: 'wafer' });
  assert.notEqual(baidu.name, wafer.name, 'one name, two nodes must not collapse to one profile');
  assert.equal(baidu.name, 'cache-protect');
  assert.equal(wafer.name, 'output-first');
  assert.equal(baidu.source, 'price-table:provider');
  assert.equal(wafer.source, 'price-table:provider');
  assert.equal(baidu.rewriteHistory, false);
});
