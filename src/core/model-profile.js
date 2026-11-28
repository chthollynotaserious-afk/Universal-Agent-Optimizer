/**
 * Per-model optimization profiles.
 *
 * Instead of one global compression behaviour, the optimizer looks up a profile
 * for the model and takes a different path:
 *
 *   cache-protect  cache discount >= 3x   never rewrite history; tool output is replaced
 *                                         once before first send, then frozen
 *   output-first   output/input >= 10x    leave input alone; constrain output only
 *   aggressive     discount < 2x and      current behaviour (compress every request)
 *                  output ratio < 10x
 *
 * cache discount = cacheMiss rate / cacheHit rate; output ratio = output rate / cacheMiss rate.
 * Anything between the tiers (e.g. discount 2-3x) is treated as cache-protect: never rewriting
 * history is the conservative choice.
 *
 * Price tables may carry per-provider nodes; the node that actually served the last response (observeProvider) is used.
 * Override with UAO_MODEL_PROFILE="model=profile,vendor=profile" (e.g. "kimi-k3=output-first,gemini=cache-protect").
 */

import { DEFAULT_PRICE_TABLE, ratesAt, loadEnvPriceModels, applyProvider } from './model-prices.js';

/** UAO_REASONING_MAX_TOKENS=0|off|false|none => never touch the client's reasoning fields. */
function reasoningOff(v = process.env.UAO_REASONING_MAX_TOKENS) { return v !== undefined && /^(0|off|false|none|disabled?)$/i.test(String(v).trim()); }
function envInt(name, d) { const n = Number(process.env[name]); return process.env[name] && Number.isFinite(n) && n > 0 ? n : d; }

export const PROFILE_THRESHOLDS = Object.freeze({
  cacheDiscountProtect: 3,
  outputRatioFirst: 10,
  cacheDiscountAggressiveBelow: 2,
  outputRatioAggressiveBelow: 10,
});

export const OUTPUT_CONCISE_HINT = 'Answer concisely: no preamble, no restating the question, shortest complete answer.';

export const PROFILES = Object.freeze({
  'cache-protect': Object.freeze({
    name: 'cache-protect',
    toolOutput: 'freeze', // compress once before first send, then never touch again
    rewriteHistory: false,
    outputControl: null,
  }),
  'output-first': Object.freeze({
    name: 'output-first',
    toolOutput: 'none', // input side untouched
    rewriteHistory: false,
    outputControl: Object.freeze({ conciseHint: OUTPUT_CONCISE_HINT, maxTokens: 2048, reasoningEffort: 'low', reasoningMaxTokens: reasoningOff() ? 0 : envInt('UAO_REASONING_MAX_TOKENS', 512) }),
  }),
  aggressive: Object.freeze({
    name: 'aggressive',
    toolOutput: 'always', // legacy behaviour
    rewriteHistory: true,
    outputControl: null,
  }),
});

// Measured price ratios (USD per 1M). `null` = not measured, treated as "no evidence".
export const MEASURED_HINTS = Object.freeze([
  { match: /(^|\/)gemini-/i, cacheDiscount: 1.5 / 0.075, outputRatio: 7.5 / 1.5 }, // hydrogen 20x / 5x
  { match: /(^|\/)gpt-6/i, cacheDiscount: 0.10 / 0.01, outputRatio: null }, // luna 10x
  { match: /(^|\/)deepseek-/i, cacheDiscount: 0.89 / 0.20, outputRatio: null }, // 4.5x
  { match: /(^|\/)kimi-k3/i, cacheDiscount: null, outputRatio: 16 / 0.192 }, // 83x
  { match: /(^|\/)claude-/i, cacheDiscount: 1, outputRatio: null }, // ~1x measured
  { match: /(^|\/)glm-/i, cacheDiscount: 1, outputRatio: null }, // ~1x measured
  // Vendor-prefix hints (OpenRouter unit prices, 2026-11-28). Match "vendor/..." or the bare leaf family name.
  { match: /^xiaomi\/|(^|\/)mimo-/i, cacheDiscount: 50, outputRatio: null }, // ultraspeed 120x, flash 50x
  { match: /^meta\/|(^|\/)muse-/i, cacheDiscount: 20, outputRatio: null }, // ember 25x, wonder 20x
  { match: /^tencent\/|(^|\/)hy4-/i, cacheDiscount: 20, outputRatio: null }, // preview 20x, flash 23x
  { match: /^mistralai\/|(^|\/)mistral-/i, cacheDiscount: 10, outputRatio: null }, // small-2603 10x
  { match: /^x-ai\/|(^|\/)grok-/i, cacheDiscount: 4, outputRatio: null }, // grok-4.7 4x, grok-4.3 6.25x
  { match: /^minimax\/|(^|\/)minimax-/i, cacheDiscount: 1, outputRatio: 3 }, // no cache_read
  { match: /^bytedance-seed\/|(^|\/)seed-\d/i, cacheDiscount: 1, outputRatio: 5 }, // no cache_read
]);

export function classifyProfile({ cacheDiscount, outputRatio } = {}) {
  const d = Number.isFinite(cacheDiscount) || cacheDiscount === Infinity ? cacheDiscount : 1;
  const r = Number.isFinite(outputRatio) || outputRatio === Infinity ? outputRatio : 1;
  const T = PROFILE_THRESHOLDS;
  if (r >= T.outputRatioFirst) return 'output-first';
  if (d >= T.cacheDiscountProtect) return 'cache-protect';
  if (d < T.cacheDiscountAggressiveBelow && r < T.outputRatioAggressiveBelow) return 'aggressive';
  return 'cache-protect';
}

export function ratiosFromRates(rates) {
  const miss = Number(rates?.cacheMiss) || 0;
  const hit = Number(rates?.cacheHit) || 0;
  const out = Number(rates?.output) || 0;
  return {
    cacheDiscount: miss > 0 ? (hit > 0 ? miss / hit : Infinity) : 1,
    outputRatio: miss > 0 ? out / miss : 1,
  };
}

function leafOf(model) {
  const s = String(model || '').trim().toLowerCase().replace(/:[a-z0-9._-]+$/i, '');
  return s.includes('/') ? s.split('/').pop() : s;
}

/** Parse "a=cache-protect,b=aggressive" (or a plain object) into [[key, profileName], ...]. Throws on bad input. */
export function parseProfileOverrides(spec) {
  if (!spec) return [];
  const pairs = typeof spec === 'string'
    ? spec.split(/[,;]/).map((s) => s.trim()).filter(Boolean).map((s) => {
      const i = s.indexOf('=');
      if (i <= 0) throw new Error(`UAO_MODEL_PROFILE: expected "model=profile", got "${s}"`);
      return [s.slice(0, i).trim(), s.slice(i + 1).trim()];
    })
    : Object.entries(spec);
  for (const [k, v] of pairs) {
    if (!PROFILES[v]) throw new Error(`UAO_MODEL_PROFILE: unknown profile "${v}" for "${k}" (use ${Object.keys(PROFILES).join(' | ')})`);
    if (!k) throw new Error('UAO_MODEL_PROFILE: empty key');
  }
  return pairs;
}

function keyMatches(key, model) {
  const k = key.toLowerCase();
  const full = String(model || '').trim().toLowerCase();
  const leaf = leafOf(model);
  if (k === full || k === leaf) return 'exact';
  if (k.includes('*')) {
    const re = new RegExp(`^${k.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return re.test(full) || re.test(leaf) ? 'pattern' : null;
  }
  const vendor = full.includes('/') ? full.split('/')[0] : null;
  if (vendor === k || leaf.startsWith(`${k}-`)) return 'vendor';
  return null;
}

function overrideFor(model, pairs) {
  let best = null;
  for (const [k, v] of pairs) {
    const kind = keyMatches(k, model);
    if (kind === 'exact') return v;
    if (kind && !best) best = v;
  }
  return best;
}

function customPriceEntry(model, table) {
  const leaf = leafOf(model);
  const full = String(model || '').trim();
  const sources = [];
  const env = loadEnvPriceModels();
  if (env) sources.push(env);
  if (table?.models && table.models !== DEFAULT_PRICE_TABLE.models) {
    // only entries that differ from the built-in defaults count as caller-supplied
    const custom = {};
    for (const [id, e] of Object.entries(table.models)) {
      if (DEFAULT_PRICE_TABLE.models[id] !== e) custom[id] = e;
    }
    sources.push(custom);
  }
  for (const models of sources) {
    for (const id of [full, leaf]) {
      for (const [k, e] of Object.entries(models)) {
        if (k.toLowerCase() === id.toLowerCase()) return e;
      }
    }
  }
  return null;
}

/**
 * Resolve the profile for a model. Precedence:
 *   UAO_MODEL_PROFILE / overrides  >  caller-injected prices (UAO_PRICE_TABLE, custom table)
 *   >  measured vendor hints  >  built-in default table  >  cache-protect (no evidence: fail safe)
 */
export function resolveModelProfile(model, { table = DEFAULT_PRICE_TABLE, overrides, env = process.env, provider = null } = {}) {
  // programmatic overrides first so they beat the environment
  const ordered = [...parseProfileOverrides(overrides), ...parseProfileOverrides(env?.UAO_MODEL_PROFILE)];
  const forced = overrideFor(model, ordered);
  const make = (name, source, ratios = {}) => ({ ...PROFILES[name], source, ...ratios });
  if (forced) return make(forced, 'override');

  // price-table entries may carry per-provider nodes: (model, provider) exact -> model wildcard -> hints below
  const found = customPriceEntry(model, table);
  const picked = found ? applyProvider(found, String(model || '').trim(), provider) : null;
  const custom = picked?.entry;
  if (custom?.off) {
    const ratios = ratiosFromRates(custom.off);
    return make(classifyProfile(ratios), picked.providerResolved ? 'price-table:provider' : 'price-table', ratios);
  }

  const full = String(model || '').trim();
  const hint = MEASURED_HINTS.find((h) => h.match.test(full) || h.match.test(leafOf(full)));
  if (hint) {
    const ratios = { cacheDiscount: hint.cacheDiscount, outputRatio: hint.outputRatio };
    return make(classifyProfile(ratios), 'measured-hint', ratios);
  }

  try {
    const rates = ratesAt(full, Date.now(), table, provider);
    if (!rates.unknownModel) {
      const ratios = ratiosFromRates(rates);
      return make(classifyProfile(ratios), 'default-table', ratios);
    }
  } catch {
    // strict mode: no price evidence, fall through
  }
  // No price evidence at all. Pick the cache-friendly side: guessing "aggressive" on a model that
  // actually has a good cache discount rewrites history every turn and destroys the prefix cache
  // (measured up to +1670% bill), while guessing "cache-protect" on an aggressive model merely
  // saves less. The two mistakes are not symmetric, so absence of evidence is NOT evidence for
  // compression.
  return make('cache-protect', 'default');
}

/**
 * Apply a profile's output control to an OpenAI-style payload. Pure; returns a new payload.
 *  - max tokens: capped, a smaller client cap is kept.
 *  - reasoning: OpenRouter `reasoning:{max_tokens:N}` budget (N = reasoningMaxTokens, UAO_REASONING_MAX_TOKENS, default 512).
 *    Absent or effort-only client settings are replaced by the budget (effort cannot be combined with max_tokens);
 *    an explicit client `reasoning.max_tokens/enabled/exclude` or top-level `reasoning_effort` is never overridden.
 *    Providers that reject that shape are retried with `reasoning:{effort}` by the proxy (see downgradeReasoning).
 *    Escape hatch: UAO_REASONING_MAX_TOKENS=0 (or off/false/none) => reasoning fields pass through untouched
 *    (otherwise the default REPLACES a client's effort-only setting).
 *  - concise hint: appended to the tail of EVERY user message (deterministic + idempotent, so the history prefix stays stable).
 */
export function applyOutputControl(payload, outputControl) {
  if (!outputControl || !payload || typeof payload !== 'object') return payload;
  const out = { ...payload };
  const cap = Number(outputControl.maxTokens);
  if (Number.isFinite(cap) && cap > 0) {
    const field = out.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens';
    const cur = Number(out[field]);
    out[field] = Number.isFinite(cur) && cur > 0 ? Math.min(cur, cap) : cap;
  }
  const budget = Number(outputControl.reasoningMaxTokens);
  const r = out.reasoning;
  const passthrough = reasoningOff() || outputControl.reasoningMaxTokens === 0;
  const effortOnly = r && typeof r === 'object' && Object.keys(r).every((k) => k === 'effort');
  if (!passthrough && out.reasoning_effort === undefined && (r === undefined || effortOnly)) {
    if (Number.isFinite(budget) && budget > 0) out.reasoning = { max_tokens: Math.floor(budget) };
    else if (outputControl.reasoningEffort && r === undefined) out.reasoning = { effort: outputControl.reasoningEffort };
  }
  const hint = outputControl.conciseHint;
  if (hint && Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => {
      if (m?.role !== 'user') return m;
      if (typeof m.content === 'string') return m.content.endsWith(hint) ? m : { ...m, content: `${m.content}\n\n${hint}` };
      if (Array.isArray(m.content)) {
        const last = m.content[m.content.length - 1];
        if (last?.type === 'text' && typeof last.text === 'string' && last.text.endsWith(hint)) return m;
        return { ...m, content: [...m.content, { type: 'text', text: hint }] };
      }
      return m;
    });
  }
  return out;
}

/** Fallback for providers rejecting `reasoning.max_tokens`: swap to `reasoning:{effort}`. Returns null if not applicable. */
export function downgradeReasoning(payload, effort = 'low') {
  if (payload?.reasoning && typeof payload.reasoning === 'object' && payload.reasoning.max_tokens !== undefined) {
    return { ...payload, reasoning: { effort } };
  }
  return null;
}

const DEFAULT_PROTECTED_PATTERNS = Object.freeze([
  /\b[\w.-]*(?:trace|request|span|session|correlation|req)[-_ ]?id\b\s*[:=]\s*\S+/i, // TRACE_ID=...
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, // UUID
  /\b[0-9a-f]{32,64}\b/i, // md5 / sha1 / sha256 hex
  /\b[A-Za-z]:[\\/][^\s"'<>|]+/, // Windows path
  /(?:^|[\s"'=(])\/(?:[\w.@-]+\/)+[\w.@-]+/, // POSIX path
  /\bport\s*[:=]?\s*\d{2,5}\b/i, // port 8080
  /(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]):\d{2,5}\b/i, // host:port
]);

/**
 * Lines of `raw` that match a protected pattern (ID / path / port / hash) and are NOT
 * already present verbatim in `compressed`. Bounded so a log full of paths cannot
 * turn the "protection" into a copy of the original.
 */
export function missingProtectedLines(raw, compressed, { patterns = DEFAULT_PROTECTED_PATTERNS, maxLines = 40, maxLineChars = 400 } = {}) {
  const have = String(compressed ?? '');
  const seen = new Set();
  const out = [];
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.length > maxLineChars || seen.has(t)) continue;
    if (!patterns.some((p) => (typeof p === 'string' ? t.includes(p) : p.test(t)))) continue;
    seen.add(t);
    if (!have.includes(t)) out.push(t);
    if (out.length >= maxLines) break;
  }
  return out;
}

export const PROTECTED_BLOCK_HEADER = '[Protected lines (IDs/paths/ports/hashes) preserved verbatim:]';

/**
 * Like missingProtectedLines, but scans the RAW STRING instead of splitting on newlines.
 *
 * Why this exists: a single-line 10 KB JSON payload is one "line". The line-based scan above
 * skips anything longer than maxLineChars, so protection silently did nothing on exactly the
 * payloads (MCP dumps, minified JSON) where compression does the most damage.
 */
export function missingProtectedSpans(raw, compressed, {
  patterns = DEFAULT_PROTECTED_PATTERNS,
  maxSpans = 40,
  contextChars = 60,
  maxSpanChars = 400,
} = {}) {
  const src = String(raw ?? '');
  const have = String(compressed ?? '');
  const seen = new Set();
  const out = [];
  for (const p of patterns) {
    const flags = p.flags.includes('g') ? p.flags : `${p.flags}g`;
    const re = new RegExp(p.source, flags);
    let m = re.exec(src);
    while (m !== null) {
      const hit = m[0];
      if (hit.length === 0) {
        re.lastIndex += 1;
        m = re.exec(src);
        continue;
      }
      const start = Math.max(0, m.index - contextChars);
      const end = Math.min(src.length, m.index + hit.length + contextChars);
      const span = src.slice(start, end).replace(/\s+/g, ' ').trim();
      if (span && span.length <= maxSpanChars && !seen.has(span)) {
        seen.add(span);
        if (!have.includes(hit)) {
          out.push(span);
          if (out.length >= maxSpans) return out;
        }
      }
      if (re.lastIndex === m.index) re.lastIndex += 1;
      m = re.exec(src);
    }
  }
  return out;
}
