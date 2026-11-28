/**
 * Lossless-by-construction JSON slimming for tool outputs (runs BEFORE the retention / compressor step).
 *
 * Only keys the reader could re-derive are removed, and anything cut is made explicit:
 *   1. object keys whose value is `false`, "", [] or {} (after children were cleaned)   [never inside arrays: positional]
 *   2. duplicate text-like keys (text / plain / plain_text / tail) -> one copy kept
 *      (identical value, or `tail` that is a suffix of an already-kept text field)
 *   3. media URL aliases (thumbnail_url / preview_url / download_url / raw_url / original_url ...) equal to a sibling url
 *   4. arrays longer than maxArrayItems -> highest-priority items kept (original order), plus a trailing
 *      `{"truncated": <omitted count>}` marker. Priority = item carries one of priorityKeys with a truthy value.
 *   5. pretty-print whitespace
 * maxBatchChars = total character budget of the slimmed result: when exceeded, items are dropped lowest priority first
 *    (priority items last, later items first, every non-whitelisted array keeps >= 1 item), each cut array carrying/raising its
 *    {"truncated": n} marker.
 * Keys in `stripKeys` are never removed and arrays under them are never truncated.
 * Non-JSON input, or JSON with integers beyond 2^53 (would not round-trip), is returned unchanged.
 */

export const DEFAULT_STRIP_KEYS = ['ok', 'success', 'error', 'errors', 'is_error', 'isError', 'status', 'code', 'id'];
export const DEFAULT_PRIORITY_KEYS = ['error', 'errors', 'warning', 'warnings', 'failed', 'fatal', 'exception'];

const TEXT_KEYS = ['text', 'plain', 'plain_text', 'tail'];
const URL_KEYS = ['url', 'media_url', 'src'];
const URL_ALIAS = /^(thumb(nail)?|preview|download|raw|original|full|file)_?url$/i;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEmpty = (v) => v === false || v === '' || (Array.isArray(v) && v.length === 0)
  || (isPlainObject(v) && Object.keys(v).length === 0);

function pickItems(arr, max, priorityKeys) {
  const idx = arr.map((_, i) => i);
  const hot = (v) => isPlainObject(v) && priorityKeys.some((k) => v[k] !== undefined && v[k] !== null && !isEmpty(v[k]) && v[k] !== 0);
  const ranked = [...idx].sort((a, b) => (hot(arr[b]) ? 1 : 0) - (hot(arr[a]) ? 1 : 0) || a - b);
  return ranked.slice(0, max).sort((a, b) => a - b).map((i) => arr[i]);
}

function walk(v, o, st, whitelisted = false) {
  if (Array.isArray(v)) {
    let items = v.map((x) => walk(x, o, st));
    if (whitelisted) st.protectedArrays.add(items);
    if (!whitelisted && items.length > o.maxArrayItems) {
      const omitted = items.length - o.maxArrayItems;
      items = pickItems(items, o.maxArrayItems, o.priorityKeys);
      const marker = { truncated: omitted };
      st.markers.add(marker);
      items.push(marker);
      st.truncatedItems += omitted;
    }
    return items;
  }
  if (!isPlainObject(v)) return v;

  const out = {};
  const keptText = [];
  for (const [k, raw] of Object.entries(v)) {
    const keep = o.stripKeys.has(k);
    const val = walk(raw, o, st, keep);
    if (keep) { out[k] = val; continue; }
    if (isEmpty(val)) { st.strippedEmpty += 1; continue; }
    if (TEXT_KEYS.includes(k) && typeof val === 'string') {
      const dup = keptText.some((t) => t === val || (k === 'tail' && t.endsWith(val)));
      if (dup) { st.strippedDuplicate += 1; continue; }
      keptText.push(val);
    }
    if (URL_ALIAS.test(k) && typeof val === 'string' && URL_KEYS.some((u) => typeof v[u] === 'string' && v[u] === val)) {
      st.strippedMediaUrl += 1;
      continue;
    }
    out[k] = val;
  }
  return out;
}

/** Drop lowest-priority items (in place) until JSON.stringify(tree) fits o.maxBatchChars; returns the final text. */
function shrinkToBudget(tree, out, o, st) {
  const arrays = [];
  const collect = (v) => {
    if (Array.isArray(v)) {
      if (!st.protectedArrays.has(v)) arrays.push(v);
      v.forEach(collect);
    } else if (isPlainObject(v)) Object.values(v).forEach(collect);
  };
  collect(tree);
  const hot = (x) => isPlainObject(x) && o.priorityKeys.some((k) => x[k] !== undefined && x[k] !== null && !isEmpty(x[k]) && x[k] !== 0);
  const realItems = (a) => a.filter((x) => !st.markers.has(x));
  const cands = [];
  for (const arr of arrays) {
    const real = realItems(arr);
    real.forEach((item, i) => cands.push({ arr, item, hot: hot(item) ? 1 : 0, fromEnd: real.length - 1 - i }));
  }
  cands.sort((a, b) => a.hot - b.hot || a.fromEnd - b.fromEnd);
  const left = new Map(arrays.map((a) => [a, realItems(a).length]));
  const dropped = new Set();
  const touched = new Set();
  let est = out.length;
  for (const c of cands) {
    if (est <= o.maxBatchChars) break;
    if (left.get(c.arr) <= 1) continue; // every array keeps at least one item
    left.set(c.arr, left.get(c.arr) - 1);
    dropped.add(c.item);
    est -= JSON.stringify(c.item).length + 1;
    if (!touched.has(c.arr) && !c.arr.some((x) => st.markers.has(x))) est += 20; // new marker overhead
    touched.add(c.arr);
  }
  let any = false;
  for (const arr of arrays) {
    const gone = arr.filter((x) => dropped.has(x)).length;
    if (!gone) continue;
    any = true;
    st.truncatedItems += gone;
    const prior = arr.find((x) => st.markers.has(x));
    const marker = { truncated: gone + (prior ? prior.truncated : 0) };
    st.markers.add(marker);
    arr.splice(0, arr.length, ...arr.filter((x) => !dropped.has(x) && !st.markers.has(x)), marker);
  }
  const text = JSON.stringify(tree);
  // marker overhead is estimated above: re-run until it fits or nothing is left to drop
  return any && text.length > o.maxBatchChars ? shrinkToBudget(tree, text, o, st) : text;
}
/**
 * @returns {{text:string, changed:boolean, stats:object}}
 */
export function compactJsonText(text, options = {}) {
  const o = {
    maxArrayItems: Math.max(1, Number(options.maxArrayItems) || 20),
    maxBatchChars: Number(options.maxBatchChars) >= 0 ? Number(options.maxBatchChars) : 4000,
    stripKeys: new Set(options.stripKeys || DEFAULT_STRIP_KEYS),
    priorityKeys: options.priorityKeys || DEFAULT_PRIORITY_KEYS,
  };
  const unchanged = (reason) => ({ text, changed: false, stats: { skipped: reason } });
  if (typeof text !== 'string') return unchanged('not_string');
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return unchanged('not_json');
  if (/(?<![\w.])-?\d{16,}(?![\w.])/.test(trimmed)) return unchanged('unsafe_integer');
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return unchanged('not_json'); }

  const st = { strippedEmpty: 0, strippedDuplicate: 0, strippedMediaUrl: 0, truncatedItems: 0, protectedArrays: new WeakSet(), markers: new WeakSet() };
  const tree = walk(parsed, o, st);
  let out = JSON.stringify(tree);
  if (o.maxBatchChars > 0 && out.length > o.maxBatchChars) out = shrinkToBudget(tree, out, o, st);
  const best = { out, st };
  if (best.out.length >= text.length) return unchanged('no_gain');
  return {
    text: best.out,
    changed: true,
    stats: { strippedEmpty: st.strippedEmpty, strippedDuplicate: st.strippedDuplicate, strippedMediaUrl: st.strippedMediaUrl, truncatedItems: st.truncatedItems, arrayCap: o.maxArrayItems, charsBefore: text.length, charsAfter: best.out.length },
  };
}
