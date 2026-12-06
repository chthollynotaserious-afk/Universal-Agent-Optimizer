import assert from 'node:assert/strict';
import test from 'node:test';
import { runPtc01 } from '../benchmark/ptc-01.mjs';

test('all four arms recover the same required evidence, including changed stock', () => {
  const report = runPtc01();
  assert.equal(report.status, 'ISOLATED PASS');
  for (const cell of Object.values(report.cells)) {
    assert.equal(cell.taskSuccesses, 3);
    assert.deepEqual(cell.traces.find(trace => trace.task === 'changed').evidence, ['oak:12', 'ash:20']);
  }
});

test('PTC batches model turns and overlaps UAO token savings without hiding eligible reads', () => {
  const { cells, comparisons } = runPtc01();
  assert.equal(cells.nativeOff.modelCalls, 12);
  assert.equal(cells.nativeOn.modelCalls, 12);
  assert.equal(cells.ptcOff.modelCalls, 6);
  assert.equal(cells.ptcOn.modelCalls, 6);
  assert.equal(cells.ptcOff.toolCalls - cells.ptcOn.toolCalls, 1);
  assert.equal(cells.ptcOn.traces.find(trace => trace.task === 'changed').reuseOpportunities, 0);
  assert.ok(cells.ptcOn.toolOutputBytes < cells.ptcOff.toolOutputBytes);
  assert.equal(cells.ptcOn.modelVisibleToolBytes, cells.ptcOff.modelVisibleToolBytes);
  assert.deepEqual(cells.ptcOn.usage, cells.ptcOff.usage);
  assert.ok(Math.abs(cells.ptcOn.hitRatio - 0.96) < 0.001);
  assert.ok(comparisons.uaoWithinNative.netSavings > 0);
  assert.equal(comparisons.uaoWithinPtc.netSavings, 0);
});

test('prefix guard rejects below break-even and synthetic costs preserve unknown billing', () => {
  const report = runPtc01();
  const gate = report.prefixRewrite;
  assert.equal(gate.half.worthwhile, false);
  assert.equal(gate.belowThreshold.worthwhile, false);
  assert.equal(gate.aboveThreshold.worthwhile, true);
  assert.equal(gate.firstProfitableTokens, 804);
  assert.equal(report.comparisons.uaoWithinPtc.dataSource, 'estimated');
  assert.equal(report.actualVendorSavings, 'UNKNOWN');
  assert.equal(report.actualHostLatency, 'UNKNOWN');
  for (const unit of ['search_call', 'image']) {
    assert.equal(report.reservedBillUnits[unit].unitPriceEvidence, 'UNKNOWN');
  }
});
