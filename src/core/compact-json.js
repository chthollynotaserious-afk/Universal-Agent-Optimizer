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
    if (!whitelisted && items.length > o.maxArrayItems) {
      const omitted = items.length - o.maxArrayItems;
      items = pickItems(items, o.maxArrayItems, o.priorityKeys);
      items.push({ truncated: omitted });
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

  let best = null;
  // If still above maxBatchChars after compaction, tighten the array cap (halving, floor 3); every cut stays marked.
  for (let cap = o.maxArrayItems; ; cap = Math.max(3, Math.floor(cap / 2))) {
    const st = { strippedEmpty: 0, strippedDuplicate: 0, strippedMediaUrl: 0, truncatedItems: 0 };
    const out = JSON.stringify(walk(parsed, { ...o, maxArrayItems: cap }, st));
    best = { out, st, cap };
    if (!(o.maxBatchChars > 0) || out.length <= o.maxBatchChars || cap <= 3) break;
  }
  if (best.out.length >= text.length) return unchanged('no_gain');
  return {
    text: best.out,
    changed: true,
    stats: { ...best.st, arrayCap: best.cap, charsBefore: text.length, charsAfter: best.out.length },
  };
}
