// Regression test: real-ab.mjs must never silently overwrite a non-empty output file
// (incident: `--plan --dry-run` clobbered the 528-row production results/run.jsonl).
// node built-ins only; runs the real script as a child process in a temp dir; NO network:
//   - key reads are stubbed (UAO_AB_KEYFILE -> dummy file), real key file never opened
//   - real-run cases use --mock (local fake upstream), dry-run cases send zero requests
//   - production-path cases use a sandbox repo root (UAO_AB_REPO_ROOT), never the real results/run.jsonl
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, 'real-ab.mjs');
const REPO_ROOT = path.resolve(here, '..', '..', '..');
const DEFAULT_DRY = path.join(here, 'results', 'dry-run.jsonl');
const PROD_RUN = path.join(REPO_ROOT, 'results', 'run.jsonl');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'real-ab-guard-'));
const planFile = path.join(tmp, 'plan.json');
fs.writeFileSync(planFile, JSON.stringify({
  schemaVersion: 1, runsPerArm: 2, budgetUSD: 1, autoTopUpUSD: 0,
  models: [{ id: 'openai/gpt-6-luna', vendor: 'openrouter', runs: 2, costN12USD: 0.06 }],
}));
const STUB_KEY = 'sk-or-v1-STUBSTUBSTUBSTUBSTUB';
const keyStub = path.join(tmp, 'stub.key');
fs.writeFileSync(keyStub, STUB_KEY);

// scrubbed env: no real key, no prod override unless a case sets it
const baseEnv = () => {
  const e = { ...process.env, UAO_AB_KEYFILE: keyStub, OPENROUTER_API_KEY: 'dummy' };
  delete e.UAO_ALLOW_PROD_OVERWRITE; delete e.UAO_AB_REPO_ROOT;
  return e;
};
const transcript = []; // every byte the child printed, for the key-leak assertion
const spawn = (args, env = baseEnv()) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env, timeout: 90000 });
  transcript.push(r.stdout, r.stderr);
  return r;
};
const dry = (args, env) => spawn(['--plan', planFile, '--dry-run', ...args], env);
const real = (args, env) => spawn(['--plan', planFile, '--mock', ...args], env); // --mock: local upstream only
const stat = (p) => { try { const s = fs.statSync(p); return `${s.size}:${s.mtimeMs}`; } catch { return 'missing'; } };
const SENTINEL = '{"precious":"production data"}\n';
const mk = (name, content = SENTINEL) => {
  const d = path.join(tmp, name); fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'run.jsonl'); if (content !== null) fs.writeFileSync(f, content);
  return f;
};
let passed = 0;
const cases = [];
const t = (name, fn) => cases.push([name, fn]);

t('a) dry-run, non-empty target, no --force => exit 2, bytes unchanged', () => {
  const target = mk('a');
  const r = dry(['--output', target]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /REFUSING TO OVERWRITE .*run\.jsonl \(\d+ bytes\)\. Re-run with --force or pick a different --output\./);
  assert.equal(fs.readFileSync(target, 'utf8'), SENTINEL);
  assert.match(r.stdout, /requests_sent=0/);
});

t('b) same + --force (non-prod path) => exit 0, rewritten with dry_run rows', () => {
  const target = mk('b');
  const r = dry(['--output', target, '--force']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /requests_sent=0/);
  const rows = fs.readFileSync(target, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 4); // 1 model x 2 runs x 2 arms
  assert.ok(rows.every((x) => x.dry_run === true));
});

t('c) dry-run, no --output => results/dry-run.jsonl, production run.jsonl untouched', () => {
  const prodBefore = stat(PROD_RUN);
  const existed = fs.existsSync(DEFAULT_DRY);
  const backup = existed ? fs.readFileSync(DEFAULT_DRY) : null;
  try {
    const r = dry(existed && backup.length > 0 ? ['--force'] : []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /requests_sent=0/);
    assert.ok(r.stdout.includes(DEFAULT_DRY), `stdout should name ${DEFAULT_DRY}\n${r.stdout}`);
    assert.ok(fs.statSync(DEFAULT_DRY).size > 0);
    assert.equal(stat(PROD_RUN), prodBefore, 'results/run.jsonl was created or touched');
  } finally {
    if (existed) fs.writeFileSync(DEFAULT_DRY, backup); else fs.rmSync(DEFAULT_DRY, { force: true });
  }
});

t('d) REAL run on non-empty target, no --force => exit 2, bytes unchanged, run loop never starts', () => {
  const target = mk('d');
  const r = real(['--output', target]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /REFUSING TO OVERWRITE .*run\.jsonl \(\d+ bytes\)\./); // not a vacuous exit 2
  assert.equal(fs.readFileSync(target, 'utf8'), SENTINEL);
  assert.ok(!/output NDJSON:/.test(r.stdout) && !/^\[c\d+\]/m.test(r.stdout), 'run loop must not start:\n' + r.stdout);
});

t('e) --output with missing parent dir => exit 2, nothing created (dry-run AND real)', () => {
  const missing = path.join(tmp, 'e', 'no-such-dir');
  const out = path.join(missing, 'out.jsonl');
  for (const [label, r] of [['dry', dry(['--output', out])], ['real', real(['--output', out])]]) {
    assert.equal(r.status, 2, `${label}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /OUTPUT DIRECTORY DOES NOT EXIST/);
    assert.ok(!fs.existsSync(missing), `${label}: parent dir must not be auto-created`);
  }
});

t('f) production path (<root>/results/run.jsonl): --force alone refused; dry-run never allowed; env flips only real+force', () => {
  const root = path.join(tmp, 'f-root');
  const prod = path.join(root, 'results', 'run.jsonl');
  fs.mkdirSync(path.dirname(prod), { recursive: true });
  fs.writeFileSync(prod, SENTINEL);
  const env = (extra = {}) => ({ ...baseEnv(), UAO_AB_REPO_ROOT: root, UAO_AB_TEST: '1', ...extra });
  // 1) real run + --force without env => refused, file intact
  let r = real(['--output', prod, '--force'], env());
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /REFUSING TO OVERWRITE PRODUCTION FILE .*run\.jsonl \(\d+ bytes\).*UAO_ALLOW_PROD_OVERWRITE=1/);
  assert.equal(fs.readFileSync(prod, 'utf8'), SENTINEL);
  // 2) dry-run targeting prod is refused even with --force AND the env var
  r = dry(['--output', prod, '--force'], env({ UAO_ALLOW_PROD_OVERWRITE: '1' }));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /REFUSING dry-run targeting production file/);
  assert.equal(fs.readFileSync(prod, 'utf8'), SENTINEL);
  // 3) real + --force + env => allowed (gate passes; sandbox file, local mock upstream only)
  r = real(['--output', prod, '--force'], env({ UAO_ALLOW_PROD_OVERWRITE: '1' }));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!fs.readFileSync(prod, 'utf8').includes('precious'), 'file should have been rewritten');
});

t('g) real --plan without --output => exit 2 (no implicit prod write); key never printed anywhere', () => {
  const root = path.join(tmp, 'g-root');
  fs.mkdirSync(path.join(root, 'results'), { recursive: true }); // prod file absent: old code would silently create it
  const r = real([], { ...baseEnv(), UAO_AB_REPO_ROOT: root, UAO_AB_TEST: '1' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /--output is REQUIRED/);
  assert.ok(!fs.existsSync(path.join(root, 'results', 'run.jsonl')), 'must not create results/run.jsonl');
  // key-leak guard over EVERYTHING any case printed (stdout+stderr), including the dry-run key-readability line
  const all = transcript.join('\n');
  assert.ok(!/sk-/.test(all), 'output contains an "sk-" key fragment');
  assert.ok(!all.includes('STUBSTUB'), 'output contains stub-key body');
  assert.ok(/readable\[len=\d+\]/.test(all), 'dry-run should report key readability by length only (proves stub key was read, not the real one)');
});

t('h) EMPTY / MISSING production file + --force without env => exit 2 (prod check is path-based); symlink alias too', () => {
  const root = path.join(tmp, 'h-root');
  const prod = path.join(root, 'results', 'run.jsonl');
  fs.mkdirSync(path.dirname(prod), { recursive: true });
  const env = { ...baseEnv(), UAO_AB_REPO_ROOT: root, UAO_AB_TEST: '1' };
  fs.writeFileSync(prod, ''); // empty
  let r = real(['--output', prod, '--force'], env);
  assert.equal(r.status, 2, 'empty prod: ' + r.stdout + r.stderr);
  assert.match(r.stderr, /REFUSING TO OVERWRITE PRODUCTION FILE/);
  assert.equal(fs.statSync(prod).size, 0);
  fs.rmSync(prod); // missing
  r = real(['--output', prod, '--force'], env);
  assert.equal(r.status, 2, 'missing prod: ' + r.stdout + r.stderr);
  assert.ok(!fs.existsSync(prod), 'must not create the production file');
  // symlinked leaf (best effort: creating symlinks may need privileges on Windows)
  fs.writeFileSync(prod, '');
  const alias = path.join(root, 'alias.jsonl');
  let linked = false; try { fs.symlinkSync(prod, alias); linked = true; } catch { /* no symlink privilege: skip sub-check */ }
  if (linked) {
    r = real(['--output', alias, '--force'], env);
    assert.equal(r.status, 2, 'symlink alias: ' + r.stdout + r.stderr);
    assert.equal(fs.statSync(prod).size, 0);
  }
});

t('i) UAO_AB_REPO_ROOT is ignored without UAO_AB_TEST=1 (cannot relocate the "production" root)', () => {
  const root = path.join(tmp, 'i-root');
  const fake = path.join(root, 'results', 'run.jsonl');
  fs.mkdirSync(path.dirname(fake), { recursive: true });
  fs.writeFileSync(fake, SENTINEL);
  // seam honoured => fake counts as prod => --force w/o env would exit 2. Seam ignored => ordinary file => exit 0.
  const r = real(['--output', fake, '--force'], { ...baseEnv(), UAO_AB_REPO_ROOT: root });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!fs.readFileSync(fake, 'utf8').includes('precious'));
});
try {
  for (const [name, fn] of cases) {
    try { fn(); passed++; console.log(`ok   - ${name}`); }
    catch (e) { console.log(`FAIL - ${name}\n${e.message}`); process.exitCode = 1; }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`${passed}/${cases.length} passing`);
process.exit(passed === cases.length ? 0 : 1);
