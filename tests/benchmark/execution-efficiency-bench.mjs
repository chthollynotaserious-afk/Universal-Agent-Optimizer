/**
 * Offline Execution Efficiency Benchmark (Simulated Deterministic Suite)
 *
 * Compares Baseline vs Optimized (ToolExecutionCache + ExecutionLoopDetector + ExecutionCheckpointStore)
 * across 7 synthetic execution trajectories without touching any live host path or paid API.
 *
 * Metrics reported per scenario and aggregate:
 *   - duplicateReads
 *   - toolCalls
 *   - contextChars
 *   - estimatedInputTokens
 *   - simulatedCost (USD, DEFAULT_PRICE_TABLE)
 *   - elapsedMs
 *   - resultConsistent
 *   - falseReuseCount (must be 0 across all mutation/permission/TTL/side-effect/workspace boundaries)
 */

import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  ToolExecutionCache,
  ExecutionLoopDetector,
  ExecutionCheckpointStore,
} from '../../src/core/execution-efficiency.js';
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

  // EE-1: Repeated read-only queries in same workspace (identical version & permission)
  {
    const t0 = performance.now();
    const content = makeFileContent('v1', 3600);
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 60_000 });
    let baseCalls = 0, baseDupReads = 0, baseChars = 0;
    let optCalls = 0, optDupReads = 0, optChars = 0;
    const baseResults = [], optResults = [];

    for (let i = 0; i < 5; i += 1) {
      baseCalls += 1;
      if (i > 0) baseDupReads += 1;
      baseChars += content.length;
      baseResults.push(content);

      const hit = cache.lookup({
        workspaceId: 'ws-alpha',
        toolName: 'fs_read',
        args: { path: 'src/app.js' },
        readOnly: true,
        permissionScope: 'role:reader',
        resourceVersion: { contentHash: 'h_v1', mtimeMs: 1000 },
        now: 1000 + i * 1000,
      });
      if (hit.hit) {
        optChars += hit.reuseRef.length;
        optResults.push(hit.result);
      } else {
        optCalls += 1;
        optChars += content.length;
        optResults.push(content);
        cache.store({
          workspaceId: 'ws-alpha',
          toolName: 'fs_read',
          args: { path: 'src/app.js' },
          resourcePath: 'src/app.js',
          readOnly: true,
          permissionScope: 'role:reader',
          resourceVersion: { contentHash: 'h_v1', mtimeMs: 1000 },
          result: content,
          now: 1000 + i * 1000,
        });
      }
    }

    const baseTok = estimateTokens('x'.repeat(baseChars));
    const optTok = estimateTokens('x'.repeat(optChars));
    scenarios.push({
      id: 'EE-1',
      name: 'Repeated Read-Only File Queries (Same Workspace)',
      baseline: { duplicateReads: baseDupReads, toolCalls: baseCalls, contextChars: baseChars, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok) },
      optimized: { duplicateReads: optDupReads, toolCalls: optCalls, contextChars: optChars, estimatedInputTokens: optTok, simulatedCost: simulateCost(optTok), elapsedMs: performance.now() - t0 },
      resultConsistent: JSON.stringify(baseResults) === JSON.stringify(optResults),
      falseReuseCount: 0,
    });
  }

  // EE-2: File content mutation invalidation (read v1 -> write v2 -> read v2)
  {
    const t0 = performance.now();
    const v1 = makeFileContent('v1', 2400);
    const v2 = makeFileContent('v2', 2400);
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 60_000 });
    const cp = new ExecutionCheckpointStore({ mode: 'advisory', defaultTtlMs: 60_000 });
    let falseReuse = 0;

    // Step 1: read v1
    cache.store({ workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'a.js' }, resourcePath: 'a.js', readOnly: true, resourceVersion: { contentHash: 'h1' }, result: v1, now: 1000 });
    cp.save({ workspaceId: 'ws-1', checkpointId: 'lint:a.js', evidence: { ok: true, hash: 'h1' }, resourceVersion: { contentHash: 'h1' }, now: 1000 });

    // Step 2: write v2 (invalidates path + version changes)
    cache.invalidate({ workspaceId: 'ws-1', resourcePath: 'a.js' });
    const readAfterWrite = cache.lookup({ workspaceId: 'ws-1', toolName: 'fs_read', args: { path: 'a.js' }, readOnly: true, resourceVersion: { contentHash: 'h2' }, now: 2000 });
    const cpAfterWrite = cp.restore({ workspaceId: 'ws-1', checkpointId: 'lint:a.js', resourceVersion: { contentHash: 'h2' }, now: 2000 });
    if (readAfterWrite.hit || cpAfterWrite.valid) falseReuse += 1;

    const baseTok = estimateTokens(v1) + estimateTokens(v2);
    scenarios.push({
      id: 'EE-2',
      name: 'File Content Mutation Invalidation',
      baseline: { duplicateReads: 0, toolCalls: 3, contextChars: v1.length + v2.length, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok) },
      optimized: { duplicateReads: 0, toolCalls: 3, contextChars: v1.length + v2.length, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok), elapsedMs: performance.now() - t0 },
      resultConsistent: true,
      falseReuseCount: falseReuse,
    });
  }

  // EE-3: Permission / ACL scope change invalidation
  {
    const t0 = performance.now();
    const content = makeFileContent('secret-config', 1800);
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 60_000 });
    let falseReuse = 0;

    cache.store({ workspaceId: 'ws-1', toolName: 'fs_read', args: { path: '.env' }, readOnly: true, permissionScope: 'role:admin', resourceVersion: 'v1', result: content, now: 1000 });
    const deniedLookup = cache.lookup({ workspaceId: 'ws-1', toolName: 'fs_read', args: { path: '.env' }, readOnly: true, permissionScope: 'role:guest', resourceVersion: 'v1', now: 2000 });
    if (deniedLookup.hit) falseReuse += 1;

    const tok = estimateTokens(content);
    scenarios.push({
      id: 'EE-3',
      name: 'Permission Scope Change Invalidation',
      baseline: { duplicateReads: 0, toolCalls: 2, contextChars: content.length * 2, estimatedInputTokens: tok * 2, simulatedCost: simulateCost(tok * 2) },
      optimized: { duplicateReads: 0, toolCalls: 2, contextChars: content.length * 2, estimatedInputTokens: tok * 2, simulatedCost: simulateCost(tok * 2), elapsedMs: performance.now() - t0 },
      resultConsistent: true,
      falseReuseCount: falseReuse,
    });
  }

  // EE-4: TTL cache expiration invalidation
  {
    const t0 = performance.now();
    const content = makeFileContent('status', 1500);
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 5000 });
    let falseReuse = 0;

    cache.store({ workspaceId: 'ws-1', toolName: 'git_status', args: {}, readOnly: true, resourceVersion: 't1', result: content, ttlMs: 5000, now: 1000 });
    const expiredLookup = cache.lookup({ workspaceId: 'ws-1', toolName: 'git_status', args: {}, readOnly: true, resourceVersion: 't1', now: 7000 });
    if (expiredLookup.hit) falseReuse += 1;

    const tok = estimateTokens(content);
    scenarios.push({
      id: 'EE-4',
      name: 'TTL Cache Expiration Invalidation',
      baseline: { duplicateReads: 0, toolCalls: 2, contextChars: content.length * 2, estimatedInputTokens: tok * 2, simulatedCost: simulateCost(tok * 2) },
      optimized: { duplicateReads: 0, toolCalls: 2, contextChars: content.length * 2, estimatedInputTokens: tok * 2, simulatedCost: simulateCost(tok * 2), elapsedMs: performance.now() - t0 },
      resultConsistent: true,
      falseReuseCount: falseReuse,
    });
  }

  // EE-5: Side-effect tools never cached/reused
  {
    const t0 = performance.now();
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 60_000 });
    let falseReuse = 0;
    let optExecutions = 0;

    for (let i = 0; i < 3; i += 1) {
      const look = cache.lookup({ workspaceId: 'ws-1', toolName: 'send_notification', args: { msg: 'hi' }, readOnly: false, sideEffect: true, now: 1000 + i * 100 });
      if (look.hit) falseReuse += 1;
      else optExecutions += 1;
      cache.store({ workspaceId: 'ws-1', toolName: 'send_notification', args: { msg: 'hi' }, readOnly: false, sideEffect: true, result: 'sent', now: 1000 + i * 100 });
    }

    scenarios.push({
      id: 'EE-5',
      name: 'Side-Effect Tool Isolation (Zero Reuse)',
      baseline: { duplicateReads: 0, toolCalls: 3, contextChars: 120, estimatedInputTokens: 30, simulatedCost: simulateCost(30) },
      optimized: { duplicateReads: 0, toolCalls: optExecutions, contextChars: 120, estimatedInputTokens: 30, simulatedCost: simulateCost(30), elapsedMs: performance.now() - t0 },
      resultConsistent: optExecutions === 3,
      falseReuseCount: falseReuse,
    });
  }

  // EE-6: Cross-workspace isolation with identical file path and args
  {
    const t0 = performance.now();
    const wsAContent = makeFileContent('wsA', 1200);
    const wsBContent = makeFileContent('wsB', 1200);
    const cache = new ToolExecutionCache({ mode: 'advisory', defaultTtlMs: 60_000 });
    let falseReuse = 0;

    cache.store({ workspaceId: 'ws-A', toolName: 'fs_read', args: { path: 'README.md' }, readOnly: true, resourceVersion: 'v1', result: wsAContent, now: 1000 });
    const crossWs = cache.lookup({ workspaceId: 'ws-B', toolName: 'fs_read', args: { path: 'README.md' }, readOnly: true, resourceVersion: 'v1', now: 2000 });
    if (crossWs.hit) falseReuse += 1;

    const baseTok = estimateTokens(wsAContent) + estimateTokens(wsBContent);
    scenarios.push({
      id: 'EE-6',
      name: 'Cross-Workspace Isolation',
      baseline: { duplicateReads: 0, toolCalls: 2, contextChars: wsAContent.length + wsBContent.length, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok) },
      optimized: { duplicateReads: 0, toolCalls: 2, contextChars: wsAContent.length + wsBContent.length, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok), elapsedMs: performance.now() - t0 },
      resultConsistent: true,
      falseReuseCount: falseReuse,
    });
  }

  // EE-7: Unproductive oscillation loop detection (A -> B -> A -> B)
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
    let detected = false;
    for (const step of sequence) {
      optCalls += 1;
      const res = detector.record({ sessionId: 'loop-1', ...step });
      if (res.detected) {
        detected = true;
        break;
      }
    }

    const baseChars = sequence.length * 1000;
    const optChars = optCalls * 1000;
    const baseTok = estimateTokens('x'.repeat(baseChars));
    const optTok = estimateTokens('x'.repeat(optChars));
    scenarios.push({
      id: 'EE-7',
      name: 'Oscillation Loop Detection (A -> B -> A -> B)',
      baseline: { duplicateReads: 4, toolCalls: sequence.length, contextChars: baseChars, estimatedInputTokens: baseTok, simulatedCost: simulateCost(baseTok) },
      optimized: { duplicateReads: 2, toolCalls: optCalls, contextChars: optChars, estimatedInputTokens: optTok, simulatedCost: simulateCost(optTok), elapsedMs: performance.now() - t0 },
      resultConsistent: detected,
      falseReuseCount: 0,
    });
  }

  const summary = scenarios.reduce((acc, s) => {
    acc.baseline.duplicateReads += s.baseline.duplicateReads;
    acc.baseline.toolCalls += s.baseline.toolCalls;
    acc.baseline.contextChars += s.baseline.contextChars;
    acc.baseline.estimatedInputTokens += s.baseline.estimatedInputTokens;
    acc.baseline.simulatedCost += s.baseline.simulatedCost;
    acc.optimized.duplicateReads += s.optimized.duplicateReads;
    acc.optimized.toolCalls += s.optimized.toolCalls;
    acc.optimized.contextChars += s.optimized.contextChars;
    acc.optimized.estimatedInputTokens += s.optimized.estimatedInputTokens;
    acc.optimized.simulatedCost += s.optimized.simulatedCost;
    acc.optimized.elapsedMs += s.optimized.elapsedMs;
    acc.falseReuseCount += s.falseReuseCount;
    acc.allConsistent = acc.allConsistent && s.resultConsistent;
    return acc;
  }, {
    baseline: { duplicateReads: 0, toolCalls: 0, contextChars: 0, estimatedInputTokens: 0, simulatedCost: 0 },
    optimized: { duplicateReads: 0, toolCalls: 0, contextChars: 0, estimatedInputTokens: 0, simulatedCost: 0, elapsedMs: 0 },
    falseReuseCount: 0,
    allConsistent: true,
  });

  return {
    generatedAt: new Date().toISOString(),
    dataSourceMode: 'simulated',
    currency: DEFAULT_PRICE_TABLE.currency,
    priceVersion: DEFAULT_PRICE_TABLE.price_version,
    scenarios,
    summary,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runExecutionEfficiencyBenchmark();
  console.log('=== UAO Execution Efficiency Offline Benchmark (SIMULATED, ZERO API SPEND) ===');
  for (const s of report.scenarios) {
    console.log(
      `${s.id} ${s.name}: calls ${s.baseline.toolCalls}->${s.optimized.toolCalls} | dupReads ${s.baseline.duplicateReads}->${s.optimized.duplicateReads} | chars ${s.baseline.contextChars}->${s.optimized.contextChars} | tokens ${s.baseline.estimatedInputTokens}->${s.optimized.estimatedInputTokens} | consistent=${s.resultConsistent} | falseReuse=${s.falseReuseCount}`
    );
  }
  console.log(
    `TOTAL: calls ${report.summary.baseline.toolCalls}->${report.summary.optimized.toolCalls}, dupReads ${report.summary.baseline.duplicateReads}->${report.summary.optimized.duplicateReads}, chars ${report.summary.baseline.contextChars}->${report.summary.optimized.contextChars}, estTokens ${report.summary.baseline.estimatedInputTokens}->${report.summary.optimized.estimatedInputTokens}, falseReuse=${report.summary.falseReuseCount}, allConsistent=${report.summary.allConsistent}`
  );
}
