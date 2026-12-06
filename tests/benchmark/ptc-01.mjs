import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  estimateTokens, evaluateOptimizationEconomics, shouldRewritePrefix,
} from '../../src/core/cache-economics.js';
import { createPriceTable, priceBillItem } from '../../src/core/model-prices.js';
import { canReuse } from '../../src/core/tool-output-retention.js';

const model = 'ptc-fixture-model';
const provider = 'fixture';
const at = Date.UTC(2026, 0, 1);
const rates = { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 };
const table = createPriceTable({
  version: 'ptc-fixture-v1',
  currency: 'USD',
  models: { [model]: { provider, off: rates, currency: 'USD' } },
});
const principal = { principalId: 'reader', workspaceId: 'demo', permissionScope: 'read' };
const billing = { model, provider, at, table };
const resource = (name, stock) => ({
  name, stock, audit: Array.from({ length: 40 }, (_, index) => ({ index, state: 'checked' })),
});
const tasks = [
  { id: 'distinct', reads: [resource('oak', 11), resource('ash', 20), resource('elm', 31)], expected: ['oak:11', 'ash:20', 'elm:31'] },
  { id: 'repeat', reads: [resource('oak', 11), resource('ash', 20), resource('oak', 11)], expected: ['oak:11', 'ash:20'] },
  { id: 'changed', reads: [resource('oak', 11), resource('ash', 20), resource('oak', 12)], expected: ['oak:12', 'ash:20'] },
];

function replay(task, ptc, uao) {
  const observations = [];
  const cache = new Map();
  const evidence = new Map();
  const usage = { cacheHit: 0, cacheMiss: 0, output: 0 };
  let modelCalls = 0;
  let toolCalls = 0;
  let toolOutputBytes = 0;
  let modelVisibleToolBytes = 0;
  let transcriptTokens = 0;
  let reuseOpportunities = 0;

  function modelStep(response) {
    const input = 4800 + transcriptTokens;
    const miss = Math.round(input * 0.04);
    usage.cacheHit += input - miss;
    usage.cacheMiss += miss;
    usage.output += estimateTokens(response);
    transcriptTokens += estimateTokens(response);
    modelCalls += 1;
  }

  function read(snapshot) {
    const bytes = JSON.stringify(snapshot);
    const versionKey = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const identity = { toolName: 'readInventory', resource: snapshot.name };
    const validator = { ...identity, versionKey, permissionGranted: true };
    const previous = cache.get(snapshot.name);
    const reuse = uao && canReuse(previous, validator, principal).reusable;
    if (reuse) {
      reuseOpportunities += 1;
      // The existing validator is advisory. Only the simulator applies this decision.
      return { value: previous.value, observation: { retained: snapshot.name, versionKey } };
    }
    toolCalls += 1;
    toolOutputBytes += Buffer.byteLength(bytes);
    cache.set(snapshot.name, { value: snapshot, freshnessClass: 'validatable', versionKey,
      scope: { ...principal, ...identity } });
    return { value: snapshot, observation: snapshot };
  }

  function observe(value) {
    const serialized = JSON.stringify(value);
    modelVisibleToolBytes += Buffer.byteLength(serialized);
    transcriptTokens += estimateTokens(serialized);
  }

  if (ptc) modelStep({ program: 'read the requested inventory in order and return the latest stock' });
  for (const snapshot of task.reads) {
    if (!ptc) modelStep({ tool: 'readInventory', resource: snapshot.name });
    const { value, observation } = read(snapshot);
    evidence.set(value.name, value.stock);
    if (!ptc) observe(observation);
  }
  observations.push(...Array.from(evidence, ([name, stock]) => `${name}:${stock}`));
  if (ptc) observe(observations);
  modelStep({ answer: observations });
  return {
    task: task.id, expectedEvidence: task.expected, evidence: observations,
    taskSuccess: JSON.stringify(observations) === JSON.stringify(task.expected),
    modelCalls, toolCalls, reuseOpportunities, toolOutputBytes, modelVisibleToolBytes, usage,
  };
}

export function runPtc01() {
  const cells = [
    ['nativeOff', false, false], ['nativeOn', false, true],
    ['ptcOff', true, false], ['ptcOn', true, true],
  ].map(([id, ptc, uao]) => {
    const traces = tasks.map(task => replay(task, ptc, uao));
    const sum = key => traces.reduce((total, trace) => total + trace[key], 0);
    const usage = Object.fromEntries(['cacheHit', 'cacheMiss', 'output'].map(key =>
      [key, traces.reduce((total, trace) => total + trace.usage[key], 0)]));
    return [id, {
      traces, usage, hitRatio: usage.cacheHit / (usage.cacheHit + usage.cacheMiss),
      modelCalls: sum('modelCalls'), toolCalls: sum('toolCalls'),
      toolOutputBytes: sum('toolOutputBytes'), modelVisibleToolBytes: sum('modelVisibleToolBytes'),
      taskSuccesses: traces.filter(trace => trace.taskSuccess).length,
    }];
  });
  const matrix = Object.fromEntries(cells);
  const net = (off, on) => evaluateOptimizationEconomics({
    ...billing, baselineUsage: matrix[off].usage, optimizedUsage: matrix[on].usage,
  });
  const turns = 12;
  const invalidatedPrefixTokens = 1000;
  const gate = tokensSaved => shouldRewritePrefix({ ...billing, tokensSaved, invalidatedPrefixTokens,
    expectedRemainingTurns: turns });
  const strictBreakEvenRatio = (rates.cacheMiss - rates.cacheHit)
    / (rates.cacheMiss + (turns - 1) * rates.cacheHit);
  const firstProfitableTokens = Math.floor(strictBreakEvenRatio * invalidatedPrefixTokens) + 1;
  return {
    status: cells.every(([, cell]) => cell.traces.every(trace => trace.taskSuccess))
      ? 'ISOLATED PASS' : 'FAIL',
    evidence: 'synthetic host replay; token heuristic; 96% cache hit imposed per request',
    actualVendorSavings: 'UNKNOWN',
    actualHostLatency: 'UNKNOWN',
    localOverheadCost: 'UNKNOWN',
    costAssumptions: 'fixture USD rates; zero incremental overhead in token-only estimate',
    cells: matrix,
    comparisons: { uaoWithinNative: net('nativeOff', 'nativeOn'), uaoWithinPtc: net('ptcOff', 'ptcOn'),
      ptcWithoutUao: net('nativeOff', 'ptcOff'), ptcWithUao: net('nativeOn', 'ptcOn') },
    prefixRewrite: {
      turns, invalidatedPrefixTokens, hitMissPriceRatio: rates.cacheHit / rates.cacheMiss,
      strictBreakEvenRatio, firstProfitableTokens,
      half: gate(500), belowThreshold: gate(firstProfitableTokens - 1), aboveThreshold: gate(firstProfitableTokens),
    },
    reservedBillUnits: Object.fromEntries(['search_call', 'image'].map(bill_unit =>
      [bill_unit, { observedCount: 0, unitPriceEvidence: priceBillItem({ bill_unit }, billing).cost }])),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = runPtc01();
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'ISOLATED PASS') process.exitCode = 1;
}
