import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { estimateTokens } from '../../src/core/cache-economics.js';
import { canReuse } from '../../src/core/tool-output-retention.js';

const modes = [
  { id: 'flatNative' },
  { id: 'flatPtc', ptc: true },
  { id: 'folded', folded: true },
  { id: 'foldedUao', folded: true, uao: true },
];
const fixtureReader = { principalId: 'reader', workspaceId: 'fixture', permissionScope: 'read' };
const branches = [
  { id: 'survey', reads: [
    { resource: 'map', version: 1 },
    { resource: 'crossing', version: 1, failure: 'FIXTURE_TIMEOUT' },
    { resource: 'crossing', version: 1 },
    { resource: 'ridge', version: 1 },
  ] },
  { id: 'verify', reads: [
    { resource: 'map', version: 1 },
    { resource: 'crossing', version: 1 },
    { resource: 'ridge', version: 2 },
    { resource: 'meadow', version: 1 },
  ] },
  { id: 'review', principal: { ...fixtureReader, principalId: 'auditor' }, reads: [
    { resource: 'map', version: 1 },
    { resource: 'ridge', version: 2 },
    { resource: 'meadow', version: 1 },
  ] },
];
const expectedEvidence = ['map:1', 'crossing:1', 'ridge:2', 'meadow:1'];
const expectedFailure = { branch: 'survey', step: 2, resource: 'crossing', code: 'FIXTURE_TIMEOUT' };
const remainingMainTurns = 12;

function replay({ id, ptc, folded, uao }) {
  const main = [];
  const previousRequests = new Map();
  const retained = new Map();
  const tasks = [];
  const combinedEvidence = new Map();
  const usage = { cacheHit: 0, cacheMiss: 0, output: 0 };
  const toolExecutions = [];
  const reuseDecisions = [];
  const mainFailures = [];
  let modelCalls = 0;

  function modelStep(thread, context, response) {
    const request = [...context];
    const previous = previousRequests.get(thread) ?? [];
    let commonPrefix = 0;
    while (commonPrefix < previous.length && request[commonPrefix] === previous[commonPrefix]) {
      usage.cacheHit += estimateTokens(request[commonPrefix]);
      commonPrefix += 1;
    }
    usage.cacheMiss += request.slice(commonPrefix).reduce((sum, item) => sum + estimateTokens(item), 0);
    usage.output += estimateTokens(response);
    modelCalls += 1;
    previousRequests.set(thread, request);
    context.push(response);
  }

  main.push('Synthetic terrain planning. Return the latest observations from each subtask.');
  for (const { id: branch, reads, principal = fixtureReader } of branches) {
    const branchPrompt = `Inspect terrain for ${branch}.`;
    const priorMainEntries = main.length;
    const taskContext = folded ? [main[0], branchPrompt] : main;
    const thread = folded ? branch : 'main';
    if (!folded) taskContext.push(branchPrompt);
    if (ptc) modelStep(thread, taskContext, 'Program: read terrain in order and retry the timed-out read.');
    const evidence = new Map();
    const failures = [];
    let intermediateTokens = 0;

    for (const [index, { resource, version, failure }] of reads.entries()) {
      const span = { branch, step: index + 1, resource };
      if (!ptc) modelStep(thread, taskContext, `Inspect ${resource} revision ${version}.`);
      const value = {
        resource, version,
        samples: Array.from({ length: 48 }, (_, sample) => `${resource} revision ${version} sample ${sample}: checked`),
      };
      const serialized = JSON.stringify(value);
      const versionKey = 'sha256:' + createHash('sha256').update(serialized).digest('hex');
      const identity = { toolName: 'readTerrain', resource };
      const previous = retained.get(resource);
      let observation = serialized;
      if (failure) {
        const failedSpan = { ...span, code: failure };
        failures.push(failedSpan);
        toolExecutions.push({ ...span, outcome: 'failed' });
        observation = JSON.stringify(failedSpan);
      } else {
        const verdict = uao && canReuse(previous, { ...identity, versionKey, permissionGranted: true },
          principal, { now: 0 });
        if (previous && verdict) reuseDecisions.push({
          ...span, from: previous.branch, reused: verdict.reusable, reason: verdict.reason,
        });
        if (verdict?.reusable) {
          evidence.set(previous.value.resource, previous.value.version);
          observation = JSON.stringify({ resource, version, versionKey });
        } else {
          toolExecutions.push({ ...span, outcome: 'ok' });
          evidence.set(resource, version);
          if (uao) retained.set(resource, {
            branch, value, versionKey, freshnessClass: 'validatable', scope: { ...principal, ...identity },
          });
        }
      }
      intermediateTokens += estimateTokens(observation);
      if (!ptc) taskContext.push(observation);
    }

    const handoff = { branch, evidence: [...evidence] };
    if (ptc || uao) handoff.failures = failures;
    if (ptc) taskContext.push(JSON.stringify(handoff));
    modelStep(thread, taskContext, JSON.stringify(handoff));
    if (folded) {
      main.push(JSON.stringify(handoff));
      if (uao) mainFailures.push(...failures);
    } else {
      mainFailures.push(...failures);
    }
    for (const [resource, version] of handoff.evidence) combinedEvidence.set(resource, version);
    tasks.push({ branch, intermediateTokens, mainHandoffEntries: main.length - priorMainEntries });
  }

  const evidence = Array.from(combinedEvidence, ([resource, version]) => `${resource}:${version}`);
  for (let turn = 1; turn <= remainingMainTurns; turn += 1) {
    main.push(`Review turn ${turn}`);
    modelStep('main', main, JSON.stringify({ turn, evidence }));
  }
  return {
    id, evidence, mainFailures, tasks, modelCalls, toolExecutions, reuseDecisions, usage,
    taskSuccess: JSON.stringify(evidence) === JSON.stringify(expectedEvidence),
  };
}

function breakEvenMatrix() {
  // Marginal cost after branch work shared between both modes. The flat transcript
  // is already hot in this sensitivity model. Each fold creates one cold handoff.
  // Fixed fold overhead is cold input plus output for a separate synthesis step.
  const cacheHitCents = 2;
  const handoffTokens = 192;
  const extraMissTokens = 512;
  const extraOutputTokens = 128;
  const outputCents = 100;
  const rows = [];
  for (const intermediateTokens of [256, 1024, 4096, 16384]) {
    for (const priceGapCents of [2, 10, 25]) {
      const cacheMissCents = cacheHitCents + priceGapCents;
      const oneTimeCost = handoffTokens * priceGapCents + extraMissTokens * cacheMissCents
        + extraOutputTokens * outputCents;
      const savingsPerTurn = (intermediateTokens - handoffTokens) * cacheHitCents;
      const firstProfitableTurn = Math.floor(oneTimeCost / savingsPerTurn) + 1;
      for (const turns of [1, 4, 12, 32]) {
        const net = turns * savingsPerTurn - oneTimeCost;
        rows.push({
          intermediateTokens, turns, cacheMissMinusHitUsdPerMillion: priceGapCents / 100,
          firstProfitableTurn, netUsd: net / 100_000_000,
          decision: net > 0 ? 'profitable' : net < 0 ? 'loss' : 'break_even',
        });
      }
    }
  }
  return {
    assumptions: {
      cacheHitUsdPerMillion: cacheHitCents / 100, outputUsdPerMillion: outputCents / 100,
      handoffTokens, extraMissTokens, extraOutputTokens,
      scope: 'marginal token-only model; flat transcript is hot from the first remaining turn',
    },
    rows,
  };
}

export function runCf01() {
  const cells = Object.fromEntries(modes.map(mode => [mode.id, replay(mode)]));
  const { flatNative, flatPtc, folded, foldedUao } = cells;
  const checks = {
    allEvidenceMatches: Object.values(cells).every(cell => cell.taskSuccess),
    ptcBatchesToolTurns: flatPtc.modelCalls < flatNative.modelCalls,
    foldedOnlyExportsHandoffs: [folded, foldedUao].every(cell =>
      cell.tasks.every(task => task.mainHandoffEntries === 1)),
    failedSpanPreserved: folded.mainFailures.length === 0
      && JSON.stringify(foldedUao.mainFailures) === JSON.stringify([expectedFailure]),
    dedupExactlyTwoValidatedCrossBranchReads: foldedUao.reuseDecisions.filter(decision => decision.reused).length === 2
      && foldedUao.toolExecutions.length === folded.toolExecutions.length - 2,
    changedVersionAndPrincipalRejected: foldedUao.reuseDecisions.some(decision => decision.reason === 'version_mismatch')
      && foldedUao.reuseDecisions.some(decision => decision.reason === 'cross_principal_forbidden'),
  };
  return {
    status: Object.values(checks).every(Boolean) ? 'ISOLATED PASS' : 'FAIL',
    evidence: 'synthetic replay; isolated message histories; estimated tokens; exact simulated prefix reuse',
    actualVendorSavings: 'UNKNOWN',
    remainingMainTurns,
    cells,
    checks,
    breakEven: breakEvenMatrix(),
    reservedBillUnits: Object.fromEntries(['search_call', 'image'].map(unit =>
      [unit, { observedCount: 0, unitPrice: 'UNKNOWN' }])),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = runCf01();
  console.log(JSON.stringify(report, null, 2));
  if (report.status !== 'ISOLATED PASS') process.exitCode = 1;
}
