import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UniversalAgentOptimizer, CustomAgentAdapter, InvocationController, recommendTaskPath,
} from '../../src/index.js';

const task = {
  type: 'chat', inputChars: 40, requiresTools: false, requiresHistory: false,
  hasMedia: false, hasFiles: false, hasLinks: false, sensitive: false,
};
const direct = { priority: 'user_direct', task };

test('only fully classified, short plain chat can be light', () => {
  assert.equal(recommendTaskPath(task).path, 'light');
  for (const flag of ['requiresTools', 'requiresHistory', 'hasMedia', 'hasFiles', 'hasLinks', 'sensitive']) {
    for (const value of [true, undefined, 0]) {
      assert.equal(recommendTaskPath({ ...task, [flag]: value }).path, 'full', flag);
    }
  }
  for (const inputChars of [0, NaN, -1, '5', 241]) {
    assert.equal(recommendTaskPath({ ...task, inputChars }).path, 'full');
  }
  for (const type of ['command', 'memory', 'search', 'other']) {
    assert.equal(recommendTaskPath({ ...task, type }).path, 'full');
  }
  assert.equal(recommendTaskPath({ ...task, fallback: true }).path, 'full');
  assert.equal(recommendTaskPath(task, { maxInputChars: 39 }).path, 'full');
  assert.equal(recommendTaskPath().path, 'full');
});

test('advice is off by default, shadow is audit-only and never logs raw inputs', async () => {
  const off = new UniversalAgentOptimizer();
  assert.equal((await off.beforeWake(direct)).suggestion, undefined);
  assert.equal(off.auditLog.query({ category: 'task_advice' }).length, 0);
  const shadow = new UniversalAgentOptimizer({ taskAdvice: { mode: 'shadow' } });
  const decision = await shadow.beforeWake({ ...direct, task: { ...task, text: 'do-not-log' } });
  assert.equal(decision.suggestion, undefined);
  assert.equal(shadow.auditLog.query({ category: 'task_advice' })[0].path, 'light');
  assert.doesNotMatch(JSON.stringify(shadow.auditLog.entries), /do-not-log/);
  assert.equal((await shadow.beforeWake({ task, budgetBlocked: true })).allow, false);
  assert.equal(shadow.auditLog.query({ category: 'task_advice' }).length, 1);
});

test('advice lets the host select a full call and never retries an invalid result', async () => {
  const optimizer = new UniversalAgentOptimizer({ taskAdvice: { mode: 'advisory' } });
  assert.equal((await optimizer.beforeWake({ ...direct, priority: 'urgent' })).suggestion.path, 'full');
  let calls = 0;
  const a = new CustomAgentAdapter({ optimizer });
  const result = await a.runTurn({ triggerEvent: direct, taskId: 'job', taskPath: 'full' }, async (prepared, wake) => {
    assert.equal(wake.suggestion.path, 'light');
    assert.equal(prepared.taskPath, 'full');
    calls++;
    return { accepted: true, usage: { cost: 0 }, taskOutcome: { status: 'failed' } };
  });
  assert.equal(calls, 1);
  assert.equal(result.wakeDecision.suggestion.path, 'light');
  assert.equal(optimizer.getTaskReport().failed, 1);
  assert.equal(optimizer.getTaskReport().fullSteps, 1);
});

test('a direct wake upgrades a blocked batch, with separate replay keys at time zero', async () => {
  const gate = new InvocationController();
  const low = { dedupeKey: 'batch', eventId: 'poll', priority: 'low_proactive', budgetRemaining: 0, now: 0 };
  const high = { ...low, eventId: 'reply', priority: 'user_direct', now: 250 };
  assert.equal((await gate.evaluateWake(low)).reason, 'budget_exhausted');
  assert.equal((await gate.evaluateWake({ ...high, eventId: 'poll' })).reason, 'deduplicated');
  assert.equal((await gate.evaluateWake(high)).allow, true);
  assert.equal((await gate.evaluateWake({ ...high, dedupeKey: 'another' })).reason, 'deduplicated');
  assert.equal((await gate.evaluateWake({ ...high, eventId: 'urgent' })).reason, 'deduplicated');
  assert.equal((await gate.evaluateWake({ ...high, conversationKey: 'other' })).allow, true);
  assert.equal((await gate.evaluateWake({ ...high, now: 5250 })).allow, true);
});

test('an in-flight patrol cannot run after a direct wake supersedes it', async () => {
  let resume;
  const stateProvider = { getContextSignals: () => new Promise(resolve => { resume = resolve; }) };
  const gate = new InvocationController({ stateProvider });
  const low = gate.evaluateWake({ dedupeKey: 'b', localScore: 1, priority: 'low_proactive', now: 1 });
  assert.equal((await gate.evaluateWake({ dedupeKey: 'b', userMessage: true, now: 2 })).allow, true);
  resume({});
  assert.equal((await low).reason, 'superseded');
});

test('a dispatched batch stays deduplicated and a disabled window skips dedup', async () => {
  const gate = new InvocationController();
  assert.equal((await gate.evaluateWake({ dedupeKey: 'b' })).allow, true);
  assert.equal((await gate.evaluateWake({ dedupeKey: 'b', urgent: true })).allow, false);
  const off = new InvocationController({ config: { dedupeWindowMs: 0 } });
  for (let i = 0; i < 2; i++) assert.equal((await off.evaluateWake({ ...direct, eventId: 'a' })).allow, true);
});

const config = { retention: { maxInlineChars: 700, headChars: 350, tailChars: 250 } };

test('handle plus recall instructions must pay for themselves, with exact recovery even on fallback', async () => {
  const u = new UniversalAgentOptimizer(config);
  for (const raw of ['x'.repeat(800), '字'.repeat(701)]) {
    const r = await u.manageToolResult({}, raw);
    assert.equal(r.applied, false);
    assert.equal(r.fallbackReason, 'no_net_savings');
    assert.ok(r.deltaChars > 0);
    assert.equal(r.tokensSaved, 0);
    assert.equal(r.content, raw);
    assert.equal(u.retrieveToolResult(r.originalRefId).content, raw);
    assert.equal(u.auditLog.entries.at(-1).deltaChars, r.deltaChars);
    assert.ok(!JSON.stringify(u.auditLog.entries).includes(raw));
  }
});

test('boundary and structured payloads stay intact, a long single line still shrinks', async () => {
  const u = new UniversalAgentOptimizer(config);
  const raw = 'abc'.repeat(3000);
  for (const input of ['z'.repeat(700), JSON.stringify({ items: [raw] })]) {
    assert.equal((await u.manageToolResult({}, input)).content, input);
  }
  const r = await u.manageToolResult({}, raw);
  assert.ok(r.applied && r.tokensSaved > 0 && r.content.length < raw.length);
  assert.equal(u.retrieveToolResult(r.originalRefId, { maxChars: raw.length }).content, raw);
});

test('plugin results must be nonempty and save both characters and estimated tokens', async () => {
  const raw = 'a'.repeat(800);
  for (const content of [' ', raw, 'b'.repeat(799), '文'.repeat(500), raw + '!']) {
    const plugin = { name: 'test', isAvailable: () => true, compress: () => ({ ok: true, content }) };
    const u = new UniversalAgentOptimizer({ compressionPlugins: [plugin] });
    const r = await u.manageToolResult({}, raw);
    assert.equal(r.content, raw);
    assert.equal(r.applied, false);
    if (content.startsWith('文')) assert.ok(r.deltaTokens > 0 && r.deltaChars < 0);
  }
});

test('protected fields count towards the final size before a plugin result is accepted', async () => {
  const content = 'a'.repeat(200);
  const raw = content + '\nTRACE_ID=sample';
  const plugin = { name: 'test', isAvailable: () => true, compress: () => ({ ok: true, content }) };
  const u = new UniversalAgentOptimizer({ compressionPlugins: [plugin] });
  const r = await u.manageToolResult({}, raw);
  assert.equal(r.fallbackReason, 'protected_content_no_savings');
  assert.equal(r.content, raw);
  assert.ok(r.deltaChars > 0);
});
