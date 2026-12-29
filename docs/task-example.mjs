// Run from a source checkout: node docs/task-example.mjs
// Synthetic events and charges only. No provider, persistence or network access.
import assert from 'node:assert/strict';
import { UniversalAgentOptimizer } from '../src/index.js';

const optimizer = new UniversalAgentOptimizer({
  taskAdvice: { mode: 'shadow', maxInputChars: 240 },
  retention: { maxInlineChars: 2000 },
  receiptLimit: 10000,
  taskTracking: { maxTasks: 10000 },
});

const thread = { conversationKey: 'group:demo', agentId: 'example' };
const event = { ...thread, dedupeKey: 'batch-1' };
const poll = await optimizer.beforeWake({
  ...event, priority: 'low_proactive', eventId: 'poll', budgetRemaining: 0,
});
assert.equal(poll.allow, false);
const wake = await optimizer.beforeWake({
  ...event, priority: 'user_direct', eventId: 'reply',
  task: {
    type: 'chat', inputChars: 18, requiresTools: false, requiresHistory: false,
    hasMedia: false, hasFiles: false, hasLinks: false, sensitive: false,
  },
});
assert.equal(wake.allow, true);
assert.equal(wake.suggestion, undefined); // Shadow mode only writes an audit entry.

// The host chooses each path and gives every billable attempt its own ID.
const task = { ...thread, taskId: 'job-1', requestId: 'request-1', step: 1, provider: 'sample' };
const request = {
  ...task, dedupConfig: { refreshEveryTurns: 12 },
  contextItems: [{ id: 'note', version: 1, content: 'Use metric units' }],
};
const first = { ...request, model: 'small', attemptId: 1, taskPath: 'light' };
const initial = await optimizer.prepareRequest(first);
await optimizer.afterResponse(first, { accepted: false, usage: { currency: 'USD', cost: 0.001 } }, initial);

const retry = { ...request, model: 'large', attemptId: 2, taskPath: 'full' };
const prepared = await optimizer.prepareRequest(retry);
assert.equal(prepared.emittedItems.length, 1); // The rejected attempt did not commit the note.
const receipt = { accepted: true, usage: { currency: 'USD', cost: 0.003 } };
await optimizer.afterResponse(retry, receipt, prepared);
await optimizer.afterResponse(retry, receipt, prepared); // Replay the same receipt.
optimizer.recordTaskOutcome({ ...thread, taskId: task.taskId, status: 'completed', latencyMs: 750 });

const report = optimizer.getTaskReport({
  accountDebits: [{ provider: 'sample', currency: 'USD', amount: 0.005 }],
});
assert.equal(report.completed, 1);
assert.equal(report.steps, 2);
assert.equal(report.fallbacks, 1);
assert.equal(report.costPerCompletion.amount, 0.004);
console.log(JSON.stringify(report, null, 2));
