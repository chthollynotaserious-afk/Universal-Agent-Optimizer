import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../benchmarks/task-accounting/results/', import.meta.url);
const load = key => JSON.parse(readFileSync(new URL('real-' + key + '.json', root), 'utf8'));
const sum = (rows, select) => rows.reduce((n, r) => n + select(r), 0);

test('published receipt totals match historical rate buckets, separately by currency', () => {
  const r = load('receipts');
  const calls = sum(r.routes, route => route.first.candidate.calls);
  assert.equal(calls, 10448);
  assert.equal(calls + r.excludedAmbiguous + r.excludedOtherRoutes + r.excludedNoUsage, r.windowAttempts);
  assert.equal(sum(r.routes, route => route.observedTurns), 4007);
  assert.deepEqual(r.routes.map(route => route.currency), ['CNY', 'USD']);
  for (const route of r.routes) {
    const { first, replayed, groups } = route;
    const estimate = sum(groups, group => sum(Object.entries(group.tokens),
      ([bucket, count]) => group.ratesPerMillion[bucket] * count)) / 1e6;
    assert.ok(Math.abs(first.candidate.estimated - estimate) < 1e-9);
    assert.equal(sum(groups, group => group.steps), first.candidate.calls);
    assert.deepEqual(first.candidate, first.base);
    assert.deepEqual(replayed.candidate, first.candidate);
    assert.equal(replayed.base.calls, 2 * first.base.calls);
    assert.ok(Math.abs(replayed.base.estimated - 2 * estimate) < 1e-9);
    assert.equal(route.labeledDeliveries, 0);
    assert.equal(route.observedDeliveryRate, null);
    assert.equal(route.costPerCompletion, null);
  }
});

test('real tool observations preserve zero differences and remaining tokenizer regressions', () => {
  const { nebius, sweGym } = load('tools');
  const sources = [nebius, sweGym];
  assert.equal(sum(sources, s => s.input.trajectories), 200);
  assert.equal(sum(sources, s => s.input.observations), 2786);
  assert.equal(sum(sources, s => s.input.tokens), 1098196);
  for (const source of sources) {
    assert.match(source.sha256, /^[0-9a-f]{64}$/);
    for (const profile of source.profiles) {
      assert.equal(profile.candidate.longer, 0);
      assert.ok(profile.candidate.recallChecks >= profile.candidate.applied);
      if (profile.name !== 'lowThreshold') {
        assert.equal(profile.changed, 0);
        assert.equal(profile.candidate.tokens, profile.base.tokens);
      }
    }
  }
  const low = sources.map(s => s.profiles.find(p => p.name === 'lowThreshold'));
  assert.equal(sum(low, p => p.base.longer), 43);
  assert.equal(sum(low, p => p.candidate.moreTokens), 16);
  assert.equal(sum(low, p => p.base.tokens - p.candidate.tokens), 1059);
});

test('field cohorts reconcile without assigning delivery or savings', () => {
  const r = load('field');
  assert.equal(sum(r.channels, c => c.steps), r.meteredSteps);
  assert.equal(r.meteredSteps, 19961);
  assert.equal(sum(Object.values(r.routing.lightDecisions), n => n), r.routing.light.turns);
  assert.equal(r.toolRetention.afterCharacters - r.toolRetention.beforeCharacters, 8279);
  assert.equal(r.attributableSavings, null);
});

test('historical A4 input contains model names only', () => {
  const file = new URL('../benchmark/empirical/results/real-a4-model-projection.jsonl', import.meta.url);
  const rows = readFileSync(file, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows.length, 33);
  assert.equal(new Set(rows.map(row => row.model)).size, rows.length);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), ['model']);
    assert.equal(typeof row.model, 'string');
  }
});
