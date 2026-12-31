import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskTracker, UniversalAgentOptimizer } from '../../src/index.js';

const ctx = { taskId: 'private-task', provider: 'openai', model: 'gpt-4o-mini', now: 1000 };
const usage = { prompt_tokens: 100, completion_tokens: 10 };

test('a paid fallback includes both charges and just one delivered task', async () => {
  const u = new UniversalAgentOptimizer();
  const first = { ...ctx, taskPath: 'light', requestId: 'r', attemptId: 'a' };
  const retry = { ...first, taskPath: 'full', attemptId: 'b', model: 'other-model' };
  const failed = { accepted: false, usage: { cost: 0.25 }, overheadCost: 0.125 };
  const delivered = { accepted: true, usage: { cost: 0.5 } };
  await u.afterResponse(first, failed);
  await u.afterResponse(retry, delivered);
  await u.afterResponse(retry, delivered);
  assert.equal(u.getTaskReport().successRate, 0);
  assert.equal(u.getTaskReport().costPerCompletion, null);
  const outcome = { taskId: ctx.taskId, status: 'completed', latencyMs: 1100, ts: 2100 };
  u.recordTaskOutcome(outcome);
  u.recordTaskOutcome(outcome);
  u.recordTaskOutcome({ ...outcome, status: 'failed', ts: 1000 });
  const report = u.getTaskReport({ accountDebits: [{ provider: ctx.provider, currency: 'USD', amount: 1 }] });
  assert.equal(report.tasks, 1);
  assert.equal(report.completed, 1);
  assert.equal(report.stepsPerCompletion, 2);
  assert.equal(report.acceptedSteps, 1);
  assert.equal(report.rejectedSteps, 1);
  assert.equal(report.fallbackRate, 1);
  assert.equal(report.meanLatencyMs, 1100);
  assert.equal(report.byRoute.length, 2);
  assert.deepEqual(report.costPerCompletion, { currency: 'USD', amount: 0.875 });
  assert.equal(report.reconciliation[0].unexplained, 0.25);
  assert.doesNotMatch(JSON.stringify(report), /private-task/);
  assert.doesNotMatch(JSON.stringify(u.ledger.entries), /private-task/);
});

test('free failures, silence and undelivered answers are never counted as completed', async () => {
  const u = new UniversalAgentOptimizer();
  for (const status of ['failed', 'silent', 'undelivered', 'unknown']) {
    await u.afterResponse({ ...ctx, taskId: status }, {
      accepted: true, usage: { cost: 0 }, taskOutcome: { status },
    });
  }
  const r = u.getMetrics().tasks;
  assert.equal(r.tasks, 4);
  assert.equal(r.acceptedSteps, 4);
  assert.equal(r.completed, 0);
  assert.equal(r.silent, 1);
  assert.equal(r.undelivered, 1);
  assert.equal(r.unknown, 1);
  assert.equal(r.failed, 1);
  assert.equal(r.successRate, 0);
  assert.equal(r.costPerCompletion, null);
  assert.equal(r.byCurrency[0].totalCost, 0);
});

test('a free failed attempt and a paid retry use the host task ID across sessions', async () => {
  const u = new UniversalAgentOptimizer();
  await u.afterResponse({ ...ctx, sessionId: 'a', taskPath: 'light' }, { accepted: false, usage: { cost: 0 } });
  await u.afterResponse({ ...ctx, sessionId: 'b', taskPath: 'full' }, { usage: { cost: 1 }, taskOutcome: { status: 'completed' } });
  const r = u.getTaskReport();
  assert.equal(r.tasks, 1);
  assert.equal(r.steps, 2);
  assert.equal(r.fallbacks, 1);
  assert.equal(r.costPerCompletion.amount, 1);
});

test('an unresolved step stays unpriced until usage arrives and can later be acknowledged', async () => {
  const u = new UniversalAgentOptimizer();
  const request = { ...ctx, requestId: 'r' };
  await u.afterResponse(request, { accepted: 'unknown' });
  const pending = u.getTaskReport();
  assert.equal(pending.unknownSteps, 1);
  assert.equal(pending.byCurrency[0].totalCost, null);
  assert.equal(pending.byCurrency[0].coverage, 0);
  await u.afterResponse(request, { usage });
  assert.equal(u.getTaskReport().unknownSteps, 1);
  await u.afterResponse(request, { accepted: true, taskOutcome: { status: 'completed' } });
  const r = u.getTaskReport();
  assert.equal(r.steps, 1);
  assert.equal(r.acceptedSteps, 1);
  assert.equal(r.byCurrency[0].coverage, 1);
  assert.ok(r.byCurrency[0].estimated > 0);
  assert.equal(r.byCurrency[0].upstream, 0);
  assert.equal(r.successRate, 1);
});

test('unknown prices reduce coverage, preserving known amounts and signed reconciliation', async () => {
  const u = new UniversalAgentOptimizer();
  await u.afterResponse(ctx, { usage: { cost: 2 }, taskOutcome: { status: 'completed' } });
  await u.afterResponse({ ...ctx, model: 'unlisted-model', taskId: 'other' }, { usage });
  const r = u.getTaskReport({ accountDebits: [{ provider: ctx.provider, currency: 'USD', amount: 1 }] });
  assert.equal(r.byCurrency[0].coverage, 0.5);
  assert.equal(r.byCurrency[0].knownCost, 2);
  assert.equal(r.byCurrency[0].totalCost, null);
  assert.equal(r.costPerCompletion, null);
  assert.equal(r.successRate, 0.5);
  assert.equal(r.reconciliation[0].unexplained, -1);
});

test('foreign charges stay in a separate currency and never enter the default currency totals', async () => {
  const u = new UniversalAgentOptimizer();
  await u.afterResponse(ctx, { usage: { cost: 2 }, taskOutcome: { status: 'completed' } });
  await u.afterResponse({ ...ctx, provider: 'other' }, { usage: { cost: 5, currency: 'eur' }, overheadCost: 1 });
  const { tasks, ledger } = u.getMetrics();
  assert.deepEqual(tasks.byCurrency.map(r => [r.currency, r.totalCost]), [['USD', 2], ['EUR', 6]]);
  assert.equal(tasks.costPerCompletion, null);
  assert.equal(ledger.totalCost, 2);
  assert.equal(ledger.foreignCurrencyCalls, 1);
  assert.equal(ledger.calls, 2);
});

test('agent and time filters are independent, outcome-only windows do not imply free completions', async () => {
  const u = new UniversalAgentOptimizer();
  await u.afterResponse(ctx, { usage });
  await u.afterResponse({ ...ctx, agentId: 'second' }, { usage });
  u.recordTaskOutcome({ taskId: ctx.taskId, ts: 2500, status: 'completed' });
  assert.equal(u.getTaskReport({ since: 1000, until: 2500 }).unknown, 2);
  assert.equal(u.getTaskReport({ agentId: 'second' }).tasks, 1);
  assert.equal(u.getTaskReport({ taskId: 'other' }).tasks, 0);
  const later = u.getTaskReport({ since: 2500 });
  assert.equal(later.unmeteredTasks, 1);
  assert.equal(later.costPerCompletion, null);
  assert.equal(later.completed, 1);
});

test('tracking is opt-in, bounded, and rejects invalid outcomes and debit inputs', async () => {
  const u = new UniversalAgentOptimizer({ taskTracking: { maxTasks: 1 } });
  await u.afterResponse({}, { usage });
  assert.equal(u.getTaskReport().tasks, 0);
  assert.equal(u.getTaskReport().successRate, null);
  assert.throws(() => new TaskTracker({ maxTasks: 0 }), /maxTasks/);
  assert.throws(() => u.recordTaskOutcome({ taskId: 't', status: 'ok' }), /outcome/);
  assert.throws(() => u.getTaskReport({ accountDebits: [{ amount: -1 }] }), /debit/);
  await assert.rejects(u.prepareRequest({ taskId: ' ' }), /taskId/);
  for (const taskId of ['one', 'two']) u.recordTaskOutcome({ taskId, status: 'silent' });
  assert.equal(u.getTaskReport().evictedTasks, 1);
  assert.equal(u.getTaskReport().tasks, 1);
});
