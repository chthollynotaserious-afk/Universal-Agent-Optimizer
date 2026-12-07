/**
 * Multi-provider model pricing & usage normalization table.
 * Supports DeepSeek (peak/off-peak), OpenAI, Anthropic, Google Gemini, and Local LLMs,
 * while maintaining full compatibility with legacy Denia token-ledger & tool-cost-attribution callers.
 */

import { readFileSync } from 'node:fs';

export const ZERO_BUCKETS = Object.freeze({
  cacheMiss: 0,
  cacheHit: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
});

const USD_TO_CNY_APPROX = 7.2;

function per1M(cacheMiss, cacheHit, output, { cacheWrite = cacheMiss, reasoning = output } = {}) {
  return { cacheMiss, cacheHit, cacheWrite, output, reasoning };
}

export const DEFAULT_PRICE_TABLE = {
  version: '2026-11-14-universal-v1',
  currency: 'USD',
  symbol: '$',
  unit: 'per_1m_tokens',
  peakMultiplier: 1,
  peakWindows: [],
  peakWeekdays: [],
  holidays: [],
  defaultModel: 'deepseek-chat',
  models: {
    // DeepSeek (USD standard; peak/off-peak can be configured per table)
    'deepseek-chat': {
      label: 'DeepSeek Chat / V3',
      provider: 'deepseek',
      off: per1M(0.27, 0.07, 1.10),
    },
    'deepseek-flash': {
      label: 'DeepSeek Flash (CNY-compat alias)',
      provider: 'deepseek',
      estimated: true,
      off: per1M(1.0 / USD_TO_CNY_APPROX, 0.25 / USD_TO_CNY_APPROX, 4.0 / USD_TO_CNY_APPROX),
      peak: per1M(2.0 / USD_TO_CNY_APPROX, 0.5 / USD_TO_CNY_APPROX, 8.0 / USD_TO_CNY_APPROX),
    },
    'deepseek-reasoner': {
      label: 'DeepSeek Reasoner (R1)',
      provider: 'deepseek',
      off: per1M(0.55, 0.14, 2.19),
    },
    // OpenAI
    'gpt-4o': {
      label: 'OpenAI GPT-4o',
      provider: 'openai',
      off: per1M(2.50, 1.25, 10.00),
    },
    'gpt-4o-mini': {
      label: 'OpenAI GPT-4o mini',
      provider: 'openai',
      off: per1M(0.15, 0.075, 0.60),
    },
    'gpt-4.1': {
      label: 'OpenAI GPT-4.1',
      provider: 'openai',
      off: per1M(2.00, 0.50, 8.00),
    },
    'o3-mini': {
      label: 'OpenAI o3-mini',
      provider: 'openai',
      off: per1M(1.10, 0.55, 4.40),
    },
    // Anthropic (cacheWrite carries 1.25x 5-min write surcharge; cacheHit carries 0.1x discount)
    'claude-sonnet-4': {
      label: 'Anthropic Claude Sonnet 4',
      provider: 'anthropic',
      off: per1M(3.00, 0.30, 15.00, { cacheWrite: 3.75 }),
    },
    'claude-3-5-haiku': {
      label: 'Anthropic Claude 3.5 Haiku',
      provider: 'anthropic',
      off: per1M(0.80, 0.08, 4.00, { cacheWrite: 1.00 }),
    },
    'claude-opus-4': {
      label: 'Anthropic Claude Opus 4',
      provider: 'anthropic',
      off: per1M(15.00, 1.50, 75.00, { cacheWrite: 18.75 }),
    },
    // Google Gemini
    'gemini-2.5-flash': {
      label: 'Google Gemini 2.5 Flash',
      provider: 'gemini',
      off: per1M(0.15, 0.0375, 0.60, { reasoning: 3.50 }),
    },
    'gemini-2.5-pro': {
      label: 'Google Gemini 2.5 Pro',
      provider: 'gemini',
      off: per1M(1.25, 0.3125, 10.00),
    },
    // Local / Free
    'local-llm': {
      label: 'Local Self-Hosted LLM',
      provider: 'local',
      off: per1M(0, 0, 0),
    },
  },
};

/**
 * Legacy CNY price table compatible with original Denia DeepSeek off-peak/peak schedule (00:00-08:00 off-peak, else 2x).
 */
export const LEGACY_CNY_PRICE_TABLE = {
  version: '2026-11-11-cny-legacy',
  currency: 'CNY',
  symbol: '¥',
  unit: 'per_1m_tokens',
  peakMultiplier: 2,
  peakWindows: ['08:00-24:00'],
  peakWeekdays: [0, 1, 2, 3, 4, 5, 6],
  holidays: [],
  defaultModel: 'deepseek-flash',
  models: {
    'deepseek-flash': {
      label: 'DeepSeek Flash (CNY)',
      provider: 'deepseek',
      off: per1M(1.0, 0.25, 4.0),
      peak: per1M(2.0, 0.5, 8.0),
    },
  },
};

const nonNegInt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/**
 * Normalize usage objects from OpenAI, Anthropic, Gemini, DeepSeek, LiteLLM, or internal bucket format.
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return { ...ZERO_BUCKETS };

  // Already in canonical bucket shape
  if (
    Object.hasOwn(raw, 'cacheMiss')
    || Object.hasOwn(raw, 'cacheHit')
    || Object.hasOwn(raw, 'cacheWrite')
  ) {
    return {
      cacheMiss: nonNegInt(raw.cacheMiss),
      cacheHit: nonNegInt(raw.cacheHit),
      cacheWrite: nonNegInt(raw.cacheWrite),
      output: nonNegInt(raw.output ?? raw.outputTokens),
      reasoning: nonNegInt(raw.reasoning ?? raw.reasoningTokens),
    };
  }

  // Anthropic Messages can also include an OpenAI-shaped alias for its cache reads.
  const messagesUsage = raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null;
  const responsesDetails = messagesUsage ? null : (raw.input_tokens_details
    ?? (raw.input_tokens != null ? raw.prompt_tokens_details ?? (raw.cached_tokens != null ? raw : null) : null));
  if (responsesDetails == null && (Object.hasOwn(raw, 'input_tokens') || messagesUsage)) {
    return {
      cacheMiss: nonNegInt(raw.input_tokens),
      cacheHit: nonNegInt(raw.cache_read_input_tokens),
      cacheWrite: nonNegInt(raw.cache_creation_input_tokens),
      output: nonNegInt(raw.output_tokens),
      reasoning: nonNegInt(raw.thinking_tokens ?? raw.reasoning_tokens),
    };
  }

  // Gemini format
  if (Object.hasOwn(raw, 'promptTokenCount') || Object.hasOwn(raw, 'candidatesTokenCount')) {
    const promptTotal = nonNegInt(raw.promptTokenCount);
    const cached = Math.min(promptTotal, nonNegInt(raw.cachedContentTokenCount));
    return {
      cacheMiss: Math.max(0, promptTotal - cached),
      cacheHit: cached,
      cacheWrite: 0,
      output: nonNegInt(raw.candidatesTokenCount),
      reasoning: nonNegInt(raw.thoughtsTokenCount),
    };
  }

  // Chat Completions and Responses both count cache reads and writes in total input.
  if (
    responsesDetails != null
    || Object.hasOwn(raw, 'prompt_tokens')
    || Object.hasOwn(raw, 'completion_tokens')
    || Object.hasOwn(raw, 'inputTokens')
    || raw.prompt_cache_miss_tokens != null
    || raw.prompt_cache_hit_tokens != null
  ) {
    const details = responsesDetails ?? raw.prompt_tokens_details;
    const explicitMiss = raw.prompt_cache_miss_tokens;
    const explicitHit = raw.prompt_cache_hit_tokens ?? details?.cached_tokens ?? raw.cached_tokens ?? raw.cachedTokens;
    // DashScope reports these as aliases of the same count, included in prompt_tokens.
    const reportedWrite = details?.cache_write_tokens ?? details?.cache_creation_input_tokens;
    const detailedWrite = nonNegInt(reportedWrite);
    const promptTotal = nonNegInt(
      raw.prompt_tokens ?? raw.inputTokens ?? raw.input_tokens
      ?? (nonNegInt(explicitHit) + nonNegInt(explicitMiss) + detailedWrite)
    );
    const cacheHit = explicitHit == null && explicitMiss != null
      ? Math.max(0, promptTotal - nonNegInt(explicitMiss) - detailedWrite)
      : Math.min(promptTotal, nonNegInt(explicitHit));
    const includedWrite = Math.min(promptTotal - cacheHit, detailedWrite);
    const cacheMiss = promptTotal - cacheHit - includedWrite;
    const reportedCompletion = raw.completion_tokens ?? raw.outputTokens ?? raw.output_tokens;
    const reportedReasoning = nonNegInt(
      raw.completion_tokens_details?.reasoning_tokens
      ?? raw.output_tokens_details?.reasoning_tokens
      ?? raw.reasoning_tokens
      ?? raw.reasoningTokens
    );
    const completionTotal = nonNegInt(reportedCompletion ?? reportedReasoning);
    const reasoning = Math.min(completionTotal, reportedReasoning);
    return {
      cacheMiss,
      cacheHit,
      cacheWrite: reportedWrite == null ? nonNegInt(raw.cache_creation_tokens) : includedWrite,
      output: Math.max(0, completionTotal - reasoning),
      reasoning,
    };
  }

  return {
    cacheMiss: nonNegInt(raw.input),
    cacheHit: 0,
    cacheWrite: 0,
    output: nonNegInt(raw.output),
    reasoning: nonNegInt(raw.reasoning),
  };
}

export function addBuckets(a = ZERO_BUCKETS, b = ZERO_BUCKETS) {
  return {
    cacheMiss: (Number(a?.cacheMiss) || 0) + (Number(b?.cacheMiss) || 0),
    cacheHit: (Number(a?.cacheHit) || 0) + (Number(b?.cacheHit) || 0),
    cacheWrite: (Number(a?.cacheWrite) || 0) + (Number(b?.cacheWrite) || 0),
    output: (Number(a?.output) || 0) + (Number(b?.output) || 0),
    reasoning: (Number(a?.reasoning) || 0) + (Number(b?.reasoning) || 0),
  };
}

export function inputTokensOf(buckets) {
  if (!buckets) return 0;
  return (Number(buckets.cacheMiss) || 0)
    + (Number(buckets.cacheHit) || 0)
    + (Number(buckets.cacheWrite) || 0);
}

export function totalTokensOf(buckets) {
  if (!buckets) return 0;
  return inputTokensOf(buckets)
    + (Number(buckets.output) || 0)
    + (Number(buckets.reasoning) || 0);
}

function parseWindow(win) {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(String(win || '').trim());
  if (!m) return null;
  return {
    startMin: Number(m[1]) * 60 + Number(m[2]),
    endMin: Number(m[3]) * 60 + Number(m[4]),
  };
}

const priceClocks = new Map();
function priceClock(date, timeZone) {
  if (!timeZone) {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return { dateKey: `${date.getFullYear()}-${month}-${day}`, weekday: date.getDay(), minutes: date.getHours() * 60 + date.getMinutes() };
  }
  if (!priceClocks.has(timeZone)) {
    priceClocks.set(timeZone, new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }));
  }
  const parts = Object.fromEntries(priceClocks.get(timeZone).formatToParts(date).map(({ type, value }) => [type, value]));
  const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    dateKey,
    weekday: new Date(`${dateKey}T00:00:00Z`).getUTCDay(),
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

export function isPeakAt(at = Date.now(), table = DEFAULT_PRICE_TABLE) {
  const windows = Array.isArray(table?.peakWindows) ? table.peakWindows : [];
  if (windows.length === 0) return false;
  const timestamp = Number(at);
  const d = new Date(Number.isFinite(timestamp) ? timestamp : Date.now());
  const { dateKey, weekday, minutes } = priceClock(d, table?.timeZone);
  if (Array.isArray(table?.holidays) && table.holidays.includes(dateKey)) return false;
  const weekdays = Array.isArray(table?.peakWeekdays) ? table.peakWeekdays : [0, 1, 2, 3, 4, 5, 6];
  if (weekdays.length > 0 && !weekdays.includes(weekday)) return false;
  for (const w of windows) {
    const parsed = parseWindow(w);
    if (!parsed) continue;
    if (minutes >= parsed.startMin && minutes < parsed.endMin) return true;
  }
  return false;
}

function findExactCaseInsensitive(models, target) {
  if (!target) return null;
  if (models[target]) return models[target];
  const lower = target.toLowerCase();
  for (const [k, entry] of Object.entries(models)) {
    if (k.toLowerCase() === lower) return entry;
  }
  return null;
}

function isPriceStrict() {
  return process.env.UAO_PRICE_STRICT === '1';
}

function finiteRate(v, label, id) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n) || n < 0) {
    throw new Error(`UAO_PRICE_TABLE: invalid ${label} for model "${id}": ${JSON.stringify(v)}`);
  }
  return n;
}

// Accepts { cacheMiss, cacheHit, cacheWrite, output } (USD per 1M tokens) or an
// OpenRouter-style pricing object { prompt, completion, input_cache_read, input_cache_write }
// (string/number USD per single token, scaled x1e6 here); the latter may sit under `pricing`.
function parseExternalEntry(id, raw, { allowProviders = true } = {}) {
  if (!raw || typeof raw !== 'object') throw new Error(`UAO_PRICE_TABLE: entry for "${id}" must be an object`);
  // Optional second dimension: { providers: { "<node>": <pricing> } }. Top-level pricing = model wildcard
  // (falls back to the first provider when absent).
  let providers = null;
  if (allowProviders && raw.providers && typeof raw.providers === 'object') {
    providers = {};
    for (const [name, pr] of Object.entries(raw.providers)) {
      providers[name] = parseExternalEntry(`${id}@${name}`, pr, { allowProviders: false });
    }
  }
  const hasTop = raw.pricing || ['prompt', 'completion', 'cacheMiss', 'output'].some((k) => Object.hasOwn(raw, k));
  if (providers && !hasTop) {
    const first = Object.values(providers)[0];
    if (!first) throw new Error(`UAO_PRICE_TABLE: entry for "${id}" has empty providers and no pricing`);
    return { ...first, label: `${id} (UAO_PRICE_TABLE)`, providers };
  }
  const p = raw.pricing && typeof raw.pricing === 'object' ? raw.pricing : raw;
  let miss; let hit; let write; let out;
  if (Object.hasOwn(p, 'prompt') || Object.hasOwn(p, 'completion')) {
    const k = 1e6;
    miss = finiteRate(p.prompt, 'prompt', id) * k;
    out = finiteRate(p.completion, 'completion', id) * k;
    hit = p.input_cache_read !== undefined ? finiteRate(p.input_cache_read, 'input_cache_read', id) * k : miss;
    write = p.input_cache_write !== undefined ? finiteRate(p.input_cache_write, 'input_cache_write', id) * k : miss;
  } else {
    miss = finiteRate(p.cacheMiss, 'cacheMiss', id);
    out = finiteRate(p.output, 'output', id);
    hit = p.cacheHit !== undefined ? finiteRate(p.cacheHit, 'cacheHit', id) : miss;
    write = p.cacheWrite !== undefined ? finiteRate(p.cacheWrite, 'cacheWrite', id) : miss;
  }
  return {
    label: `${id} (UAO_PRICE_TABLE)`,
    provider: 'custom',
    off: per1M(miss, hit, out, { cacheWrite: write }),
    ...(providers ? { providers } : {}),
  };
}

let envCache = { path: null, models: null };

/** Load models from the file named by UAO_PRICE_TABLE. Throws on any failure; cached per path. */
export function loadEnvPriceModels() {
  const path = process.env.UAO_PRICE_TABLE;
  if (!path) return null;
  if (envCache.path === path) return envCache.models;
  let json;
  try {
    json = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`UAO_PRICE_TABLE: cannot load "${path}": ${err.message}`);
  }
  const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : null;
  const models = {};
  if (list) {
    for (const item of list) {
      if (!item || typeof item.id !== 'string') throw new Error('UAO_PRICE_TABLE: array entries need a string "id"');
      const node = typeof item.provider === 'string' && item.provider ? item.provider : null;
      const parsed = parseExternalEntry(item.id, item);
      if (!node) {
        models[item.id] = { ...parsed, ...(models[item.id]?.providers ? { providers: models[item.id].providers } : {}) };
      } else {
        const cur = models[item.id] || { ...parsed, label: `${item.id} (UAO_PRICE_TABLE)` };
        models[item.id] = { ...cur, providers: { ...(cur.providers || {}), [node]: parsed } };
      }
    }
  } else if (json && typeof json === 'object') {
    for (const [id, raw] of Object.entries(json)) models[id] = parseExternalEntry(id, raw);
  } else {
    throw new Error(`UAO_PRICE_TABLE: "${path}" must contain a JSON object`);
  }
  envCache = { path, models };
  return models;
}

const mergedCache = new WeakMap();
function effectiveModels(base) {
  const env = loadEnvPriceModels();
  if (!env) return base;
  const hit = mergedCache.get(base);
  if (hit && hit.env === env) return hit.merged;
  const merged = { ...base, ...env };
  mergedCache.set(base, { env, merged });
  return merged;
}

// ---- (model, provider) resolution -------------------------------------------------------------
// Lookup order: (model, provider) exact -> model wildcard (top-level entry) -> vendor hint (model-profile.js).
const observedProviders = new Map(); // model key -> upstream node name actually serving it
const spreadWarned = new Set();
const pricingMetrics = { pricingProviderSpread: 0 };
const modelKey = (m) => String(m || '').trim().toLowerCase();

/** Record the node that actually answered (OpenRouter top-level `provider`); next resolution uses its price. */
export function observeProvider(model, provider) {
  const k = modelKey(model);
  const p = typeof provider === 'string' ? provider.trim() : '';
  if (!k || !p) return false;
  observedProviders.set(k, p);
  return true;
}
export function getObservedProvider(model) { return observedProviders.get(modelKey(model)) || null; }
export function resetProviderState() { observedProviders.clear(); spreadWarned.clear(); pricingMetrics.pricingProviderSpread = 0; }
export function getPricingMetrics() { return { ...pricingMetrics }; }

function providerEntry(entry, provider) {
  const map = entry?.providers;
  if (!map || !provider) return null;
  if (map[provider]) return map[provider];
  const lower = String(provider).toLowerCase();
  for (const [k, e] of Object.entries(map)) if (k.toLowerCase() === lower) return e;
  return null;
}

/** Max/min price ratio across the model's nodes (wildcard + providers), over miss/hit/output. 1 = no spread. */
export function providerPriceSpread(entry) {
  if (!entry?.providers) return 1;
  const nodes = [entry, ...Object.values(entry.providers)].map((e) => e?.off).filter(Boolean);
  let spread = 1;
  for (const f of ['cacheMiss', 'cacheHit', 'output']) {
    const v = nodes.map((n) => Number(n[f])).filter((x) => x > 0);
    if (v.length > 1) spread = Math.max(spread, Math.max(...v) / Math.min(...v));
  }
  return spread;
}

const SPREAD_LIMIT = 2;
function noteSpread(model, entry) {
  const spread = providerPriceSpread(entry);
  if (spread <= SPREAD_LIMIT) return;
  const k = modelKey(model);
  if (spreadWarned.has(k)) return;
  spreadWarned.add(k);
  pricingMetrics.pricingProviderSpread += 1;
  console.warn(`[uao] price spread: model "${model}" has providers priced ${spread.toFixed(1)}x apart (${Object.keys(entry.providers).join(', ')}); `
    + 'provider unknown so a conservative price is used as an estimate. Set the provider or UAO_MODEL_PROFILE.');
}

/** Unknown provider: take the node with the highest cache discount (miss/hit) -> the most prefix-protective profile.
 *  Wrongly choosing output-first would rewrite history and break the cache; wrongly choosing cache-protect only saves a bit less. */
function mostConservativeNode(entry) {
  const disc = (e) => { const o = e?.off; return o && o.cacheHit > 0 ? o.cacheMiss / o.cacheHit : 0; };
  let best = entry;
  for (const e of Object.values(entry.providers)) if (disc(e) > disc(best)) best = e;
  return best === entry ? entry : { ...best, providers: entry.providers };
}

/** Pick the provider-specific price when the provider is known; otherwise warn on a wide spread and keep the wildcard. */
export function applyProvider(entry, model, provider, allowObservedProvider = true) {
  if (!entry?.providers) return { entry, providerResolved: false };
  const p = provider || (allowObservedProvider ? getObservedProvider(model) : null);
  const hit = providerEntry(entry, p);
  if (hit) return { entry: { ...hit, providers: entry.providers }, providerResolved: true, provider: p };
  noteSpread(model, entry);
  return { entry: mostConservativeNode(entry), providerResolved: false };
}

function resolveModelEntry(model, table = DEFAULT_PRICE_TABLE, provider = null, accounting = false) {
  const r = resolveBase(model, table, accounting);
  if (r.unknownModel) return r;
  const a = applyProvider(r.entry, model, provider, !accounting);
  // Billing must agree with judging. When the provider is unknown, applyProvider already handed back
  // the most cache-discounting node (mostConservativeNode) so the profile resolver stays prefix-safe;
  // dropping that here would price the session at the top-level (often cheapest) sheet instead - we
  // would then judge conservatively but bill optimistically, which is the worst of both worlds.
  const tableProvider = r.entry?.provider;
  const providerMismatch = Boolean((provider || accounting) && tableProvider && tableProvider !== 'custom'
    && modelKey(tableProvider) !== modelKey(provider));
  const unmatchedProvider = !a.providerResolved && (Boolean(r.entry?.providers) || providerMismatch);
  return a.providerResolved
    ? { ...r, entry: a.entry, provider: a.provider, estimated: r.estimated || Boolean(a.entry.estimated) }
    : { ...r, entry: a.entry, unmatchedProvider, estimated: r.estimated || unmatchedProvider };
}

function resolveBase(model, table = DEFAULT_PRICE_TABLE, accounting = false) {
  const models = effectiveModels(table?.models || DEFAULT_PRICE_TABLE.models);
  const key = String(model || '').trim();
  if (key && models[key]) return { entry: models[key], estimated: Boolean(models[key].estimated) };

  if (key) {
    const tagMatch = /:([a-z0-9._-]+)$/i.exec(key);
    const routingTag = tagMatch ? tagMatch[1].toLowerCase() : null;
    if (routingTag === 'free') {
      const vendor = key.includes('/') ? key.split('/')[0].toLowerCase() : 'openrouter';
      return {
        entry: {
          label: `${key} (Free tier)`,
          provider: vendor === 'google' ? 'gemini' : vendor,
          off: per1M(0, 0, 0),
        },
        estimated: false,
      };
    }

    const withoutTag = tagMatch ? key.slice(0, tagMatch.index) : key;
    const leaf = withoutTag.includes('/') ? withoutTag.split('/').pop() : withoutTag;
    const dotNormalizedLeaf = leaf.replace(/(\d+)\.(\d+)/g, '$1-$2');
    const hasRoutingTag = Boolean(routingTag);

    for (const candidate of [withoutTag, leaf, dotNormalizedLeaf]) {
      const exact = findExactCaseInsensitive(models, candidate);
      if (exact) return { entry: exact, estimated: hasRoutingTag || Boolean(exact.estimated) };
    }

    // Longest-key-first fuzzy match so specific variants (e.g. "gpt-4o-mini")
    // always win over shorter prefixes (e.g. "gpt-4o").
    const sortedEntries = Object.entries(models).sort((a, b) => b[0].length - a[0].length);
    const needles = [leaf.toLowerCase(), dotNormalizedLeaf.toLowerCase()];

    for (const [candidate, entry] of sortedEntries) {
      const candLower = candidate.toLowerCase();
      if (!accounting && needles.some((n) => n.startsWith(candLower))) {
        return { entry, estimated: true };
      }
    }
    for (const [candidate, entry] of sortedEntries) {
      const candLower = candidate.toLowerCase();
      if (!accounting && needles.some((n) => n.includes(candLower))) {
        return { entry, estimated: true };
      }
    }
  }

  if (!accounting && isPriceStrict()) {
    throw new Error(`UAO_PRICE_STRICT=1: no price entry for model "${key}"; inject one via UAO_PRICE_TABLE or a custom price table`);
  }
  const fallbackKey = table?.defaultModel || 'deepseek-chat';
  return {
    entry: models[fallbackKey] || Object.values(models)[0],
    estimated: Boolean(key),
    unknownModel: true,
  };
}

export function ratesAt(model, at = Date.now(), table = DEFAULT_PRICE_TABLE, provider = null, accounting = false) {
  const { entry, estimated, unknownModel = false, unmatchedProvider = false } = resolveModelEntry(model, table, provider, accounting);
  const peak = isPeakAt(at, table);
  const base = entry?.off || per1M(0, 0, 0);
  const mult = peak ? (Number(table?.peakMultiplier) || 1) : 1;
  const selected = peak && entry?.peak
    ? entry.peak
    : {
        cacheMiss: base.cacheMiss * mult,
        cacheHit: base.cacheHit * mult,
        cacheWrite: (base.cacheWrite ?? base.cacheMiss) * mult,
        output: base.output * mult,
        reasoning: (base.reasoning ?? base.output) * mult,
      };
  return {
    tier: peak ? 'peak' : 'off',
    estimated,
    unknownModel,
    unmatchedProvider,
    ...selected,
  };
}

export function getUpstreamUsageCost(rawUsage) {
  const rawCostVal = rawUsage && typeof rawUsage === 'object'
    ? (rawUsage.cost ?? rawUsage.total_cost)
    : undefined;
  const hasUpstreamCost = (typeof rawCostVal === 'number'
    || (typeof rawCostVal === 'string' && rawCostVal.trim() !== ''))
    && Number.isFinite(Number(rawCostVal))
    && Number(rawCostVal) >= 0;
  return hasUpstreamCost ? Number(rawCostVal) : null;
}

export function hasUsageReport(usage) {
  return Boolean(usage && typeof usage === 'object' && !Array.isArray(usage) && Object.keys(usage).length);
}

function hasBillableTokenUsage(usage) {
  if (!hasUsageReport(usage)) return false;
  const count = (value) => {
    const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
    return numeric && Number.isFinite(Number(value)) && Number(value) >= 0;
  };
  if (['cacheMiss', 'cacheHit', 'cacheWrite'].some((key) => Object.hasOwn(usage, key))) {
    return [usage.cacheMiss, usage.cacheHit, usage.cacheWrite].some(count)
      && count(usage.output ?? usage.outputTokens);
  }
  if (Object.hasOwn(usage, 'promptTokenCount') || Object.hasOwn(usage, 'candidatesTokenCount')) {
    return count(usage.promptTokenCount) && count(usage.candidatesTokenCount);
  }
  const prompt = usage.prompt_tokens ?? usage.inputTokens ?? usage.input_tokens;
  const completion = usage.completion_tokens ?? usage.outputTokens ?? usage.output_tokens;
  const completeSplit = count(usage.prompt_cache_hit_tokens) && count(usage.prompt_cache_miss_tokens);
  return ((count(prompt) || completeSplit) && count(completion))
    || (count(usage.input) && count(usage.output));
}

// On a direct route, a response's provider label may name the model vendor rather than the site that bills.
const directProviders = new Set(['deepseek', 'byteplus', 'dashscope']);
export function accountingProvider(provider, upstreamProvider) {
  const route = modelKey(provider);
  if (route === 'deepseek-official') return 'deepseek';
  return directProviders.has(route) ? route : upstreamProvider || provider || null;
}

export function priceUsage(rawUsage, { model, at = Date.now(), table = DEFAULT_PRICE_TABLE, provider = null, accounting = false } = {}) {
  const buckets = normalizeUsage(rawUsage);
  const rates = ratesAt(model, at, table, provider, accounting);
  const scale = 1 / 1_000_000;
  const upstreamCost = getUpstreamUsageCost(rawUsage);
  const hasUpstreamCost = upstreamCost !== null;
  const unavailable = accounting && (!hasBillableTokenUsage(rawUsage) || rates.unknownModel || rates.unmatchedProvider);
  const rateCost = (tokens, rate) => {
    if (unavailable) return null;
    return upstreamCost === 0 ? 0 : tokens * rate * scale;
  };

  const cost = {
    cacheMiss: rateCost(buckets.cacheMiss, rates.cacheMiss),
    cacheHit: rateCost(buckets.cacheHit, rates.cacheHit),
    cacheWrite: rateCost(buckets.cacheWrite, rates.cacheWrite),
    output: rateCost(buckets.output, rates.output),
    reasoning: rateCost(buckets.reasoning, rates.reasoning),
    total: null,
    costSource: hasUpstreamCost ? 'upstream' : unavailable ? 'unavailable' : 'table',
  };
  const tableTotal = unavailable ? null : cost.cacheMiss + cost.cacheHit + cost.cacheWrite + cost.output + cost.reasoning;
  cost.total = hasUpstreamCost ? upstreamCost : tableTotal;
  return { buckets, rates, cost };
}

export function createPriceTable(overrides = {}) {
  return {
    ...DEFAULT_PRICE_TABLE,
    ...overrides,
    models: {
      ...DEFAULT_PRICE_TABLE.models,
      ...(overrides.models || {}),
    },
  };
}
