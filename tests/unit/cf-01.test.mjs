import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCf01 } from '../benchmark/cf-01.mjs';

const report = runCf01();

test('four replay variants produce matching task evidence and account for model turns', () => {
  assert.equal(report.status, 'ISOLATED PASS');
  assert.deepEqual(Object.keys(report.cells), ['flatNative', 'flatPtc', 'folded', 'foldedUao']);
  for (const cell of Object.values(report.cells)) {
    assert.deepEqual(cell.evidence, ['map:1', 'crossing:1', 'ridge:2', 'meadow:1']);
    assert.equal(cell.tasks.length, 3);
    assert.ok(cell.usage.cacheHit > 0 && cell.usage.cacheMiss > 0 && cell.usage.output > 0);
  }
  assert.equal(report.cells.flatNative.modelCalls, 26);
  assert.equal(report.cells.flatPtc.modelCalls, 18);
  for (const id of ['folded', 'foldedUao']) {
    assert.deepEqual(report.cells[id].tasks.map(task => task.mainHandoffEntries), [1, 1, 1]);
    assert.ok(report.cells[id].usage.cacheHit < report.cells.flatNative.usage.cacheHit);
  }
});

test('failure remains attributable and a failed execution is followed by a successful retry', () => {
  const { flatPtc, folded, foldedUao } = report.cells;
  const failure = { branch: 'survey', step: 2, resource: 'crossing', code: 'FIXTURE_TIMEOUT' };
  assert.deepEqual(flatPtc.mainFailures, [failure]);
  assert.deepEqual(folded.mainFailures, []);
  assert.deepEqual(foldedUao.mainFailures, [failure]);
  assert.deepEqual(foldedUao.toolExecutions.filter(call => call.branch === 'survey' && call.resource === 'crossing'),
    [ { branch: 'survey', step: 2, resource: 'crossing', outcome: 'failed' },
      { branch: 'survey', step: 3, resource: 'crossing', outcome: 'ok' } ]);
});

test('cross-branch reuse requires a successful read with matching version and scope', () => {
  const { folded, foldedUao } = report.cells;
  assert.equal(folded.toolExecutions.length, 11);
  assert.equal(foldedUao.toolExecutions.length, 9);
  assert.deepEqual(foldedUao.reuseDecisions.map(({ branch, resource, reused, reason }) =>
    [branch, resource, reused, reason]), [
    ['verify', 'map', true, 'verified_unchanged'],
    ['verify', 'crossing', true, 'verified_unchanged'],
    ['verify', 'ridge', false, 'version_mismatch'],
    ['review', 'map', false, 'cross_principal_forbidden'],
    ['review', 'ridge', false, 'cross_principal_forbidden'],
    ['review', 'meadow', false, 'cross_principal_forbidden'],
  ]);
});

test('sensitivity grid uses strict positive net savings and leaves per-call price unknown', () => {
  const { rows } = report.breakEven;
  assert.equal(rows.length, 48);
  assert.equal(new Set(rows.map(row =>
    [row.intermediateTokens, row.turns, row.cacheMissMinusHitUsdPerMillion].join('/'))).size, 48);
  assert.deepEqual(rows.filter(row => row.intermediateTokens === 4096 && row.turns === 12)
    .map(row => row.firstProfitableTurn), [2, 3, 5]);
  for (const row of rows) {
    assert.equal(row.decision === 'profitable', row.turns >= row.firstProfitableTurn);
  }
  assert.deepEqual(Object.values(report.reservedBillUnits), Array.from({ length: 2 }, () =>
    ({ observedCount: 0, unitPrice: 'UNKNOWN' })));
});
