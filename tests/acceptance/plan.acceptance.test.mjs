// 判据 A + B —— benchmark/plan.full.json 的形态与预算合计
// A: models.length === 34;有记录的 22 个 runs===12 且 costN12USD>0;runs===0 的每条 reason 非空
// B: Σ costN12USD*(runs/12) == 16.38 ±0.01 且 ≤ 17.02(= budgetUSD + autoTopUpUSD)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePlanFile, planSumUsd } from '../../src/cli/doctor.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const PLAN = path.join(REPO, 'benchmark', 'plan.full.json');
const RECORDED = 22;
const RUNS_PER_ARM = 12;
const SPEC_MODEL_COUNT = 34; // 规格原文

const res = validatePlanFile(PLAN);
const plan = res.document;

test('A1 plan exists and is self-consistent (validatePlanFile)', () => {
  assert.equal(res.ok, true, `plan problems: ${JSON.stringify(res.problems)}`);
  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.runsSemantics, 'per-arm; one full A/B group = 2*runs');
  assert.equal(plan.budgetUSD, 15.02);
  assert.equal(plan.autoTopUpUSD, 2);
  assert.equal(plan.runsPerArm, RUNS_PER_ARM);
});

test('A2 every recorded model has runs===12 and costN12USD > 0', () => {
  const recorded = plan.models.filter((m) => m.runs > 0);
  assert.equal(recorded.length, RECORDED, `expected ${RECORDED} recorded models, got ${recorded.length}`);
  for (const m of recorded) {
    assert.equal(m.runs, RUNS_PER_ARM, `${m.id} runs must be exactly 12 (got ${m.runs})`);
    assert.ok(Number.isFinite(m.costN12USD) && m.costN12USD > 0, `${m.id} costN12USD must be > 0`);
    assert.equal(String(m.reason ?? ''), '', `${m.id} is recorded, so reason must be ""`);
    assert.equal(m.vendor, 'openrouter', `${m.id} budgeted entries are openrouter`);
  }
});

test('A3 every excluded model (runs===0) carries a non-empty reason', () => {
  const excluded = plan.models.filter((m) => m.runs === 0);
  assert.ok(excluded.length > 0, 'plan must carry the excluded set');
  for (const m of excluded) {
    assert.equal(m.runs, 0, `${m.id} runs must be 0`);
    assert.equal(m.costN12USD, null, `${m.id} runs=0 must not claim a cost`);
    assert.ok(String(m.reason ?? '').trim().length > 10, `${m.id} needs a real reason, got ${JSON.stringify(m.reason)}`);
  }
});

test('A4 ids are data-derived: plan ids == union(model) of real-*.jsonl', () => {
  const union = realModelUnion();
  const planIds = new Set(plan.models.map((m) => m.id));
  assert.equal(planIds.size, plan.models.length, 'no duplicate ids in the plan');
  for (const id of union) assert.ok(planIds.has(id), `${id} appears in real-*.jsonl but is missing from the plan`);
  for (const id of planIds) assert.ok(union.has(id), `${id} is in the plan but never appeared in real-*.jsonl`);
  const recorded = new Set(plan.models.filter((m) => m.runs > 0).map((m) => m.id));
  const excludedIds = [...planIds].filter((id) => !recorded.has(id)).sort();
  assert.deepEqual(excludedIds, [...union].filter((id) => !recorded.has(id)).sort());
});

// 规格说 34;磁盘上 real-*.jsonl 的 model 全集只有 33(budget-n12.json 的 32 个 + 裸名 kimi-k3)。
// 规格同时要求"那 12 个 id 不要凭记忆"——两者冲突时以数据为准,并把差异写进 CHANGELOG,这里断言差异已被记录。
test('A5 documented deviation: spec count 34 vs measured union (never invented ids)', () => {
  const measured = plan.models.length;
  const excluded = plan.models.filter((m) => m.runs === 0).length;
  assert.equal(measured, RECORDED + excluded, 'models.length must equal recorded + excluded');
  const changelog = fs.readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
  if (measured !== SPEC_MODEL_COUNT) {
    assert.match(changelog, /spec deviation/i, 'the deviation must be recorded in CHANGELOG.md');
    assert.ok(changelog.includes(String(measured)) && changelog.includes(String(SPEC_MODEL_COUNT)), 'CHANGELOG must state both counts');
  }
});

test('B  Σ costN12USD*(runs/12) == 16.38 ±0.01 and <= 17.02', () => {
  const sum = planSumUsd(plan);
  assert.ok(Math.abs(sum - 16.38) <= 0.01, `sum ${sum} is not 16.38 ±0.01`);
  assert.ok(sum <= 17.02, `sum ${sum} exceeds budgetUSD + autoTopUpUSD = 17.02`);
  assert.equal(res.stats.sumCostN12Usd, Math.round(sum * 1e6) / 1e6);
  assert.equal(res.stats.expectedNdjsonLines, 2 * plan.models.reduce((a, m) => a + m.runs, 0));
});

function realModelUnion() {
  const dirs = [
    path.join(REPO, '..', 'bench', 'results'),
    path.join(REPO, 'tests', 'benchmark', 'empirical', 'results'),
  ];
  const ids = new Set();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!/^real-.*\.jsonl$/i.test(f)) continue;
      for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o && typeof o.model === 'string') ids.add(o.model);
      }
    }
  }
  return ids;
}
