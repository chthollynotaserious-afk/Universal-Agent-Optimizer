import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UniversalAgentOptimizer, OpenAICompatibleAdapter, AnthropicAdapter, LangGraphAdapter, evaluateUniversalDedup,
} from '../../src/index.js';

const ctx = {
  conversationKey: 'thread', agentId: 'demo', model: 'gpt-4o-mini', provider: 'openai',
  messages: [{ role: 'user', content: 'synthetic tail' }], staticText: 'rules',
};
const usage = { prompt_tokens: 100, completion_tokens: 10, cost: 0.25 };
const rotated = () => new UniversalAgentOptimizer({ lifecycleLimits: { defaultMaxTurns: 1 } });

async function send(u, request, result = { usage }) {
  const prepared = await u.prepareRequest(request);
  await u.afterResponse(request, result, prepared);
  return prepared;
}

test('a thrown request keeps the same handoff for a host retry, without invoking twice', async () => {
  const u = rotated();
  await send(u, ctx);
  let attempts = 0, failed;
  const request = { ...ctx, taskId: 'job', currentInputTokens: 200000 };
  await assert.rejects(u.optimizeRequest({ ...request, invokeUpstream: async ({ prepared }) => {
    attempts++;
    failed = prepared;
    throw new Error('timeout');
  } }), /timeout/);
  assert.equal(attempts, 1);
  assert.equal(u.getTaskReport().unknownSteps, 1);
  assert.equal(u.getMetrics().ledger.calls, 1);
  assert.match(failed.handoffText, /synthetic tail/);
  const retry = await send(u, request, { accepted: true });
  assert.equal(retry.sessionId, failed.sessionId);
  assert.equal(retry.handoffText, failed.handoffText);
  assert.equal(retry.rotated, false);
  assert.equal(u.conversationStates.get('thread').pendingHandoff, null);
});

test('paid errors and unresolved receipts do not commit the handoff or dedup state', async () => {
  const u = rotated();
  await send(u, ctx);
  const rejected = await send(u, ctx, { usage, status: 503, accepted: true });
  const unknown = await send(u, ctx, { accepted: 'unknown' });
  assert.equal(unknown.handoffText, rejected.handoffText);
  assert.ok(unknown.handoffText);
  await u.afterResponse(ctx, { usage }, unknown);
  const retry = await u.prepareRequest(ctx);
  assert.equal(retry.staticText, 'rules');
  assert.equal(retry.handoffText, rejected.handoffText);
  assert.equal(u.conversationStates.get('thread').sessionTurns, 0);
  assert.equal(u.getMetrics().ledger.calls, 3);
  await u.afterResponse(ctx, { accepted: true }, unknown);
  assert.equal(u.conversationStates.get('thread').pendingHandoff, null);
  assert.equal(u.conversationStates.get('thread').sessionTurns, 1);
});

test('ack and usage can arrive independently, with replay-safe billing and cache counters', async () => {
  const u = new UniversalAgentOptimizer();
  const p = await u.prepareRequest(ctx);
  assert.equal(await u.afterResponse(ctx, { accepted: true }, p), null);
  const response = { usage, baselineUsage: usage };
  const initial = await u.afterResponse(ctx, response, p);
  const replay = await u.afterResponse(ctx, response, structuredClone(p));
  assert.equal(replay, initial);
  assert.equal(u.getMetrics().ledger.inputTokens, 100);
  assert.equal(u.conversationStates.get('thread').observedInputTokens, 100);
  assert.equal(u.conversationStates.get('thread').sessionTurns, 1);
  assert.equal((await u.prepareRequest(ctx)).staticText, '');
});

test('bill separate steps, paid retries and conversations, but deduplicate the same operation', async () => {
  const u = new UniversalAgentOptimizer();
  const request = { ...ctx, requestId: 'r', step: 1, attemptId: 'a' };
  const p = await send(u, request, { usage, accepted: false });
  await u.afterResponse(request, { usage, accepted: false }, p);
  await send(u, { ...request, attemptId: 'b' });
  await send(u, { ...request, attemptId: 'b' });
  await send(u, { ...request, step: 2 });
  await send(u, { ...request, conversationKey: 'other' });
  const { ledger } = u.getMetrics();
  assert.equal(ledger.calls, 4);
  assert.equal(ledger.totalCost, 1);
  assert.equal(u.conversationStates.get('thread').sessionTurns, 2);
});

test('a late previous-session receipt is billed once without consuming a new handoff', async () => {
  const u = rotated();
  const stale = await u.prepareRequest(ctx);
  await send(u, ctx);
  const pending = await u.prepareRequest(ctx);
  assert.notEqual(pending.sessionId, stale.sessionId);
  await u.afterResponse(ctx, { usage }, stale);
  await u.afterResponse(ctx, { usage }, stale);
  assert.equal(u.getMetrics().ledger.calls, 2);
  const retry = await u.prepareRequest(ctx);
  assert.equal(retry.sessionId, pending.sessionId);
  assert.ok(retry.handoffText);
  assert.equal(retry.staticText, 'rules');
  assert.equal(u.conversationStates.get('thread').lastInputTokens, 0);
});

test('a second preparation waits for rotation verification and never sees an uncommitted session', async () => {
  const u = rotated();
  await send(u, ctx);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const verified = new Promise(resolve => { release = resolve; });
  const first = u.prepareRequest({ ...ctx, verifyRecovery: () => { entered(); return verified; } });
  await started;
  let done = false;
  const second = u.prepareRequest(ctx).then(p => { done = true; return p; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  release(true);
  const [a, b] = await Promise.all([first, second]);
  assert.ok(a.handoffText);
  assert.equal(b.handoffText, a.handoffText);
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(b.rotated, false);
  assert.equal(u.globalState.sessionHistory.thread.length, 1);
});

test('an unrelated request cannot acknowledge a prepared handoff', async () => {
  const u = rotated();
  await send(u, ctx);
  const p = await u.prepareRequest(ctx);
  await assert.rejects(u.afterResponse({ ...ctx, requestId: 'different' }, { usage }, p), /does not match/);
  assert.equal(u.getMetrics().ledger.calls, 1);
  assert.equal((await u.prepareRequest(ctx)).handoffText, p.handoffText);
});

test('an older preparation cannot roll back a newer accepted revision', async () => {
  const u = new UniversalAgentOptimizer();
  const stale = await u.prepareRequest(ctx);
  const latest = { ...ctx, staticText: 'changed' };
  await send(u, latest);
  await u.afterResponse(ctx, { usage }, stale);
  assert.equal((await u.prepareRequest(latest)).staticText, '');
  assert.equal(u.getMetrics().ledger.calls, 2);
});

test('id-only items stay immutable, changed revisions retry, tombstones omit removed content', async () => {
  const u = new UniversalAgentOptimizer();
  const item = { id: 'a', version: 1, content: 'first' };
  const fixed = { id: 'b', content: 'immutable' };
  const prepare = (...contextItems) => u.prepareRequest({ ...ctx, contextItems });
  await send(u, { ...ctx, contextItems: [item, fixed] });
  assert.deepEqual((await prepare(item, { ...fixed, content: 'changed' })).emittedItems, []);
  const edit = { ...item, version: 2, content: 'edited' };
  const failed = await prepare(edit);
  assert.deepEqual(failed.emittedItems, [edit]);
  await u.afterResponse(ctx, { accepted: false }, failed);
  const retry = await prepare(edit);
  assert.deepEqual(retry.emittedItems, [edit]);
  await u.afterResponse(ctx, { usage }, retry);
  assert.deepEqual((await prepare(edit)).emittedItems, []);
  const remove = { ...edit, retracted: true };
  const deletion = await prepare(remove);
  assert.deepEqual(deletion.emittedItems, [{ id: 'a', retracted: true }]);
  await u.afterResponse(ctx, { usage }, deletion);
  assert.deepEqual((await prepare(remove)).emittedItems, []);
  assert.deepEqual((await prepare(edit)).emittedItems, [edit]);
  assert.doesNotMatch(JSON.stringify(u.conversationStates.get('thread').staticContextState), /edited/);
});

test('retractions suppress stale copies and body fields even without a session', () => {
  const items = [
    { id: 'a', content: 'old' },
    { id: 'a', retracted: true, content: 'removed' },
    { retracted: true, content: 'missing id' },
  ];
  for (const sessionId of [undefined, 'thread']) {
    const result = evaluateUniversalDedup({ items, sessionId });
    assert.deepEqual(result.emittedItems, [{ id: 'a', retracted: true }]);
  }
});

test('content hashes track mutable items and a rotated session always gets fresh context', async () => {
  const u = new UniversalAgentOptimizer({ lifecycleLimits: { defaultMaxTurns: 3 } });
  const withHash = hash => ({ ...ctx, contextItems: [{ id: 1, contentHash: hash }] });
  await send(u, withHash('one'));
  assert.equal((await send(u, withHash('one'))).emittedItems.length, 0);
  assert.equal((await send(u, withHash('two'))).emittedItems.length, 1);
  const next = await u.prepareRequest(withHash('two'));
  assert.equal(next.rotated, true);
  assert.equal(next.emittedItems.length, 1);
});

test('receipt cache is bounded per optimizer', async () => {
  assert.throws(() => new UniversalAgentOptimizer({ receiptLimit: 0 }), /receiptLimit/);
  const u = new UniversalAgentOptimizer({ receiptLimit: 1 });
  await send(u, ctx);
  const p = await send(u, ctx);
  await u.afterResponse(ctx, { usage }, p);
  assert.equal(u.receipts.size, 1);
  assert.equal(u.getMetrics().ledger.calls, 2);
});

for (const Adapter of [OpenAICompatibleAdapter, AnthropicAdapter]) {
  test(Adapter.name + ' separates host identity from the wire payload and respects errors', async () => {
    const optimizer = new UniversalAgentOptimizer();
    const adapter = new Adapter({ optimizer });
    const meta = { ...ctx, taskId: 'private-task', requestId: 'private-req', attemptId: 1 };
    const { payload, prepared } = await adapter.transformRequest({ model: ctx.model, messages: [] }, meta);
    assert.doesNotMatch(JSON.stringify(payload), /private-/);
    const error = { error: { message: 'unavailable' }, usage };
    await adapter.recordResponse(meta, error, prepared);
    await adapter.recordResponse(meta, error, prepared);
    assert.equal(optimizer.getTaskReport().rejectedSteps, 1);
    assert.equal(optimizer.conversationStates.get('thread').sessionTurns, 0);
    await adapter.recordResponse({ ...meta, attemptId: 2 }, { usage }, prepared);
    assert.equal(optimizer.getTaskReport().steps, 2);
    assert.equal(optimizer.getMetrics().ledger.calls, 2);
    assert.equal(optimizer.conversationStates.get('thread').sessionTurns, 1);
  });
}

test('LangGraph preserves host status separately from model usage', async () => {
  const optimizer = new UniversalAgentOptimizer();
  const a = new LangGraphAdapter({ optimizer });
  const s = await a.preModelNode({ taskId: 'job', threadId: 'thread' });
  await a.postModelNode(s, { usage, accepted: false });
  assert.equal(optimizer.getTaskReport().rejectedSteps, 1);
  assert.equal(optimizer.getTaskReport().unknown, 1);
});
