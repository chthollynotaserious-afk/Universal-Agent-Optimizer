// Pass a separate baseline checkout and supply projected usage in memory.
// Never serialize request, session or task identifiers in the result.
import assert from 'node:assert/strict';
import { UniversalAgentOptimizer as Candidate } from '../../src/index.js';

const money = amount => Number(amount.toFixed(9));

export async function replayReceipts(Base, records, priceTable) {
  const options = { priceTable, cacheGuards: { freezeOnObservedHitRatio: 0 } };
  const base = new Base(options);
  const candidate = new Candidate(options);
  const seen = new Set();
  const turns = new Set();
  const groups = new Map();

  for (const { session, turn, step, retry, at, model, usage } of records) {
    assert.ok(session && [turn, step, retry, at].every(Number.isSafeInteger));
    const key = JSON.stringify([session, turn, step, retry]);
    assert.ok(!seen.has(key), 'Input contains a repeated logical step');
    seen.add(key);
    turns.add(JSON.stringify([session, turn]));
    assert.ok(Object.hasOwn(priceTable.models, model));
    for (const bucket of ['cacheHit', 'cacheMiss', 'cacheWrite', 'output']) {
      assert.ok(Number.isSafeInteger(usage[bucket]) && usage[bucket] >= 0);
    }
  }
  assert.ok(records.length && records.length <= candidate.receiptLimit);

  async function pass(optimizer, collect) {
    for (const { session, turn, step, retry, at, model, usage } of records) {
      const ctx = {
        conversationKey: session, sessionId: session, requestId: String(turn), step, retry,
        taskId: JSON.stringify([session, turn]), model, now: at,
      };
      const entry = await optimizer.afterResponse(ctx, { usage });
      assert.ok(entry?.cost.costSource === 'table');
      assert.ok(Number.isFinite(entry.cost.total), 'Invalid price table');
      if (!collect) continue;
      const code = model + '/' + entry.tier;
      const { cacheHit, cacheMiss, cacheWrite, output } = priceTable.models[model][entry.tier];
      if (!groups.has(code)) {
        groups.set(code, {
          model, tier: entry.tier, ratesPerMillion: { cacheHit, cacheMiss, cacheWrite, output }, steps: 0,
          tokens: { cacheHit: 0, cacheMiss: 0, cacheWrite: 0, output: 0 },
        });
      }
      const group = groups.get(code);
      group.steps++;
      for (const name of Object.keys(group.tokens)) group.tokens[name] += entry.buckets[name];
    }
    const stats = optimizer.getMetrics().ledger;
    return { calls: stats.calls, estimated: money(stats.tableApiCost) };
  }

  const first = { base: await pass(base, false), candidate: await pass(candidate, true) };
  assert.deepEqual(first.base, first.candidate);
  // Inject a repeat of the same real receipts to test accounting only.
  const replayed = { base: await pass(base, false), candidate: await pass(candidate, false) };
  assert.deepEqual(replayed.candidate, first.candidate);
  assert.equal(replayed.base.calls, 2 * first.base.calls);
  const report = candidate.getTaskReport();
  assert.equal(report.tasks, turns.size);
  assert.equal(report.steps, records.length);
  assert.equal(report.unknown, report.tasks);
  assert.equal(report.costPerCompletion, null);
  return {
    currency: priceTable.currency, observedTurns: turns.size, labeledDeliveries: 0,
    observedDeliveryRate: null, costPerCompletion: report.costPerCompletion,
    first, replayed, groups: [...groups.values()],
  };
}
