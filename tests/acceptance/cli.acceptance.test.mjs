// 判据 G —— `uao run --plan --dry-run` 退出码 0,并且一个网络请求都不发
// 零网络用 --import 预载哨兵(support/no-network.mjs):任何 fetch/socket/TLS/DNS 直接抛错。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CLI = path.join(REPO, 'bin', 'uao.js');
const GUARD = pathToFileURL(path.join(HERE, 'support', 'no-network.mjs')).href;

function cli(args, { guard = false, cwd = REPO } = {}) {
  const pre = guard ? ['--import', GUARD] : [];
  return spawnSync(process.execPath, [...pre, CLI, ...args], { cwd, encoding: 'utf8', timeout: 240000, env: { ...process.env } });
}

test('G1 uao run --plan --dry-run exits 0 with the network guard loaded', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'uao-g-')), 'run.jsonl');
  const r = cli(['run', '--plan', '--dry-run', '--output', out], { guard: true });
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /NETWORK-CALLED/);
  assert.match(r.stdout, /requests_sent=0/);
  const lines = fs.readFileSync(out, 'utf8').split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 528);
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
});

test('G2 uao run passes harness flags through untouched', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-g2-'));
  const out = path.join(tmp, 'flags.jsonl');
  const r = cli(['run', '--plan', '--dry-run', '--rpm', '3', '--usd-cny', '7.25', '--no-thinking', 'thinking_disabled', '--models', 'z-ai/glm-5.3', '--output', out], { guard: true });
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /rpm=3 interval=20250ms/);
    assert.match(r.stdout, /fx=7\.25/);
    assert.match(r.stdout, /no-thinking=thinking_disabled/);
    const lines = fs.readFileSync(out, 'utf8').split('\n').filter((l) => l.trim());
    assert.equal(lines.length, 24, 'one model x 12 runs x 2 arms = 24 NDJSON lines');
    assert.deepEqual([...new Set(lines.map((l) => JSON.parse(l).model))], ['z-ai/glm-5.3']);
    for (const l of lines) assert.equal(JSON.parse(l).fx, 7.25, 'report fx follows --usd-cny');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('G3 uao run with no arguments refuses (exit 1, no spend)', () => {
  const r = cli(['run']);
  assert.equal(r.status, 1);
  assert.match(`${r.stdout}${r.stderr}`, /uao run needs arguments|uao run 需要参数/);
});

test('G4 uao plan check accepts the shipped plan and rejects a broken one', () => {
  const ok = cli(['plan', 'check', '--json']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const doc = JSON.parse(ok.stdout);
  assert.equal(doc.ok, true);
  assert.equal(doc.stats.runnable, 22);
  assert.equal(doc.stats.expectedNdjsonLines, 528);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-pc-'));
  const bad = path.join(tmp, 'bad.json');
  fs.writeFileSync(bad, JSON.stringify({
    schemaVersion: 1, runsPerArm: 12, budgetUSD: 1, autoTopUpUSD: 1,
    models: [{ id: 'x/y', vendor: 'openrouter', runs: 12, costN12USD: 99, reason: '' }],
  }), 'utf8');
  const r = cli(['plan', 'check', '--plan', bad]);
  assert.equal(r.status, 1);
  assert.match(`${r.stdout}${r.stderr}`, /PLAN_BUDGET_OVER/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('G5 package.json wires bin.uao, the accept script and ships benchmark/', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.bin.uao, './bin/uao.js');
  assert.match(pkg.scripts.accept, /node --test tests\/acceptance\/\*\.test\.mjs/);
  assert.ok(pkg.files.includes('benchmark'), 'benchmark/plan.full.json must be published');
  assert.ok(pkg.scripts['plan:check'] && pkg.scripts['plan:dry-run'], 'plan scripts must exist');
  // 零运行时依赖: 发布版不能因为这份计划引入任何包
  assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, `runtime deps: ${JSON.stringify(pkg.dependencies)}`);
});

test('G6 uao doctor reports the plan checks', () => {
  const r = cli(['doctor', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const ids = JSON.parse(r.stdout).checks.map((c) => c.id);
  for (const id of ['plan.file', 'plan.schema', 'plan.runs', 'plan.cost', 'plan.budget']) {
    assert.ok(ids.includes(id), `doctor is missing check ${id}`);
  }
});
