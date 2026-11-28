import test from 'node:test';
import assert from 'node:assert/strict';
import { UniversalAgentOptimizer } from '../../src/core/optimizer.js';
import { OpenAICompatibleAdapter } from '../../src/adapters/openai-compatible.js';
import { SingleCompressorCoordinator } from '../../src/plugins/compression.js';
import { ToolResultRetentionStore } from '../../src/core/tool-output-retention.js';
import { createPriceTable } from '../../src/core/model-prices.js';
import {
  resolveModelProfile, classifyProfile, ratiosFromRates, applyOutputControl, parseProfileOverrides, missingProtectedLines,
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
  assert.equal(resolveModelProfile('totally-unknown-model', { env: noEnv }).name, 'aggressive');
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
  const opt = new UniversalAgentOptimizer({ compressor });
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
  assert.match(out.messages[0].content, /^You are helpful\.\n\nBe concise/);
  // idempotent and never raises a smaller client limit
  const again = applyOutputControl({ ...out, max_tokens: 500 }, prepared.outputControl);
  assert.equal(again.max_tokens, 500);
  assert.equal(again.messages[0].content, out.messages[0].content);
  // no system message -> one is added; max_completion_tokens is respected
  const bare = applyOutputControl({ messages: [{ role: 'user', content: 'x' }], max_completion_tokens: 9000 }, prepared.outputControl);
  assert.equal(bare.messages[0].role, 'system');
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
  assert.deepEqual(out.reasoning, { effort: 'low' });
  // client-chosen reasoning settings are never overridden
  assert.deepEqual(applyOutputControl({ reasoning: { effort: 'high' }, messages: [] }, p.outputControl).reasoning, { effort: 'high' });
  assert.equal(applyOutputControl({ reasoning_effort: 'minimal', messages: [] }, p.outputControl).reasoning, undefined);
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
    'someco/unheard-of-1': 'aggressive',
  };
  for (const [m, want] of Object.entries(cases)) {
    const p = resolveModelProfile(m, { env: noEnv });
    assert.equal(p.name, want, m);
    if (want === 'cache-protect') assert.equal(p.source, 'measured-hint', m);
  }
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
