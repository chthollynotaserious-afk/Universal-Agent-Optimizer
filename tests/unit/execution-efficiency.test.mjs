import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ToolExecutionCache,
  ExecutionLoopDetector,
  ExecutionCheckpointStore,
} from '../../src/core/execution-efficiency.js';
import { ToolResultRetentionStore, canReuse } from '../../src/core/tool-output-retention.js';
import { runExecutionEfficiencyBenchmark } from '../benchmark/execution-efficiency-bench.mjs';

test('ToolExecutionCache defaults to off, shadow never suggests reuse, advisory only suggests without skipping', () => {
  const offCache = new ToolExecutionCache();
  assert.equal(offCache.mode, 'off');
  assert.equal(offCache.store({ principalId: 'u1', workspaceId: 'w', toolName: 'fs_read', readOnly: true, permissionScope: 'r', resourceVersion: { contentHash: 'h1' }, result: 'abc' }).stored, false);
  assert.equal(offCache.lookup({ principalId: 'u1', workspaceId: 'w', toolName: 'fs_read', readOnly: true, permissionScope: 'r', resourceVersion: { contentHash: 'h1' } }).suggestedReuse, false);

  const shadowCache = new ToolExecutionCache({ mode: 'shadow' });
  shadowCache.store({ principalId: 'u1', workspaceId: 'w', toolName: 'fs_read', args: { p: 'a' }, readOnly: true, permissionScope: 'r', resourceVersion: { contentHash: 'h1' }, result: 'abc' });
  const lookShadow = shadowCache.lookup({ principalId: 'u1', workspaceId: 'w', toolName: 'fs_read', args: { p: 'a' }, readOnly: true, permissionScope: 'r', resourceVersion: { contentHash: 'h1' } });
  assert.equal(lookShadow.hit, false);
  assert.equal(lookShadow.suggestedReuse, false);
  assert.equal(lookShadow.wouldSuggestReuse, true);

  const advCache = new ToolExecutionCache({ mode: 'advisory' });
  advCache.store({ principalId: 'u1', workspaceId: 'w', toolName: 'fs_read', args: { p: 'a' }, readOnly: true, permissionScope: 'r', resourceVersion: { contentHash: 'h1' }, result: 'abc' });
  const lookAdv = advCache.lookup({ principalId: 'u1', workspaceId: 'w', toolName: 'fs_read', args: { p: 'a' }, readOnly: true, permissionScope: 'r', resourceVersion: { contentHash: 'h1' } });
  assert.equal(lookAdv.hit, false);
  assert.equal(lookAdv.suggestedReuse, true);
  assert.equal(lookAdv.advisoryOnly, true);
});

test('ToolExecutionCache rejects permission revocation, same mtime+size content change, missing validator/principal, and cross-principal', () => {
  const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 1000 });
  cache.store({
    principalId: 'alice',
    workspaceId: 'ws-1',
    toolName: 'fs_read',
    args: { path: 'file.txt' },
    resourcePath: 'file.txt',
    readOnly: true,
    permissionScope: 'role:dev',
    resourceVersion: { contentHash: 'h1', mtimeMs: 1000, size: 11 },
    result: 'hello world',
    now: 1000,
  });

  // Permission revoked -> rejected
  assert.equal(cache.lookup({ principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', permissionRevoked: true, resourceVersion: { contentHash: 'h1' }, now: 1500 }).reason, 'permission_revoked');
  // Cross-principal -> rejected
  assert.equal(cache.lookup({ principalId: 'bob', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 'h1' }, now: 1500 }).suggestedReuse, false);
  // Missing principal / validator -> rejected
  assert.equal(cache.lookup({ principalId: null, workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 'h1' }, now: 1500 }).suggestedReuse, false);
  assert.equal(cache.lookup({ principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: null, now: 1500 }).suggestedReuse, false);
  // mtime+size without contentHash -> possibly_unchanged, rejected
  const mtimeOnly = cache.lookup({ principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { mtimeMs: 1000, size: 11 }, now: 1500 });
  assert.equal(mtimeOnly.suggestedReuse, false);
  assert.equal(mtimeOnly.classification, 'possibly_unchanged');
  // Same mtime+size, different contentHash -> rejected
  assert.equal(cache.lookup({ principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 'h2', mtimeMs: 1000, size: 11 }, now: 1500 }).suggestedReuse, false);
  // TTL expired -> rejected
  assert.equal(cache.lookup({ principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'file.txt' }, readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 'h1', mtimeMs: 1000, size: 11 }, now: 2500 }).reason, 'ttl_expired');
});

test('tool-output-retention canReuse enforces strict fail-closed rules and cp -p counterexamples', () => {
  const store = new ToolResultRetentionStore({ maxInlineChars: 10 });
  const retained = store.retain({
    toolName: 'fs_read',
    rawOutput: '0123456789abcdef',
    version_key: 'mtime+size:1000:16',
    freshness_class: 'validatable',
    scope: { principalId: 'alice', workspaceId: 'ws-1', permissionScope: 'role:dev', toolName: 'fs_read', resource: 'fixture.txt' },
  });
  const entry = store.entries.get(retained.refId);
  const principal = { principalId: 'alice', workspaceId: 'ws-1', permissionScope: 'role:dev' };
  const validator = { version_key: 'mtime+size:1000:16', toolName: 'fs_read', resource: 'fixture.txt', permissionGranted: true };

  assert.equal(canReuse(entry, { ...validator, contentSha256: entry.sha256 }, principal).reusable, true);
  assert.equal(canReuse(entry, validator, principal).classification, 'possibly_unchanged');
  assert.equal(canReuse(entry, { ...validator, contentSha256: 'different' }, principal).reason, 'content_changed_same_mtime_size');
  assert.equal(canReuse(entry, { ...validator, contentSha256: entry.sha256, permissionRevoked: true }, principal).reason, 'permission_revoked_or_mismatch');
  assert.equal(canReuse(entry, { ...validator, contentSha256: entry.sha256 }, { ...principal, principalId: 'bob' }).reason, 'cross_principal_forbidden');
  assert.equal(canReuse(entry, null, principal).reason, 'missing_required_context_or_validator');
  assert.equal(canReuse({ ...entry, freshness_class: 'side_effect' }, validator, principal).reason, 'side_effect_forbidden');
  assert.equal(canReuse({ ...entry, freshness_class: 'unregistered' }, validator, principal).reason, 'unknown_freshness');
  assert.equal(canReuse(entry, { ...validator, permissionGranted: undefined }, principal).reason, 'permission_revoked_or_mismatch');
  assert.equal(canReuse(entry, { ...validator, resource: undefined }, principal).reason, 'missing_required_context_or_validator');
  assert.equal(canReuse(entry, { ...validator, resource: 'other.txt' }, principal).reason, 'resource_mismatch');
});

test('ExecutionLoopDetector and ExecutionCheckpointStore enforce safety boundaries', () => {
  const det = new ExecutionLoopDetector({ mode: 'advisory', maxOscillationCycles: 2 });
  assert.equal(det.record({ sessionId: 's', toolName: 'A', args: { k: 1 }, stateVersion: '1' }).detected, false);
  assert.equal(det.record({ sessionId: 's', toolName: 'B', args: { k: 2 }, stateVersion: '1' }).detected, false);
  assert.equal(det.record({ sessionId: 's', toolName: 'A', args: { k: 1 }, stateVersion: '1' }).detected, false);
  const osc = det.record({ sessionId: 's', toolName: 'B', args: { k: 2 }, stateVersion: '1' });
  assert.equal(osc.detected, true);
  assert.equal(osc.kind, 'oscillation_loop');

  const cp = new ExecutionCheckpointStore({ mode: 'advisory', defaultTtlMs: 500 });
  cp.save({ principalId: 'u1', workspaceId: 'ws-1', checkpointId: 'c1', evidence: { passed: true }, resourceVersion: { contentHash: 'v1' }, permissionScope: 'p1', now: 100 });
  assert.equal(cp.restore({ principalId: 'u1', workspaceId: 'ws-1', checkpointId: 'c1', resourceVersion: { contentHash: 'v1' }, permissionScope: 'p1', now: 200 }).valid, true);
  assert.equal(cp.restore({ principalId: 'u1', workspaceId: 'ws-1', checkpointId: 'c1', resourceVersion: { contentHash: 'v1' }, permissionScope: 'p1', permissionRevoked: true, now: 200 }).reason, 'permission_revoked');
  assert.equal(cp.restore({ principalId: 'u2', workspaceId: 'ws-1', checkpointId: 'c1', resourceVersion: { contentHash: 'v1' }, permissionScope: 'p1', now: 200 }).reason, 'not_found');
  assert.equal(cp.restore({ principalId: 'u1', workspaceId: 'ws-1', checkpointId: 'c1', resourceVersion: { contentHash: 'v1' }, permissionScope: 'p1', now: 900 }).reason, 'ttl_expired');
});

test('Offline Execution Efficiency benchmark marks synthetic upper bound only and passes all safety counterexamples', async () => {
  const report = await runExecutionEfficiencyBenchmark();
  assert.equal(report.dataSourceMode, 'simulated');
  assert.equal(report.evidenceScope, 'synthetic_opportunity_upper_bound_only');
  assert.equal(report.actualSavingsClaimed, false);
  assert.equal(report.deferredOrNotRun.EE1_real_trace_measurement, 'NOT RUN (assigned to Codex)');
  assert.equal(report.deferredOrNotRun.EE3_evidence_refs, 'DEFERRED');
  assert.equal(report.summary.falseReuseCount, 0);
  assert.equal(report.summary.allInvalidationSafetyPassed, true);
  assert.equal(report.summary.taskQualityStatus, 'UNVERIFIED_OFFLINE');
  assert.ok(report.summary.totalToolObservationTokens > 0);
});
