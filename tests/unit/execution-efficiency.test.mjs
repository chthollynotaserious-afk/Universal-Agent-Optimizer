import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ToolExecutionCache,
  ExecutionLoopDetector,
  ExecutionCheckpointStore,
} from '../../src/core/execution-efficiency.js';
import { runExecutionEfficiencyBenchmark } from '../benchmark/execution-efficiency-bench.mjs';

test('ToolExecutionCache defaults to off and never reuses in shadow mode', () => {
  const offCache = new ToolExecutionCache();
  assert.equal(offCache.mode, 'off');
  assert.equal(offCache.store({ workspaceId: 'w', toolName: 'fs_read', readOnly: true, result: 'abc' }).stored, false);
  assert.equal(offCache.lookup({ workspaceId: 'w', toolName: 'fs_read', readOnly: true }).hit, false);

  const shadowCache = new ToolExecutionCache({ mode: 'shadow' });
  shadowCache.store({ workspaceId: 'w', toolName: 'fs_read', args: { p: 'a' }, readOnly: true, resourceVersion: 'v1', result: 'abc' });
  const look = shadowCache.lookup({ workspaceId: 'w', toolName: 'fs_read', args: { p: 'a' }, readOnly: true, resourceVersion: 'v1' });
  assert.equal(look.hit, false);
  assert.equal(look.wouldHit, true);
  assert.equal(look.mode, 'shadow');
});

test('ToolExecutionCache enforces version, permission, TTL, side-effect, and workspace boundaries', () => {
  const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 1000 });
  cache.store({
    workspaceId: 'ws-1',
    toolName: 'fs_read',
    args: { path: 'file.txt' },
    resourcePath: 'file.txt',
    readOnly: true,
    permissionScope: 'role:dev',
    resourceVersion: { contentHash: 'h1' },
    result: 'hello world',
    now: 1000,
  });

  // Same version/permission/workspace within TTL -> hit
  assert.equal(
    cache.lookup({ workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 'h1' }, now: 1500 }).hit,
    true
  );
  // Content changed -> miss
  assert.equal(
    cache.lookup({ workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 'h2' }, now: 1500 }).hit,
    false
  );
  // Permission changed -> miss
  assert.equal(
    cache.lookup({ workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:guest', resourceVersion: { contentHash: 'h1' }, now: 1500 }).hit,
    false
  );
  // Workspace changed -> miss
  assert.equal(
    cache.lookup({ workspaceId: 'ws-2', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 'h1' }, now: 1500 }).hit,
    false
  );
  // Side-effect tool -> never cached/reused
  assert.equal(
    cache.store({ workspaceId: 'ws-1', toolName: 'write_file', readOnly: false, sideEffect: true, result: 'ok' }).stored,
    false
  );
  // TTL expired -> miss
  assert.equal(
    cache.lookup({ workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 'h1' }, now: 2500 }).reason,
    'ttl_expired'
  );
});

test('ExecutionLoopDetector detects oscillation and ExecutionCheckpointStore validates version/permission/TTL', () => {
  const det = new ExecutionLoopDetector({ mode: 'advisory', maxOscillationCycles: 2 });
  assert.equal(det.record({ sessionId: 's', toolName: 'A', args: { k: 1 }, stateVersion: '1' }).detected, false);
  assert.equal(det.record({ sessionId: 's', toolName: 'B', args: { k: 2 }, stateVersion: '1' }).detected, false);
  assert.equal(det.record({ sessionId: 's', toolName: 'A', args: { k: 1 }, stateVersion: '1' }).detected, false);
  const osc = det.record({ sessionId: 's', toolName: 'B', args: { k: 2 }, stateVersion: '1' });
  assert.equal(osc.detected, true);
  assert.equal(osc.kind, 'oscillation_loop');

  const cp = new ExecutionCheckpointStore({ mode: 'advisory', defaultTtlMs: 500 });
  cp.save({ workspaceId: 'ws-1', checkpointId: 'c1', evidence: { passed: true }, resourceVersion: 'v1', permissionScope: 'p1', now: 100 });
  assert.equal(cp.restore({ workspaceId: 'ws-1', checkpointId: 'c1', resourceVersion: 'v1', permissionScope: 'p1', now: 200 }).valid, true);
  assert.equal(cp.restore({ workspaceId: 'ws-1', checkpointId: 'c1', resourceVersion: 'v2', permissionScope: 'p1', now: 200 }).reason, 'version_mismatch');
  assert.equal(cp.restore({ workspaceId: 'ws-1', checkpointId: 'c1', resourceVersion: 'v1', permissionScope: 'p2', now: 200 }).reason, 'permission_mismatch');
  assert.equal(cp.restore({ workspaceId: 'ws-1', checkpointId: 'c1', resourceVersion: 'v1', permissionScope: 'p1', now: 900 }).reason, 'ttl_expired');
});

test('Offline Execution Efficiency benchmark runs all 7 scenarios with 0 false reuse and consistent results', async () => {
  const report = await runExecutionEfficiencyBenchmark();
  assert.equal(report.dataSourceMode, 'simulated');
  assert.equal(report.scenarios.length, 7);
  assert.equal(report.summary.falseReuseCount, 0);
  assert.equal(report.summary.allConsistent, true);
  assert.ok(report.summary.optimized.toolCalls < report.summary.baseline.toolCalls);
  assert.ok(report.summary.optimized.duplicateReads < report.summary.baseline.duplicateReads);
  assert.ok(report.summary.optimized.contextChars < report.summary.baseline.contextChars);
});
