import test from 'node:test';
import assert from 'node:assert/strict';
import { UniversalAgentOptimizer } from '../../src/core/optimizer.js';

// raw pretty-printed MCP JSON (~10KB): empty/false keys + indentation = lossless slimming material
const rawMcp = (tag) => JSON.stringify({
  items: Array.from({ length: 100 }, (_, i) => ({ n: `${tag}-${i}`, note: '', flag: false, tags: [], meta: {}, v: i })),
}, null, 2);

const idc = { calls: 0, compressOnce: async (text) => { idc.calls += 1; return { ok: true, applied: false, content: text, compressedBy: null }; } };
const mk = () => new UniversalAgentOptimizer({ compressor: idc, minCompressedTokens: 0 });
idc.calls = 0;
const run = (opt, key, model, messages) => opt.prepareRequest({ conversationKey: key, model, messages });

test('output-first (kimi-k3): fresh 10KB MCP JSON is slimmed losslessly at entry; lossy compressor never runs', async () => {
  const raw = rawMcp('a');
  assert.ok(raw.length > 10000);
  const r = await run(mk(), 'k', 'kimi-k3', [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 't1', content: raw }]);
  assert.equal(r.profile.name, 'output-first');
  const out = r.messages[1].content;
  assert.ok(out.length < raw.length * 0.7, `slimmed ${raw.length} -> ${out.length}`);
  assert.ok(JSON.parse(out).items.some((x) => x.truncated !== undefined || x.n)); // still valid JSON, arrays capped with marker
  assert.equal(idc.calls, 0);
});

test('output-first: replayed history stays byte-identical, new output is slimmed on arrival', async () => {
  const opt = mk();
  const m1 = [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 't1', content: rawMcp('a') }];
  const r1 = await run(opt, 'k', 'kimi-k3', m1);
  const m2 = [...m1, { role: 'tool', tool_call_id: 't2', content: rawMcp('b') }];
  const r2 = await run(opt, 'k', 'kimi-k3', m2);
  assert.equal(r2.messages[1].content, r1.messages[1].content);
  assert.ok(r2.messages[2].content.length < m2[2].content.length * 0.7);
});

test('cache-frozen session: sent history untouched, newly arrived output is still slimmed', async () => {
  const opt = mk();
  const m1 = [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 't1', content: rawMcp('a') }];
  const r1 = await run(opt, 'g', 'gemini-hydrogen', m1);
  opt._getConversationState('g').cacheFrozen = true;
  const m2 = [...m1, { role: 'tool', tool_call_id: 't2', content: rawMcp('b') }];
  const r2 = await run(opt, 'g', 'gemini-hydrogen', m2);
  assert.equal(r1.profile.name, 'cache-protect');
  assert.equal(r2.messages[1].content, r1.messages[1].content);
  assert.ok(r2.messages[2].content.length < m2[2].content.length * 0.7);
});

test('UAO_COMPACT_JSON=0 still disables entry slimming', async () => {
  const prev = process.env.UAO_COMPACT_JSON; process.env.UAO_COMPACT_JSON = '0';
  try {
    const raw = rawMcp('a');
    const r = await run(mk(), 'z', 'kimi-k3', [{ role: 'tool', tool_call_id: 't1', content: raw }]);
    assert.equal(r.messages[0].content, raw);
  } finally { if (prev === undefined) delete process.env.UAO_COMPACT_JSON; else process.env.UAO_COMPACT_JSON = prev; }
});