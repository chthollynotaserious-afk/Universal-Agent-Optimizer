// 发布验收 A–G 共用的统计口径(与 docs/BENCHMARK.md §7 一字不差)。
// 分位数一律用 pos=(n-1)*p 线性插值(type-7),严禁 arr[Math.floor(n*p)] 那种取整下标法。

export function quantile(values, p) {
  const xs = [...values].sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const pos = (xs.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, xs.length - 1);
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}

export function median(values) {
  return quantile(values, 0.5);
}

export function quartiles(values) {
  return {
    median: quantile(values, 0.5),
    q1: quantile(values, 0.25),
    q3: quantile(values, 0.75),
    iqr: quantile(values, 0.75) - quantile(values, 0.25),
  };
}

// 被禁止的写法,只用于反证(证明判据不是蒙对的)
export function quantileFloorIndex(values, p) {
  const xs = [...values].sort((a, b) => a - b);
  return xs[Math.floor(xs.length * p)];
}

// 95% 置信区间: mean ± 1.96 * sd / sqrt(n), sd 用 n-1 分母(样本标准差)
export function ci95(deltas) {
  const n = deltas.length;
  if (n < 2) throw new Error(`ci95 needs at least 2 samples (got ${n})`);
  const mean = deltas.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(deltas.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1));
  const half = (1.96 * sd) / Math.sqrt(n);
  return {
    n,
    mean,
    sd,
    half,
    lo: mean - half,
    hi: mean + half,
    significant: mean - half > 0 || mean + half < 0,
  };
}
