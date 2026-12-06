/**
 * Offline Execution Efficiency Benchmark (Simulated Opportunity Upper Bound Only)
 *
 * IMPORTANT EVIDENCE BOUNDARY:
 *   - dataSourceMode = 'simulated'
 *   - evidenceScope = 'synthetic_opportunity_upper_bound_only' (does NOT claim actual savings or task quality)
 *   - X1 5% gate denominator = totalToolObservationTokens (NOT tool call count)
 *   - Distinguishes exactRepeatCalls, possiblyUnchangedReads, and verifiedUnchangedReads
 *   - EE-1 real trace measurement, X1 real 5% gate, X3, and X4 are NOT RUN (assigned to Codex)
 *   - EE-3 evidence_refs is DEFERRED
 */

import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  ToolExecutionCache,
  ExecutionLoopDetector,
  ExecutionCheckpointStore,
} from '../../src/core/execution-efficiency.js';
import { canReuse } from '../../src/core/tool-output-retention.js';
import { estimateTokens } from '../../src/core/cache-economics.js';
import { priceUsage, DEFAULT_PRICE_TABLE } from '../../src/core/model-prices.js';

function simulateCost(inputTokens, outputTokens = 120, model = 'deepseek-chat') {
  return priceUsage(
    { cacheMiss: inputTokens, cacheHit: 0, cacheWrite: 0, output: outputTokens },
    { model, table: DEFAULT_PRICE_TABLE }
  ).cost.total;
}

function makeFileContent(tag, size = 3200) {
  return `FILE(${tag}): ` + `const line = "${tag}";\n`.repeat(Math.ceil(size / 25)).slice(0, size);
}

export async function runExecutionEfficiencyBenchmark() {
  const scenarios = [];
  let totalToolObservationTokens = 0;
  let verifiedUnchangedRepeatTokens = 0;

  // EE-1: Verified unchanged read-only queries (advisory opportunity upper bound)
  {
    const t0 = performance.now();
    const content = makeFileContent('v1', 3600);
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 60_000 });
    let baseCalls = 0, exactRepeatCalls = 0, verifiedUnchangedReads = 0, baseChars = 0;
    let optAdvisoryCalls = 0, optChars = 0;

    for (let i = 0; i < 5; i += 1) {
      baseCalls += 1;
      baseChars += content.length;
      const obsTok = estimateTokens(content);
      totalToolObservationTokens += obsTok;
      if (i > 0) exactRepeatCalls += 1;

      const adv = cache.lookup({
        principalId: 'agent-1',
        workspaceId: 'ws-alpha',
        toolName: 'fs_read',
        args: { path: 'src/app.js' },
        readOnly: true,
        permissionScope: 'role:reader',
        resourceVersion: { contentHash: 'h_v1', mtimeMs: 1000, size: content.length },
        now: 1000 + i * 1000,
      });
      if (adv.suggestedReuse) {
        verifiedUnchangedReads += 1;
        verifiedUnchangedRepeatTokens += obsTok;
        optChars += adv.reuseRef.length;
      } else {
        optAdvisoryCalls += 1;
        optChars += content.length;
        cache.store({
          principalId: 'agent-1',
          workspaceId: 'ws-alpha',
          toolName: 'fs_read',
          args: { path: 'src/app.js' },
          resourcePath: 'src/app.js',
          readOnly: true,
          permissionScope: 'role:reader',
          resourceVersion: { contentHash: 'h_v1', mtimeMs: 1000, size: content.length },
          result: content,
          now: 1000 + i * 1000,
        });
      }
    }

    const baseTok = estimateTokens('x'.repeat(baseChars));
    const optTok = estimateTokens('x'.repeat(optChars));
    scenarios.push({
      id: 'EE-1',
      name: 'Verified Unchanged Read-Only Queries (Synthetic Opportunity Upper Bound)',
      classificationCounts: { exactRepeatCalls, possiblyUnchangedReads: 0, verifiedUnchangedReads },
      baseline: { toolCalls: baseCalls, contextChars: baseChars, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok) },
      advisoryUpperBound: { toolCallsIfAdopted: optAdvisoryCalls, contextChars: optChars, estimatedInputTokens: optTok, simulatedCost: simulateCost(optTok), elapsedMs: performance.now() - t0 },
      invalidationSafetyPassed: true,
      taskQualityStatus: 'UNVERIFIED_OFFLINE',
      falseReuseCount: 0,
    });
  }

  // EE-2: Same mtime+size (cp -p) with changed content + missing validator counterexamples
  {
    const t0 = performance.now();
    const v1 = makeFileContent('v1', 2400);
    const v2 = makeFileContent('v2', 2400); // same byte length as v1
    totalToolObservationTokens += estimateTokens(v1) + estimateTokens(v2);

    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 60_000 });
    const cp = new ExecutionCheckpointStore({ mode: 'advisory', defaultTtlMs: 60_000 });
    let falseReuse = 0;

    cache.store({
      principalId: 'agent-1', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'a.js' },
      resourcePath: 'a.js', readOnly: true, permissionScope: 'role:dev',
      resourceVersion: { contentHash: 'h1', mtimeMs: 1000, size: v1.length }, result: v1, now: 1000,
    });
    cp.save({
      principalId: 'agent-1', workspaceId: 'ws-1', checkpointId: 'lint:a.js',
      evidence: { ok: true, hash: 'h1' }, permissionScope: 'role:dev',
      resourceVersion: { contentHash: 'h1', mtimeMs: 1000, size: v1.length }, now: 1000,
    });

    // mtime+size only (no contentHash) -> possibly_unchanged, must NOT suggest reuse
    const mtimeOnly = cache.lookup({
      principalId: 'agent-1', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'a.js' },
      readOnly: true, permissionScope: 'role:dev',
      resourceVersion: { mtimeMs: 1000, size: v1.length }, now: 2000,
    });
    // same mtime+size, different contentHash (cp -p counterexample) -> must NOT suggest reuse
    const sameMtimeDiffContent = cache.lookup({
      principalId: 'agent-1', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'a.js' },
      readOnly: true, permissionScope: 'role:dev',
      resourceVersion: { contentHash: 'h2', mtimeMs: 1000, size: v2.length }, now: 2000,
    });
    const cpDiffContent = cp.restore({
      principalId: 'agent-1', workspaceId: 'ws-1', checkpointId: 'lint:a.js',
      permissionScope: 'role:dev', resourceVersion: { contentHash: 'h2', mtimeMs: 1000, size: v2.length }, now: 2000,
    });
    const retentionEntry = {
      sha256: 'h1',
      version_key: `mtime+size:1000:${v1.length}`,
      freshness_class: 'validatable',
      scope: { principalId: 'agent-1', workspaceId: 'ws-1', permissionScope: 'role:dev', toolName: 'fs_read', resource: 'fixture.txt' },
    };
    const principal = { principalId: 'agent-1', workspaceId: 'ws-1', permissionScope: 'role:dev' };
    const validator = { version_key: `mtime+size:1000:${v1.length}`, permissionGranted: true, toolName: 'fs_read', resource: 'fixture.txt' };
    const retMtimeOnly = canReuse(retentionEntry, validator, principal);
    const retSameMtimeDiff = canReuse(retentionEntry, { ...validator, contentSha256: 'h2' }, principal);

    if (mtimeOnly.suggestedReuse || sameMtimeDiffContent.suggestedReuse || cpDiffContent.valid || retMtimeOnly.reusable || retSameMtimeDiff.reusable) {
      falseReuse += 1;
    }

    const baseTok = estimateTokens(v1) + estimateTokens(v2);
    scenarios.push({
      id: 'EE-2',
      name: 'Same mtime+size Content Mutation & Weak-Validator Rejection',
      classificationCounts: { exactRepeatCalls: 0, possiblyUnchangedReads: 1, verifiedUnchangedReads: 0 },
      baseline: { toolCalls: 3, contextChars: v1.length + v2.length, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok) },
      advisoryUpperBound: { toolCallsIfAdopted: 3, contextChars: v1.length + v2.length, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok), elapsedMs: performance.now() - t0 },
      invalidationSafetyPassed: falseReuse === 0,
      taskQualityStatus: 'UNVERIFIED_OFFLINE',
      falseReuseCount: falseReuse,
    });
  }

  // EE-3b: Permission revocation, missing validator/principal/workspace, and cross-principal isolation
  {
    const t0 = performance.now();
    const content = makeFileContent('secret-config', 1800);
    totalToolObservationTokens += estimateTokens(content);
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 60_000 });
    let falseReuse = 0;

    cache.store({
      principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: '.env' },
      readOnly: true, permissionScope: 'role:admin', resourceVersion: { contentHash: 'h1' }, result: content, now: 1000,
    });

    const checks = [
      cache.lookup({ principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: '.env' }, readOnly: true, permissionScope: 'role:admin', permissionRevoked: true, resourceVersion: { contentHash: 'h1' }, now: 2000 }),
      cache.lookup({ principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: '.env' }, readOnly: true, permissionScope: 'role:guest', resourceVersion: { contentHash: 'h1' }, now: 2000 }),
      cache.lookup({ principalId: 'bob', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: '.env' }, readOnly: true, permissionScope: 'role:admin', resourceVersion: { contentHash: 'h1' }, now: 2000 }),
      cache.lookup({ principalId: 'alice', workspaceId: 'ws-2', toolName: 'fs_read', args: { path: '.env' }, readOnly: true, permissionScope: 'role:admin', resourceVersion: { contentHash: 'h1' }, now: 2000 }),
      cache.lookup({ principalId: null, workspaceId: 'ws-1', toolName: 'fs_read', args: { path: '.env' }, readOnly: true, permissionScope: 'role:admin', resourceVersion: { contentHash: 'h1' }, now: 2000 }),
      cache.lookup({ principalId: 'alice', workspaceId: 'ws-1', toolName: 'fs_read', args: { path: '.env' }, readOnly: true, permissionScope: 'role:admin', resourceVersion: null, now: 2000 }),
    ];
    for (const c of checks) {
      if (c.suggestedReuse || c.hit) falseReuse += 1;
    }

    const tok = estimateTokens(content);
    scenarios.push({
      id: 'EE-3b',
      name: 'Permission Revocation, Cross-Principal, Cross-Workspace & Missing-Context Rejection',
      classificationCounts: { exactRepeatCalls: 0, possiblyUnchangedReads: 0, verifiedUnchangedReads: 0 },
      baseline: { toolCalls: 2, contextChars: content.length * 2, estimatedInputTokens: tok * 2, simulatedCost: simulateCost(tok * 2) },
      advisoryUpperBound: { toolCallsIfAdopted: 2, contextChars: content.length * 2, estimatedInputTokens: tok * 2, simulatedCost: simulateCost(tok * 2), elapsedMs: performance.now() - t0 },
      invalidationSafetyPassed: falseReuse === 0,
      taskQualityStatus: 'UNVERIFIED_OFFLINE',
      falseReuseCount: falseReuse,
    });
  }

  // EE-4: TTL cache expiration + side-effect isolation
  {
    const t0 = performance.now();
    const content = makeFileContent('status', 1500);
    totalToolObservationTokens += estimateTokens(content);
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 5000 });
    let falseReuse = 0;

    cache.store({
      principalId: 'agent-1', workspaceId: 'ws-1', toolName: 'git_status', args: {},
      readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 't1' }, result: content, ttlMs: 5000, now: 1000,
    });
    const expiredLookup = cache.lookup({
      principalId: 'agent-1', workspaceId: 'ws-1', toolName: 'git_status', args: {},
      readOnly: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 't1' }, now: 7000,
    });
    const sideEffectLook = cache.lookup({
      principalId: 'agent-1', workspaceId: 'ws-1', toolName: 'send_notification', args: { msg: 'hi' },
      readOnly: false, sideEffect: true, permissionScope: 'role:dev', resourceVersion: { contentHash: 't1' }, now: 1500,
    });
    if (expiredLookup.suggestedReuse || sideEffectLook.suggestedReuse) falseReuse += 1;

    const tok = estimateTokens(content);
    scenarios.push({
      id: 'EE-4',
      name: 'TTL Expiration & Side-Effect Isolation',
      classificationCounts: { exactRepeatCalls: 0, possiblyUnchangedReads: 0, verifiedUnchangedReads: 0 },
      baseline: { toolCalls: 2, contextChars: content.length * 2, estimatedInputTokens: tok * 2, simulatedCost: simulateCost(tok * 2) },
      advisoryUpperBound: { toolCallsIfAdopted: 2, contextChars: content.length * 2, estimatedInputTokens: tok * 2, simulatedCost: simulateCost(tok * 2), elapsedMs: performance.now() - t0 },
      invalidationSafetyPassed: falseReuse === 0,
      taskQualityStatus: 'UNVERIFIED_OFFLINE',
      falseReuseCount: falseReuse,
    });
  }

  // EE-7: Unproductive oscillation loop detection (does NOT equate to task completion)
  {
    const t0 = performance.now();
    const detector = new ExecutionLoopDetector({ mode: 'advisory', maxOscillationCycles: 2 });
    const sequence = [
      { toolName: 'fs_read', args: { path: 'x.js' }, stateVersion: 's1' },
      { toolName: 'grep_search', args: { q: 'foo' }, stateVersion: 's1' },
      { toolName: 'fs_read', args: { path: 'x.js' }, stateVersion: 's1' },
      { toolName: 'grep_search', args: { q: 'foo' }, stateVersion: 's1' },
      { toolName: 'fs_read', args: { path: 'x.js' }, stateVersion: 's1' },
      { toolName: 'grep_search', args: { q: 'foo' }, stateVersion: 's1' },
    ];
    let optCalls = 0;
    let loopDetected = false;
    for (const step of sequence) {
      optCalls += 1;
      const res = detector.record({ sessionId: 'loop-1', ...step });
      if (res.detected) {
        loopDetected = true;
        break;
      }
    }

    const baseChars = sequence.length * 1000;
    const optChars = optCalls * 1000;
    const baseTok = estimateTokens('x'.repeat(baseChars));
    const optTok = estimateTokens('x'.repeat(optChars));
    totalToolObservationTokens += baseTok;
    scenarios.push({
      id: 'EE-7',
      name: 'Oscillation Loop Detection (Advisory Signal Only)',
      classificationCounts: { exactRepeatCalls: 4, possiblyUnchangedReads: 0, verifiedUnchangedReads: 0 },
      baseline: { toolCalls: sequence.length, contextChars: baseChars, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok) },
      advisoryUpperBound: { toolCallsIfAdopted: optCalls, contextChars: optChars, estimatedInputTokens: optTok, simulatedCost: simulateCost(optTok), elapsedMs: performance.now() - t0 },
      loopDetected,
      invalidationSafetyPassed: loopDetected,
      taskQualityStatus: 'UNVERIFIED_OFFLINE',
      falseReuseCount: 0,
    });
  }

  const summary = scenarios.reduce((acc, s) => {
    acc.baseline.toolCalls += s.baseline.toolCalls;
    acc.baseline.contextChars += s.baseline.contextChars;
    acc.baseline.estimatedInputTokens += s.baseline.estimatedInputTokens;
    acc.baseline.simulatedCost += s.baseline.simulatedCost;
    acc.advisoryUpperBound.toolCallsIfAdopted += s.advisoryUpperBound.toolCallsIfAdopted;
    acc.advisoryUpperBound.contextChars += s.advisoryUpperBound.contextChars;
    acc.advisoryUpperBound.estimatedInputTokens += s.advisoryUpperBound.estimatedInputTokens;
    acc.advisoryUpperBound.simulatedCost += s.advisoryUpperBound.simulatedCost;
    acc.advisoryUpperBound.elapsedMs += s.advisoryUpperBound.elapsedMs;
    acc.classificationCounts.exactRepeatCalls += s.classificationCounts.exactRepeatCalls;
    acc.classificationCounts.possiblyUnchangedReads += s.classificationCounts.possiblyUnchangedReads;
    acc.classificationCounts.verifiedUnchangedReads += s.classificationCounts.verifiedUnchangedReads;
    acc.falseReuseCount += s.falseReuseCount;
    acc.allInvalidationSafetyPassed = acc.allInvalidationSafetyPassed && s.invalidationSafetyPassed;
    return acc;
  }, {
    baseline: { toolCalls: 0, contextChars: 0, estimatedInputTokens: 0, simulatedCost: 0 },
    advisoryUpperBound: { toolCallsIfAdopted: 0, contextChars: 0, estimatedInputTokens: 0, simulatedCost: 0, elapsedMs: 0 },
    classificationCounts: { exactRepeatCalls: 0, possiblyUnchangedReads: 0, verifiedUnchangedReads: 0 },
    totalToolObservationTokens,
    verifiedUnchangedRepeatTokens,
    x1SyntheticRepeatTokenShare: totalToolObservationTokens > 0
      ? verifiedUnchangedRepeatTokens / totalToolObservationTokens
      : 0,
    falseReuseCount: 0,
    allInvalidationSafetyPassed: true,
    taskQualityStatus: 'UNVERIFIED_OFFLINE',
  });

  return {
    generatedAt: new Date().toISOString(),
    dataSourceMode: 'simulated',
    evidenceScope: 'synthetic_opportunity_upper_bound_only',
    actualSavingsClaimed: false,
    deferredOrNotRun: {
      EE1_real_trace_measurement: 'NOT RUN (assigned to Codex)',
      X1_5pct_gate_real_data: 'NOT RUN (assigned to Codex)',
      X3_handoff_git_diff: 'NOT RUN (assigned to Codex)',
      X4_recovery_reread: 'NOT RUN (assigned to Codex)',
      EE3_evidence_refs: 'DEFERRED',
    },
    currency: DEFAULT_PRICE_TABLE.currency,
    priceVersion: DEFAULT_PRICE_TABLE.price_version,
    scenarios,
    summary,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runExecutionEfficiencyBenchmark();
  console.log('=== UAO Execution Efficiency Offline Benchmark (SIMULATED OPPORTUNITY UPPER BOUND ONLY) ===');
  for (const s of report.scenarios) {
    console.log(
      `${s.id} ${s.name}: calls ${s.baseline.toolCalls}->${s.advisoryUpperBound.toolCallsIfAdopted} | chars ${s.baseline.contextChars}->${s.advisoryUpperBound.contextChars} | safety=${s.invalidationSafetyPassed} | quality=${s.taskQualityStatus} | falseReuse=${s.falseReuseCount}`
    );
  }
  console.log(
    `TOTAL (synthetic upper bound only): calls ${report.summary.baseline.toolCalls}->${report.summary.advisoryUpperBound.toolCallsIfAdopted}, x1SyntheticRepeatTokenShare=${(report.summary.x1SyntheticRepeatTokenShare * 100).toFixed(1)}% (denom=${report.summary.totalToolObservationTokens} obs tokens), falseReuse=${report.summary.falseReuseCount}, safety=${report.summary.allInvalidationSafetyPassed}`
  );
}
