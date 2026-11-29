// Ground truth for the 22-model cross-comparison. Real runs only (no mock-*), 7 turns, no truncation.
// Repo copy of the ledger-recompute script referenced by docs/BENCHMARK.md §8.
// Usage:  node tests/benchmark/empirical/_truth22.js [resultsDir] [outJson]
//         (or UAO_RESULTS_DIR=<dir> node .../_truth22.js)
// Filter rules are the contract: turns === 7, !truncated, !fail, arm in {baseline,treatment}.
// Rows that fail the filter must be re-archived with a `dump-` prefix, never counted here.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'results');
const dir = process.argv[2] || process.env.UAO_RESULTS_DIR || DEFAULT_DIR;
if (!fs.existsSync(dir)) {
  console.error(`Results directory not found: ${dir}\nPass [resultsDir] or set UAO_RESULTS_DIR=<dir>.`);
  process.exit(2);
}
const outFile = process.argv[3] || path.join(dir, 'truth22.json');

const rows = [];
const dropped = {};
for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n.startsWith('real-'))) {
  for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.dry_run) { dropped['dry-run'] = (dropped['dry-run'] || 0) + 1; continue; }
    const why = [];
    if (o.turns !== 7) why.push(`turns=${o.turns}`);
    if (o.truncated) why.push('truncated');
    if (o.fail) why.push(`fail=${o.fail}`);
    if (o.arm !== 'baseline' && o.arm !== 'treatment') why.push(`arm=${o.arm}`);
    if (why.length) { dropped[why[0]] = (dropped[why[0]] || 0) + 1; continue; }
    let noCache = 0;
    for (const x of o.log || []) noCache += (x.prompt || 0) - (x.cached || 0);
    rows.push({ model: o.model, arm: o.arm, noCache, cost: o.cost });
  }
}

const noCost = [];
const by = {};
for (const r of rows) {
  const m = by[r.model] || (by[r.model] = { baseline: [], treatment: [] });
  m[r.arm].push(r);
}
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const out = [];
for (const [model, m] of Object.entries(by)) {
  if (m.baseline.length < 2 || m.treatment.length < 2) continue;
  // 没有 USD 成本的臂不能进账单表(credits-unknown / 余额接口没取到数),否则 billDelta 会变成 null 或 0%
  const costs = [...m.baseline, ...m.treatment].map((r) => Number(r.cost));
  if (costs.some((c) => !Number.isFinite(c) || c <= 0)) {
    noCost.push(model);
    continue;
  }
  const nb = mean(m.baseline.map((r) => r.noCache));
  const nt = mean(m.treatment.map((r) => r.noCache));
  const cb = mean(m.baseline.map((r) => r.cost));
  const ct = mean(m.treatment.map((r) => r.cost));
  out.push({
    model,
    nBase: m.baseline.length,
    nUao: m.treatment.length,
    noCacheDelta: +(((nt / nb - 1) * 100).toFixed(1)),
    billDelta: +(((ct / cb - 1) * 100).toFixed(1)),
    basePerRun: +cb.toFixed(6),
  });
}
out.sort((a, b) => a.billDelta - b.billDelta);
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log('model | n | noCache % | bill % | base$');
for (const r of out) console.log(`${r.model} | ${r.nBase}/${r.nUao} | ${r.noCacheDelta} | ${r.billDelta} | ${r.basePerRun}`);
console.log('models=' + out.length);
console.log('dropped=' + JSON.stringify(dropped));
console.log('noUsdCost=' + JSON.stringify(noCost));
console.log('wrote=' + outFile);

// NOTE: this median() is the quick console summary only (floor-index method). The publishable
// median/quartile definition is the (n-1)*p interpolated one documented in docs/BENCHMARK.md §7
// and enforced by tests/acceptance/statistics.acceptance.test.mjs — use that for any published number.
const med = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const i = Math.floor(s.length / 2);
  return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
};
console.log('median noCache=' + med(out.map((r) => r.noCacheDelta)) + ' down=' + out.filter((r) => r.noCacheDelta < 0).length + '/' + out.length);
console.log('median bill=' + med(out.map((r) => r.billDelta)) + ' down=' + out.filter((r) => r.billDelta < 0).length + '/' + out.length);
