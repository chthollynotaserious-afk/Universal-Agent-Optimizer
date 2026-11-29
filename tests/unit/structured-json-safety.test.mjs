import test from 'node:test';
import assert from 'node:assert/strict';
import { missingProtectedSpans } from '../../src/core/model-profile.js';
import { ToolResultRetentionStore, } from '../../src/core/tool-output-retention.js';
import { UniversalAgentOptimizer } from '../../src/core/optimizer.js';
import { SingleCompressorCoordinator } from '../../src/plugins/compression.js';

// A 10 KB SINGLE-LINE MCP dump: one "line" for anything that scans line-by-line, with a fact
// (TRACE_ID) buried at item 30. This is the exact shape that lost data in the real-money run.
const TRACE = 'ZQ-77341';
const singleLineDump = () => JSON.stringify({
  messages: Array.from({ length: 60 }, (_, i) => ({
    seq: 300 + i,
    sender: `u${i % 7}`,
    text: i === 30 ? `owner=maimai TRACE_ID: ${TRACE} quota_limit=8742` : `chatter ${i} ${'x'.repeat(120)}`,
    flag: false,
    note: '',
    tags: [],
  })),
});

test('missingProtectedSpans: finds an ID buried in a 10 KB single-line payload', () => {
  const raw = singleLineDump();
  assert.ok(raw.length > 9000 && !raw.includes('\n'), `expected single-line ~10KB, got ${raw.length}`);
  const spans = missingProtectedSpans(raw, 'nothing here');
  assert.ok(spans.some((s) => s.includes(TRACE)), `expected a span carrying ${TRACE}`);
});

test('compressOnce: structured JSON is never sliced head/tail (no data loss), retain() not invoked', async () => {
  let retainCalls = 0;
  const retentionStore = {
    maxInlineChars: 800, // force the old code down the head/tail fallback path
    retain: () => { retainCalls += 1; return { ok: true, content: 'HEAD/TAIL', refId: 'r', omitted: true }; },
  };
  const c = new SingleCompressorCoordinator({ plugins: [], retentionStore, protectedContent: false });
  const raw = singleLineDump();
  const r = await c.compressOnce(raw, { contentType: 'tool_output', model: 'deepseek-chat' });
  assert.equal(r.applied, false);
  assert.equal(r.content, raw, 'structured payload must come back byte-identical');
  assert.equal(retainCalls, 0, 'retain() must not run on parseable JSON');
  assert.equal(r.fallbackReason, 'structured_json_skips_inline_truncation');
  // the fact survives
  assert.ok(r.content.includes(TRACE));
});

test('retain(): plain-text truncation announces how much middle content was dropped', () => {
  const store = new ToolResultRetentionStore({ headChars: 700, tailChars: 500, maxInlineChars: 2400 });
  const raw = `line a\n${'filler line\n'.repeat(400)}line z`;
  const r = store.retain({ toolName: 'grep', rawOutput: raw });
  assert.ok(r.retained);
  assert.match(r.inlineText, /MIDDLE OMITTED: \d+ chars/);
  assert.match(r.inlineText, /this is NOT the full output/);
});

test('optimizer: when lossless slimming already fits the inline budget, the lossy compressor never runs', async () => {
  let compressCalls = 0;
  const compressor = {
    compressOnce: async (text) => { compressCalls += 1; return { ok: true, applied: false, content: text }; },
  };
  const opt = new UniversalAgentOptimizer({ compressor, minCompressedTokens: 0 });
  // ~3.6 KB raw -> slims under maxInlineChars(2400) but raw itself is above it
  const raw = JSON.stringify({
    items: Array.from({ length: 14 }, (_, i) => ({ n: i, text: 'y'.repeat(120), flag: false, note: '', tags: [] })),
  }, null, 2);
  assert.ok(raw.length > 2400, `raw ${raw.length} should exceed maxInlineChars`);
  const r = await opt.prepareRequest({
    conversationKey: 'k',
    model: 'gemini-hydrogen', // cache-protect
    messages: [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 't1', content: raw }],
  });
  const out = r.messages[1].content;
  assert.ok(out.length < raw.length);
  assert.equal(compressCalls, 0, 'compaction fit the budget; head/tail must not run afterwards');
  assert.ok(JSON.parse(out).items.length === 14, 'no array items dropped when under budget');
});
