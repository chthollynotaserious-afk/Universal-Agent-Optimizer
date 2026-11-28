import test from 'node:test';
import assert from 'node:assert/strict';
import { UniversalAgentOptimizer } from '../../src/core/optimizer.js';
import { extractCacheUsage, resolveCacheGuards } from '../../src/core/cache-guard.js';
import { compactJsonText } from '../../src/core/compact-json.js';
import { ToolResultRetentionStore } from '../../src/core/tool-output-retention.js';

const BIG = (tag) => `${tag}\n${'x'.repeat(3000)}`;

// ---------- A: observed hit-ratio freeze ----------

test('cache usage adapter table: deepseek / openai(openrouter) / anthropic / responses', () => {
  assert.deepEqual(extractCacheUsage({ prompt_tokens: 1000, prompt_cache_hit_tokens: 970, prompt_cache_miss_tokens: 30 }),
    { input: 1000, cached: 970, adapter: 'deepseek' });
  assert.deepEqual(extractCacheUsage({ prompt_cache_hit_tokens: 90, prompt_cache_miss_tokens: 10 }),
    { input: 100, cached: 90, adapter: 'deepseek' });
  assert.deepEqual(extractCacheUsage({ prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 1800 } }),
    { input: 2000, cached: 1800, adapter: 'openai' });
  assert.deepEqual(extractCacheUsage({ input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 }),
    { input: 1000, cached: 900, adapter: 'anthropic' });
  assert.deepEqual(extractCacheUsage({ input_tokens: 5000, input_tokens_details: { cached_tokens: 4500 } }),
    { input: 5000, cached: 4500, adapter: 'responses' });
  assert.equal(extractCacheUsage({ prompt_tokens: 10 }), null);
  assert.equal(extractCacheUsage(null), null);
});

test('cacheGuards config defaults and UAO_CACHE_FREEZE_RATIO override', () => {
  assert.deepEqual(resolveCacheGuards({}, {}), { freezeOnObservedHitRatio: 0.9, minInputForRatio: 2000 });
  assert.equal(resolveCacheGuards({ freezeOnObservedHitRatio: 0.8 }, {}).freezeOnObservedHitRatio, 0.8);
  assert.equal(resolveCacheGuards({ freezeOnObservedHitRatio: 0.8 }, { UAO_CACHE_FREEZE_RATIO: '0.95' }).freezeOnObservedHitRatio, 0.95);
  assert.equal(resolveCacheGuards({}, { UAO_CACHE_FREEZE_RATIO: '0' }).freezeOnObservedHitRatio, 0); // 0 = disabled
});

function mk(extra = {}) {
  const compressor = { calls: 0, async compressOnce(content) { this.calls += 1; return { content: content.slice(0, 200), compressedBy: 'stub', applied: true }; } };
  return { compressor, opt: new UniversalAgentOptimizer({ compressor, minCompressedTokens: 0, ...extra }) };
}
const model = 'claude-sonnet-4'; // aggressive: would compress on every request
const sendUsage = (opt, usage, key = 'k') => opt.afterResponse({ model, conversationKey: key, sessionId: key }, { usage }, null);

test('freeze: each of the three usage shapes triggers once hit ratio >= 0.9 on >= 2000 input', async () => {
  const shapes = {
    deepseek: { prompt_tokens: 3000, prompt_cache_hit_tokens: 2800, prompt_cache_miss_tokens: 200, completion_tokens: 10 },
    openrouter: { prompt_tokens: 3000, prompt_tokens_details: { cached_tokens: 2800 }, completion_tokens: 10 },
    anthropic: { input_tokens: 200, cache_read_input_tokens: 2800, cache_creation_input_tokens: 0, output_tokens: 10 },
  };
  for (const [name, usage] of Object.entries(shapes)) {
    const { opt } = mk();
    await sendUsage(opt, usage);
    assert.equal(opt.getMetrics().cacheGuards.frozenSessions, 1, name);
  }
});

test('freeze: small samples and low ratios do not trigger', async () => {
  const { opt } = mk();
  await sendUsage(opt, { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 1000 } }); // 100% but only 1000 input
  assert.equal(opt.getMetrics().cacheGuards.frozenSessions, 0);
  await sendUsage(opt, { prompt_tokens: 5000, prompt_tokens_details: { cached_tokens: 2000 } }); // cumulative 3000/6000 = 0.5
  assert.equal(opt.getMetrics().cacheGuards.frozenSessions, 0);
  // freezeOnObservedHitRatio 0 disables the guard entirely
  const off = mk({ cacheGuards: { freezeOnObservedHitRatio: 0 } });
  await sendUsage(off.opt, { prompt_tokens: 9000, prompt_tokens_details: { cached_tokens: 9000 } });
  assert.equal(off.opt.getMetrics().cacheGuards.frozenSessions, 0);
});

test('freeze: after trigger the compressor is never called; history stays byte-identical; skipped bytes counted', async () => {
  const { compressor, opt } = mk();
  const t1 = { role: 'tool', tool_call_id: 't1', content: BIG('one') };
  const first = await opt.prepareRequest({ model, conversationKey: 'k', messages: [{ role: 'user', content: 'hi' }, t1] });
  assert.equal(first.messages[1].content.length, 200); // compressed while cold
  assert.equal(compressor.calls, 1);

  await sendUsage(opt, { prompt_tokens: 4000, prompt_tokens_details: { cached_tokens: 3900 } });
  assert.equal(opt.getMetrics().cacheGuards.frozenSessions, 1);

  const t2 = { role: 'tool', tool_call_id: 't2', content: BIG('two') };
  const second = await opt.prepareRequest({ model, conversationKey: 'k', messages: [{ role: 'user', content: 'hi' }, t1, t2] });
  assert.equal(compressor.calls, 1, 'compressor must not run on a frozen session');
  assert.equal(second.messages[1].content, first.messages[1].content, 'previously sent form is preserved');
  assert.equal(second.messages[2].content, t2.content, 'new output passes through un-compressed');
  assert.equal(opt.getMetrics().cacheGuards.frozenSkippedBytes, t2.content.length);
  // re-sending the same history does not double count
  await opt.prepareRequest({ model, conversationKey: 'k', messages: [{ role: 'user', content: 'hi' }, t1, t2] });
  assert.equal(opt.getMetrics().cacheGuards.frozenSkippedBytes, t2.content.length);
  assert.equal(compressor.calls, 1);
  // other sessions are unaffected
  const other = await opt.prepareRequest({ model, conversationKey: 'other', messages: [t1] });
  assert.equal(other.messages[0].content.length, 200);
});

test('freeze also stops cache-protect freezing logic from compressing new tool outputs', async () => {
  const { compressor, opt } = mk();
  await sendUsage(opt, { prompt_tokens: 4000, prompt_tokens_details: { cached_tokens: 3900 } });
  const r = await opt.prepareRequest({ model: 'deepseek-v4.1-flash', conversationKey: 'k', messages: [{ role: 'tool', tool_call_id: 'a', content: BIG('a') }] });
  assert.equal(compressor.calls, 0);
  assert.equal(r.messages[0].content.startsWith('a\n'), true);
});

// ---------- B: lossless JSON slimming ----------

/**
 * Lossless oracle: every key/value of the original must be (a) present and equal in the compacted value, or
 * (b) a stripped-empty value, or (c) a duplicate whose value equals a retained sibling, or (d) a media alias equal to a
 * retained sibling url. Arrays: kept items must be an order-preserving subsequence of the original items and the
 * omitted count must equal the explicit {truncated:n} marker.
 */
function assertLossless(orig, comp, path, whitelist) {
  if (Array.isArray(orig)) {
    assert.ok(Array.isArray(comp), path);
    const marker = comp.length && comp[comp.length - 1] && typeof comp[comp.length - 1] === 'object' && 'truncated' in comp[comp.length - 1]
      && Object.keys(comp[comp.length - 1]).length === 1 ? comp[comp.length - 1] : null;
    const kept = marker ? comp.slice(0, -1) : comp;
    if (marker) assert.equal(marker.truncated, orig.length - kept.length, `${path} truncated count`);
    else assert.equal(kept.length, orig.length, `${path} silently lost items`);
    let j = 0;
    for (const item of kept) {
      while (j < orig.length && !matches(orig[j], item, whitelist)) j += 1;
      assert.ok(j < orig.length, `${path}: kept item not found in order`);
      j += 1;
    }
    return;
  }
  if (orig && typeof orig === 'object') {
    assert.ok(comp && typeof comp === 'object' && !Array.isArray(comp), path);
    for (const [k, v] of Object.entries(orig)) {
      if (k in comp) { assertLossless(v, comp[k], `${path}.${k}`, whitelist); continue; }
      assert.ok(!whitelist.includes(k), `${path}.${k} whitelisted key was dropped`);
      const isEmpty = v === false || v === '' || (Array.isArray(v) && v.length === 0) || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
      const dupOfSibling = typeof v === 'string' && Object.entries(comp).some(([ck, cv]) => typeof cv === 'string' && (cv === v || (k === 'tail' && cv.endsWith(v))));
      assert.ok(isEmpty || dupOfSibling || cleanedToEmpty(v), `${path}.${k} dropped but not derivable: ${JSON.stringify(v)}`);
    }
    for (const k of Object.keys(comp)) assert.ok(k in orig, `${path}.${k} invented`);
    return;
  }
  assert.deepEqual(comp, orig, path);
}
function cleanedToEmpty(v) { // objects/arrays whose content is all strippable
  if (Array.isArray(v)) return v.length === 0;
  if (v && typeof v === 'object') return Object.values(v).every((x) => x === false || x === '' || cleanedToEmpty(x));
  return false;
}
function matches(o, c, whitelist) { try { assertLossless(o, c, '?', whitelist); return true; } catch { return false; } }

const WL = ['ok', 'success', 'error', 'errors', 'is_error', 'isError', 'status', 'code', 'id'];

test('compact json: strips falsy/empty keys, duplicate text, media aliases; whitelist keys survive; result is smaller', () => {
  const orig = {
    ok: false, error: '', status: 0, id: '',
    results: [
      { id: 1, text: 'hello world', plain: 'hello world', tail: 'world', done: false, tags: [], meta: {}, note: '', n: 0 },
      { id: 2, url: 'http://x/a.png', thumbnail_url: 'http://x/a.png', preview_url: 'http://x/b.png', ok: false },
    ],
  };
  const text = JSON.stringify(orig, null, 2);
  const r = compactJsonText(text, {});
  assert.equal(r.changed, true);
  assert.ok(r.text.length < text.length);
  const comp = JSON.parse(r.text);
  // whitelist: ok/error/status/id kept even when false/''/0
  assert.equal(comp.ok, false); assert.equal(comp.error, ''); assert.equal(comp.id, '');
  assert.deepEqual(comp.results[0], { id: 1, text: 'hello world', n: 0 });
  assert.deepEqual(comp.results[1], { id: 2, url: 'http://x/a.png', preview_url: 'http://x/b.png', ok: false }); // different preview url is NOT derivable -> kept
  assertLossless(orig, comp, '$', WL);
});

test('compact json: over budget, arrays are truncated with an explicit {truncated:n} marker, priority items survive, order kept', () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ i, msg: `row ${i}`, ...(i === 41 ? { error: 'boom' } : {}) }));
  const orig = { rows: items, keep: Array.from({ length: 30 }, (_, i) => i) };
  const r = compactJsonText(JSON.stringify(orig), { maxArrayItems: 20, maxBatchChars: 600, stripKeys: [...WL, 'keep'] });
  const comp = JSON.parse(r.text);
  assert.ok(r.text.length <= 600, 'fits budget');
  assert.equal(comp.rows.at(-1).truncated, 50 - (comp.rows.length - 1));
  assert.ok(comp.rows.some((x) => x.error === 'boom'), 'error row ranked first and kept');
  const idx = comp.rows.slice(0, -1).map((x) => x.i);
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b), 'original order preserved');
  assert.equal(comp.keep.length, 30, 'whitelisted key arrays are never truncated');
  assertLossless(orig, comp, '$', [...WL, 'keep']);
});

test('compact json: maxBatchChars tightens the array cap; every cut stays marked', () => {
  const orig = { rows: Array.from({ length: 40 }, (_, i) => ({ i, pad: 'p'.repeat(100) })) };
  const r = compactJsonText(JSON.stringify(orig), { maxArrayItems: 40, maxBatchChars: 1500 });
  assert.ok(r.text.length <= 1500 || r.stats.arrayCap === 3);
  const comp = JSON.parse(r.text);
  assertLossless(orig, comp, '$', WL);
  assert.ok(comp.rows.at(-1).truncated > 0);
});

test('compact json: non-JSON, unsafe integers and no-gain input are returned untouched', () => {
  assert.equal(compactJsonText('plain log line', {}).changed, false);
  const big = '{"id": 12345678901234567890, "a": false, "pad": "' + 'x'.repeat(50) + '"}';
  assert.deepEqual(compactJsonText(big, {}), { text: big, changed: false, stats: { skipped: 'unsafe_integer' } });
  const tiny = '{"a":1}';
  assert.equal(compactJsonText(tiny, {}).text, tiny);
});

test('retention.compactJson config + UAO_COMPACT_JSON switch; optimizer runs it before the compressor', async () => {
  const body = JSON.stringify({ rows: Array.from({ length: 80 }, (_, i) => ({ i, done: false, note: '', pad: 'z'.repeat(40) })) }, null, 2);
  assert.ok(body.length > 2400);
  const on = new ToolResultRetentionStore({});
  assert.equal(on.compact(body).changed, true);
  const off = new ToolResultRetentionStore({ compactJson: false });
  assert.equal(off.compact(body).changed, false);
  const prev = process.env.UAO_COMPACT_JSON;
  process.env.UAO_COMPACT_JSON = '0';
  try { assert.equal(new ToolResultRetentionStore({}).compact(body).changed, false); } finally { if (prev === undefined) delete process.env.UAO_COMPACT_JSON; else process.env.UAO_COMPACT_JSON = prev; }

  let seen = null;
  const compressor = { async compressOnce(content) { seen = content; return { content, applied: false }; } };
  const opt = new UniversalAgentOptimizer({ compressor });
  await opt.prepareRequest({ model: 'claude-sonnet-4', conversationKey: 'j', messages: [{ role: 'tool', tool_call_id: 'x', content: body }] });
  assert.ok(seen.length < body.length && !seen.includes('"done"'), 'compressor receives the slimmed JSON');
  assert.ok(opt.getMetrics().retention.charsSaved > 0);
});
test('compact json: maxBatchChars is a total budget; low priority dropped first, >=1 item per array, marker counts add up', () => {
  const orig = {
    a: Array.from({ length: 15 }, (_, i) => ({ i, pad: 'a'.repeat(80), ...(i === 3 ? { error: 'boom' } : {}) })),
    b: Array.from({ length: 15 }, (_, i) => ({ i, pad: 'b'.repeat(80) })),
    keep: Array.from({ length: 15 }, (_, i) => i),
  };
  const opts = { maxArrayItems: 20, stripKeys: [...WL, 'keep'] };
  const full = compactJsonText(JSON.stringify(orig), { ...opts, maxBatchChars: 0 });
  assert.ok(!JSON.parse(full.text).a.some((x) => 'truncated' in x), 'budget off: nothing dropped');
  const budget = 1200;
  const r = compactJsonText(JSON.stringify(orig), { ...opts, maxBatchChars: budget });
  assert.ok(r.text.length <= budget, `fits budget (${r.text.length})`);
  const comp = JSON.parse(r.text);
  assertLossless(orig, comp, '$', [...WL, 'keep']);
  assert.ok(comp.a.some((x) => x.error === 'boom'), 'priority item survives');
  assert.equal(comp.keep.length, 15, 'whitelisted array untouched');
  assert.ok(comp.a.at(-1).truncated > 0 && comp.b.at(-1).truncated > 0);

  // impossible budget: every array still keeps 1 item + marker, lossless validator still passes
  const tiny = compactJsonText(JSON.stringify(orig), { ...opts, maxBatchChars: 50 });
  const t = JSON.parse(tiny.text);
  assert.equal(t.a.length, 2); assert.equal(t.b.length, 2);
  assert.ok(t.a.some((x) => x.error === 'boom'));
  assertLossless(orig, t, '$', [...WL, 'keep']);
});

test('compact json: first-pass cap marker and budget drops merge into one truthful marker', () => {
  const orig = { rows: Array.from({ length: 60 }, (_, i) => ({ i, pad: 'p'.repeat(60) })) };
  const r = compactJsonText(JSON.stringify(orig), { maxArrayItems: 30, maxBatchChars: 800 });
  const comp = JSON.parse(r.text);
  assert.equal(comp.rows.filter((x) => 'truncated' in x).length, 1);
  assertLossless(orig, comp, '$', WL);
});

test('compact json: 60-item array with ample budget is NOT cut at all (maxArrayItems is not a truncation point)', () => {
  const orig = { rows: Array.from({ length: 60 }, (_, i) => ({ i, msg: `m${i}`, flag: false })) };
  const r = compactJsonText(JSON.stringify(orig, null, 2), { maxArrayItems: 20, maxBatchChars: 100000 });
  const comp = JSON.parse(r.text);
  assert.equal(comp.rows.length, 60);
  assert.ok(!comp.rows.some((x) => 'truncated' in x));
  assert.equal(r.stats.truncatedItems, 0);
  assertLossless(orig, comp, '$', WL);
});

test('compact json: tight budget cuts with marker, error items are never dropped while others remain', () => {
  const orig = { rows: Array.from({ length: 60 }, (_, i) => ({ i, pad: 'p'.repeat(50), ...(i % 20 === 7 ? { error: `e${i}` } : {}) })) };
  const r = compactJsonText(JSON.stringify(orig), { maxArrayItems: 20, maxBatchChars: 1000 });
  const comp = JSON.parse(r.text);
  assert.ok(comp.rows.length < 61 && comp.rows.at(-1).truncated > 0);
  assert.deepEqual(comp.rows.filter((x) => x.error).map((x) => x.error), ['e7', 'e27', 'e47']);
  assertLossless(orig, comp, '$', WL);
});

test('compact json: arrays nested anywhere under a whitelisted key are protected as a subtree', () => {
  const big = Array.from({ length: 40 }, (_, i) => ({ n: i, pad: 'x'.repeat(30) }));
  const input = JSON.stringify({ error: { detail: { rows: big } }, other: Array.from({ length: 40 }, (_, i) => ({ m: i, pad: 'y'.repeat(30) })) });
  const r = compactJsonText(input, { maxBatchChars: 800 });
  const out = JSON.parse(r.text);
  assert.strictEqual(out.error.detail.rows.length, 40);
  assert.ok(out.other.length < 40);
});

test('compact json determinism: same input twice is byte-identical; key-reordered equivalents stay identical (arrays + nesting included)', () => {
  const obj1 = { zeta: 1, arr: [1, { b: 2, a: false }], nest: { d: 4, c: [], s: 'keep me' } };
  const obj2 = { nest: { c: [], d: 4, s: 'keep me' }, arr: [1, { a: false, b: 2 }], zeta: 1 }; // same data, keys reordered
  const t1 = JSON.stringify(obj1, null, 2);
  const t2 = JSON.stringify(obj2, null, 2);
  const r1 = compactJsonText(t1, {});
  assert.equal(r1.changed, true);
  // determinism: re-running the same input must be byte-identical, always (this is what keeps cache prefixes stable)
  assert.equal(compactJsonText(t1, {}).text, r1.text);
  assert.equal(compactJsonText(t1, {}).text, r1.text);
  const r2 = compactJsonText(t2, {});
  assert.equal(r2.text, compactJsonText(t2, {}).text);
  // equivalent objects with reordered keys: identical structure, and identical canonical bytes once keys are sorted.
  // NOTE: compactJsonText mirrors input key order in its output BYTES by design (stable prefixes for the cache);
  // it does not reorder keys for you.
  assert.deepStrictEqual(JSON.parse(r1.text), JSON.parse(r2.text));
  const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
  assert.equal(JSON.stringify(sortKeys(JSON.parse(r1.text))), JSON.stringify(sortKeys(JSON.parse(r2.text))));
  // arrays keep their order; nesting stays intact in both passes
  assert.deepEqual(JSON.parse(r1.text).arr, [1, { b: 2 }]);
  assert.deepEqual(JSON.parse(r2.text).arr, [1, { b: 2 }]);
});
