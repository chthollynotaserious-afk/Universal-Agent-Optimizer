// 判据 C —— `--plan` 产出的 NDJSON:行数 = Σ2*runs = 528,arm 只有 baseline/treatment 各 264
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const HARNESS = path.join(REPO, 'tests', 'benchmark', 'empirical', 'real-ab.mjs');
const PLAN = path.join(REPO, 'benchmark', 'plan.full.json');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-ndjson-'));
const outFile = path.join(tmp, 'run.jsonl');
const r = spawnSync(process.execPath, [HARNESS, '--plan', PLAN, '--dry-run', '--output', outFile], {
  cwd: REPO,
  encoding: 'utf8',
  timeout: 180000,
});

test('C1 harness --plan --dry-run exits 0', () => {
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.match(r.stdout, /ndjson=528 lines/);
});

test('C2 NDJSON: one object per line, 528 lines, arm counts 264/264', () => {
  const lines = fs.readFileSync(outFile, 'utf8').split('\n').filter((l) => l.trim());
  const plan = JSON.parse(fs.readFileSync(PLAN, 'utf8'));
  const want = plan.models.reduce((a, m) => a + 2 * m.runs, 0);
  assert.equal(want, 528, 'plan itself must schedule 528 arm-runs');
  assert.equal(lines.length, want, `NDJSON line count ${lines.length} != Σ2*runs ${want}`);
  const arms = { baseline: 0, treatment: 0 };
  for (const [i, line] of lines.entries()) {
    let o;
    assert.doesNotThrow(() => { o = JSON.parse(line); }, `line ${i + 1} is not a JSON object`);
    assert.ok(o && typeof o === 'object' && !Array.isArray(o), `line ${i + 1} must be an object`);
    assert.ok(['baseline', 'treatment'].includes(o.arm), `line ${i + 1} bad arm: ${o.arm}`);
    arms[o.arm] += 1;
    assert.equal(typeof o.model, 'string');
    assert.ok(Number.isInteger(o.cycle) && o.cycle >= 1, `line ${i + 1} bad cycle`);
    assert.ok(o.currency === 'USD', `line ${i + 1} currency must be USD, got ${o.currency}`);
  }
  assert.deepEqual(arms, { baseline: 264, treatment: 264 });
});

test('C3 rows skipped by the plan (runs=0) never appear in the NDJSON', () => {
  const plan = JSON.parse(fs.readFileSync(PLAN, 'utf8'));
  const zero = new Set(plan.models.filter((m) => m.runs === 0).map((m) => m.id));
  const lines = fs.readFileSync(outFile, 'utf8').split('\n').filter((l) => l.trim());
  for (const line of lines) {
    const o = JSON.parse(line);
    assert.equal(zero.has(o.model), false, `${o.model} has runs=0 but was scheduled`);
  }
  assert.equal(new Set(lines.map((l) => JSON.parse(l).model)).size, 22);
});

test('C4 dry-run rows carry zero money and the est_bill_usd hint only', () => {
  const lines = fs.readFileSync(outFile, 'utf8').split('\n').filter((l) => l.trim());
  for (const line of lines) {
    const o = JSON.parse(line);
    assert.equal(o.dry_run, true);
    assert.equal(o.cost, 0);
    assert.equal(o.bill_usd, 0);
    assert.equal(o.bill_cny, 0);
    assert.equal(o.log.length, 0);
    assert.match(r.stdout, /requests_sent=0/);
  }
});

test('C5 default output path under --plan is results/run.jsonl (repo root)', () => {
  const def = path.join(REPO, 'results', 'run.jsonl');
  const existed = fs.existsSync(def);
  const r2 = spawnSync(process.execPath, [HARNESS, '--plan', PLAN, '--dry-run'], { cwd: REPO, encoding: 'utf8', timeout: 180000 });
  try {
    assert.equal(r2.status, 0, r2.stderr);
    assert.ok(fs.existsSync(def), `${def} should be the default NDJSON target`);
    assert.match(r2.stdout, /-> .*run\.jsonl/);
  } finally {
    if (!existed) fs.rmSync(def, { force: true }); // 别把生成物留在工作区
  }
});

test('cleanup', () => {
  fs.rmSync(tmp, { recursive: true, force: true });
});
