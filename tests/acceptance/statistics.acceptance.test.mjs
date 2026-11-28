// 判据 D + E —— 统计口径(发布前必须与文档一致)
// D: 分位数 pos=(n-1)*p 线性插值。样本 [1,2,3,4] 必须给出 median 2.5 / q1 1.75 / q3 3.25,
//    即禁止 arr[Math.floor(n*p)] 那种下标取整法(它会给 q1=2 / q3=4)。
// E: 95% 置信区间 mean ± 1.96*sd/sqrt(n),sd 用 n-1 分母。
//    [-0.5,-0.1,0.3,-0.2] → 跨 0,significant=false;[-0.5,-0.4,-0.6,-0.45] → 全负,significant=true。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { quantile, quartiles, quantileFloorIndex, ci95 } from './support/stats.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('D1 quartiles of [1,2,3,4] are 1.75 / 2.5 / 3.25', () => {
  const s = [1, 2, 3, 4];
  assert.equal(quantile(s, 0.5), 2.5);
  assert.equal(quantile(s, 0.25), 1.75);
  assert.equal(quantile(s, 0.75), 3.25);
  assert.equal(quartiles(s).iqr, 1.5);
});

test('D2 the forbidden floor-index method gives different (wrong) answers', () => {
  const s = [1, 2, 3, 4];
  assert.equal(quantileFloorIndex(s, 0.25), 2);
  assert.equal(quantileFloorIndex(s, 0.75), 4);
  assert.notEqual(quantile(s, 0.25), quantileFloorIndex(s, 0.25));
  assert.notEqual(quantile(s, 0.75), quantileFloorIndex(s, 0.75));
});

test('D3 interpolated quantiles match the standard odd/even cases', () => {
  assert.equal(quantile([1, 2, 3, 4, 5], 0.25), 2);
  assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(quantile([1, 2, 3, 4, 5], 0.75), 4);
  assert.equal(quantile([7], 0.5), 7);
  assert.equal(quantile([7], 0.25), 7);
  assert.equal(quantile([0, 10], 0.5), 5);
  assert.equal(quantile([10, 0, 5], 0.5), 5, 'unsorted input is handled');
  assert.ok(quantile([1, 2, 3, 4, 5, 6], 0.25) === 2.25 && quantile([1, 2, 3, 4, 5, 6], 0.75) === 4.75);
});

test('E1 [-0.5,-0.1,0.3,-0.2] is NOT significant (interval crosses zero)', () => {
  const c = ci95([-0.5, -0.1, 0.3, -0.2]);
  assert.equal(c.n, 4);
  assert.equal(c.mean, -0.125);
  // Σ(x-mean)² = 0.375² + 0.025² + 0.425² + 0.075² = 0.3275 → sd = sqrt(0.3275/3)
  assert.ok(Math.abs(c.sd - Math.sqrt(0.3275 / 3)) < 1e-12, `sd=${c.sd}`);
  assert.ok(Math.abs(c.half - (1.96 * c.sd / 2)) < 1e-12, `half=${c.half}`);
  assert.ok(c.lo < 0 && c.hi > 0, `interval ${c.lo}..${c.hi} should straddle 0`);
  assert.equal(c.significant, false);
});

test('E2 [-0.5,-0.4,-0.6,-0.45] IS significant (strictly negative)', () => {
  const c = ci95([-0.5, -0.4, -0.6, -0.45]);
  assert.equal(c.mean, -0.4875);
  // Σ(x-mean)² = 0.021875 → sd = sqrt(0.021875/3) = 0.0853912..., half = 1.96·sd/√4
  assert.ok(Math.abs(c.sd - Math.sqrt(0.021875 / 3)) < 1e-12, `sd=${c.sd}`);
  assert.ok(Math.abs(c.half - 0.0836834312553367) < 1e-12, `half=${c.half}`);
  assert.ok(c.hi < 0, `interval upper bound ${c.hi} must stay below 0`);
  assert.equal(c.significant, true);
});

test('E3 sd uses the n-1 denominator (sample, not population)', () => {
  const xs = [2, 4, 4, 4, 5, 5, 7, 9];
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sample = Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1));
  const population = Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / xs.length);
  const c = ci95(xs);
  assert.equal(population, 2, 'classic example: population sd is exactly 2');
  assert.ok(Math.abs(sample - 2.138089935299395) < 1e-12, `sample sd=${sample}`);
  assert.ok(Math.abs(c.sd - sample) < 1e-12, `sd=${c.sd} != sample ${sample}`);
  assert.notEqual(c.sd, population);
});

test('E4 docs and tests share one definition', () => {
  const doc = fs.readFileSync(path.join(REPO, 'docs', 'BENCHMARK.md'), 'utf8');
  assert.match(doc, /\(n − 1\) \* p|\(n - 1\) \* p/, 'docs must state the (n-1)*p position rule');
  assert.match(doc, /Math\.floor\(n \* p\)/, 'docs must call out the forbidden method');
  assert.match(doc, /1\.96 \* sd \/ Math\.sqrt\(n\)/, 'docs must state the CI half-width');
  assert.match(doc, /n − 1` denominator|n - 1` denominator/, 'docs must state the sample-sd denominator');
});
