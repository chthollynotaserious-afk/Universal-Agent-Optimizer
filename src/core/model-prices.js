/**
 * Multi-provider model pricing & usage normalization table.
 * Supports DeepSeek (peak/off-peak), OpenAI, Anthropic, Google Gemini, and Local LLMs,
 * while maintaining full compatibility with legacy Denia token-ledger & tool-cost-attribution callers.
 */

import { readFileSync } from 'node:fs';

export const BILL_UNITS = Object.freeze([
  'token',
  'search_call',
  'image',
  'cache_storage',
  'discount',
]);

export const PRICE_SOURCES = Object.freeze([
  'official_page',
  'bill_verified',
  'bill_inferred',
  'source_code_unverified',
  'custom',
]);

export const CN_PUBLIC_HOLIDAYS_2026 = Object.freeze([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07',
]);

export const ZERO_BUCKETS = Object.freeze({
  cacheMiss: 0,
  cacheHit: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
});

function per1M(cacheMiss, cacheHit, output, { cacheWrite = cacheMiss, reasoning = output } = {}) {
  return { cacheMiss, cacheHit, cacheWrite, output, reasoning };
}

export const DEFAULT_PRICE_TABLE = {
  version: '2026-12-02-universal-v2',
  price_version: '2026-12-02-universal-v2',
  effective_from: '2026-11-14',
  source: 'official_page',
  currency: 'USD',
  symbol: '$',
  unit: 'per_1m_tokens',
  timezone: 'UTC',
  peakMultiplier: 1,
  peakWindows: [],
  peakWeekdays: [],
  holidays: [],
  defaultModel: 'deepseek-chat',
  unitPrices: {
    search_call: {},
    image: {},
    cache_storage: {},
    discount: {},
  },
  models: {
    // DeepSeek (USD standard; peak/off-peak can be configured per table or model schedule)
    'deepseek-chat': {
      label: 'DeepSeek Chat / V3',
      provider: 'deepseek',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(0.27, 0.07, 1.10),
    },
    'deepseek-flash': {
      label: 'DeepSeek Flash (USD public reference)',
      provider: 'deepseek',
      effective_from: '2026-11-04',
      source: 'official_page',
      currency: 'USD',
      off: per1M(0.15, 0.003, 0.60),
    },
    'deepseek-v4-pro': {
      label: 'DeepSeek V4 Pro (USD public reference)',
      provider: 'deepseek',
      effective_from: '2026-11-04',
      source: 'official_page',
      currency: 'USD',
      off: per1M(0.625, 0.021, 1.875),
    },
    'deepseek-reasoner': {
      label: 'DeepSeek Reasoner (R1)',
      provider: 'deepseek',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(0.55, 0.14, 2.19),
    },
    // OpenAI
    'gpt-4o': {
      label: 'OpenAI GPT-4o',
      provider: 'openai',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(2.50, 1.25, 10.00),
    },
    'gpt-4o-mini': {
      label: 'OpenAI GPT-4o mini',
      provider: 'openai',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(0.15, 0.075, 0.60),
    },
    'gpt-4.1': {
      label: 'OpenAI GPT-4.1',
      provider: 'openai',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(2.00, 0.50, 8.00),
    },
    'o3-mini': {
      label: 'OpenAI o3-mini',
      provider: 'openai',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(1.10, 0.55, 4.40),
    },
    // Anthropic (cacheWrite carries 1.25x 5-min write surcharge; cacheHit carries 0.1x discount)
    'claude-sonnet-4': {
      label: 'Anthropic Claude Sonnet 4',
      provider: 'anthropic',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(3.00, 0.30, 15.00, { cacheWrite: 3.75 }),
    },
    'claude-3-5-haiku': {
      label: 'Anthropic Claude 3.5 Haiku',
      provider: 'anthropic',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(0.80, 0.08, 4.00, { cacheWrite: 1.00 }),
    },
    'claude-opus-4': {
      label: 'Anthropic Claude Opus 4',
      provider: 'anthropic',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(15.00, 1.50, 75.00, { cacheWrite: 18.75 }),
    },
    // Google Gemini
    'gemini-2.5-flash': {
      label: 'Google Gemini 2.5 Flash',
      provider: 'gemini',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(0.15, 0.0375, 0.60, { reasoning: 3.50 }),
    },
    'gemini-2.5-pro': {
      label: 'Google Gemini 2.5 Pro',
      provider: 'gemini',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(1.25, 0.3125, 10.00),
    },
    // Local / Free
    'local-llm': {
      label: 'Local Self-Hosted LLM',
      provider: 'local',
      effective_from: '2026-11-14',
      source: 'official_page',
      currency: 'USD',
      off: per1M(0, 0, 0),
    },
  },
};

/**
 * Public CNY DeepSeek schedule with explicit Asia/Shanghai timezone and public CN holidays.
 */
export const CNY_DEEPSEEK_PRICE_TABLE = {
  version: '2026-11-04-deepseek-cny',
  price_version: '2026-11-04-deepseek-cny',
  effective_from: '2026-11-04',
  source: 'official_page',
  currency: 'CNY',
  symbol: '¥',
  unit: 'per_1m_tokens',
  timezone: 'Asia/Shanghai',
  peakMultiplier: 2,
  peakWindows: ['09:00-12:00', '14:00-18:00'],
  peakWeekdays: [1, 2, 3, 4, 5],
  holidays: CN_PUBLIC_HOLIDAYS_2026,
  defaultModel: 'deepseek-flash',
  unitPrices: {
    search_call: {},
    image: {},
    cache_storage: {},
    discount: {},
  },
  models: {
    'deepseek-flash': {
      label: 'DeepSeek Flash (CNY)',
      provider: 'deepseek',
      effective_from: '2026-11-04',
      source: 'official_page',
      currency: 'CNY',
      off: per1M(1.0, 0.02, 4.0),
    },
    'deepseek-v4-pro': {
      label: 'DeepSeek V4 Pro (CNY)',
      provider: 'deepseek',
      effective_from: '2026-11-04',
      source: 'official_page',
      currency: 'CNY',
      off: per1M(4.5, 0.15, 13.5),
    },
  },
};

/**
 * Legacy CNY price table preserved for backward compatibility with existing tests.
 * Uses timezone: 'local' to match historical local-time callers; new tables should specify an IANA timezone.
 */
export const LEGACY_CNY_PRICE_TABLE = {
  version: '2026-11-11-cny-legacy',
  price_version: '2026-11-11-cny-legacy',
  effective_from: '2026-11-11',
  source: 'official_page',
  currency: 'CNY',
  symbol: '¥',
  unit: 'per_1m_tokens',
  timezone: 'local',
  peakMultiplier: 2,
  peakWindows: ['08:00-24:00'],
  peakWeekdays: [0, 1, 2, 3, 4, 5, 6],
  holidays: [],
  defaultModel: 'deepseek-flash',
  unitPrices: {
    search_call: {},
    image: {},
    cache_storage: {},
    discount: {},
  },
  models: {
    'deepseek-flash': {
      label: 'DeepSeek Flash (CNY)',
      provider: 'deepseek',
      effective_from: '2026-11-11',
      source: 'official_page',
      currency: 'CNY',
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

  // Anthropic format: input_tokens excludes cache_read and cache_creation
  if (Object.hasOwn(raw, 'input_tokens') || Object.hasOwn(raw, 'cache_read_input_tokens')) {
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

  // OpenAI / DeepSeek / LiteLLM format
  if (
    Object.hasOwn(raw, 'prompt_tokens')
    || Object.hasOwn(raw, 'completion_tokens')
    || Object.hasOwn(raw, 'inputTokens')
  ) {
    const promptTotal = nonNegInt(raw.prompt_tokens ?? raw.inputTokens);
    const explicitMiss = raw.prompt_cache_miss_tokens;
    const explicitHit = raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cachedTokens;
    const cacheHit = explicitHit !== undefined ? Math.min(promptTotal, nonNegInt(explicitHit)) : 0;
    const cacheMiss = explicitMiss !== undefined
      ? nonNegInt(explicitMiss)
      : Math.max(0, promptTotal - cacheHit);
    const reasoning = nonNegInt(
      raw.completion_tokens_details?.reasoning_tokens
      ?? raw.reasoning_tokens
      ?? raw.reasoningTokens
    );
    const completionTotal = nonNegInt(raw.completion_tokens ?? raw.outputTokens);
    const output = Math.max(0, completionTotal - reasoning);
    return {
      cacheMiss,
      cacheHit,
      cacheWrite: nonNegInt(raw.cacheWrite ?? raw.cache_creation_tokens),
      output,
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

const WEEKDAY_MAP = Object.freeze({
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
});

const tzFormatters = new Map();
function getTzFormatter(timeZone) {
  let fmt = tzFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    tzFormatters.set(timeZone, fmt);
  }
  return fmt;
}

function zonedParts(ts, timeZone = 'UTC') {
  const d = new Date(Number.isFinite(Number(ts)) ? Number(ts) : Date.now());
  if (timeZone === 'local') {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return {
      dateStr: `${y}-${m}-${day}`,
      weekday: d.getDay(),
      hour: d.getHours(),
      minute: d.getMinutes(),
    };
  }
  const parts = {};
  for (const p of getTzFormatter(timeZone).formatToParts(d)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const rawHour = Number(parts.hour);
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAY_MAP[parts.weekday] ?? d.getUTCDay(),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(parts.minute) || 0,
  };
}

function parseWindow(win) {
  if (Array.isArray(win) && win.length >= 2) {
    const startH = Number(win[0]);
    const endH = Number(win[1]);
    if (Number.isFinite(startH) && Number.isFinite(endH)) {
      return { startMin: startH * 60, endMin: endH * 60 };
    }
    return null;
  }
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(String(win || '').trim());
  if (!m) return null;
  return {
    startMin: Number(m[1]) * 60 + Number(m[2]),
    endMin: Number(m[3]) * 60 + Number(m[4]),
  };
}

export function isPeakAt(at = Date.now(), table = DEFAULT_PRICE_TABLE, scheduleOverride = null) {
  const cfg = scheduleOverride ? { ...table, ...scheduleOverride } : (table || DEFAULT_PRICE_TABLE);
  const windows = Array.isArray(cfg?.peakWindows) ? cfg.peakWindows : [];
  if (windows.length === 0) return false;

  const timezone = typeof cfg?.timezone === 'string' && cfg.timezone.trim()
    ? cfg.timezone.trim()
    : 'UTC';
  const { dateStr, weekday, hour, minute } = zonedParts(at, timezone);

  const holidays = Array.isArray(cfg?.holidays) ? cfg.holidays : [];
  if (holidays.includes(dateStr)) return false;

  const rawWeekdays = Array.isArray(cfg?.peakWeekdays) ? cfg.peakWeekdays : [0, 1, 2, 3, 4, 5, 6];
  const weekdays = rawWeekdays.map((w) => (Number(w) === 7 ? 0 : Number(w)));
  if (weekdays.length > 0 && !weekdays.includes(weekday)) return false;

  const mins = hour * 60 + minute;
  for (const w of windows) {
    const parsed = parseWindow(w);
    if (!parsed) continue;
    if (mins >= parsed.startMin && mins < parsed.endMin) return true;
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
    + 'provider unknown so the model-level price is used and the profile may be wrong. Set the provider or UAO_MODEL_PROFILE.');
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
export function applyProvider(entry, model, provider) {
  if (!entry?.providers) return { entry, providerResolved: false, providerEstimated: Boolean(provider && entry?.provider && provider !== entry.provider) };
  const p = provider || getObservedProvider(model);
  const hit = providerEntry(entry, p);
  if (hit) return { entry: { ...hit, providers: entry.providers }, providerResolved: true, provider: p, providerEstimated: !provider };
  noteSpread(model, entry);
  return { entry: mostConservativeNode(entry), providerResolved: false, providerEstimated: true };
}

function resolveModelEntry(model, table = DEFAULT_PRICE_TABLE, provider = null, opts = {}) {
  const r = resolveBase(model, table, opts);
  if (r.unknownModel && !r.entry) return r;
  const a = applyProvider(r.entry, model, provider);
  // Billing must agree with judging. When the provider is unknown, applyProvider already handed back
  // the most cache-discounting node (mostConservativeNode) so the profile resolver stays prefix-safe;
  // dropping that here would price the session at the top-level (often cheapest) sheet instead - we
  // would then judge conservatively but bill optimistically, which is the worst of both worlds.
  const estimated = r.estimated || a.providerEstimated === true;
  return { ...r, entry: a.entry, estimated,
    priceStatus: estimated ? 'estimated' : r.priceStatus,
    ...(a.providerResolved ? { provider: a.provider } : {}) };
}

function resolveBase(model, table = DEFAULT_PRICE_TABLE, opts = {}) {
  const models = effectiveModels(table?.models || DEFAULT_PRICE_TABLE.models);
  const key = String(model || '').trim();
  if (key && models[key]) return { entry: models[key], estimated: false, priceStatus: 'known', matchType: 'exact' };

  if (key) {
    const tagMatch = /:([a-z0-9._-]+)$/i.exec(key);
    const routingTag = tagMatch ? tagMatch[1].toLowerCase() : null;
    if (routingTag === 'free') {
      const vendor = key.includes('/') ? key.split('/')[0].toLowerCase() : 'openrouter';
      return {
        entry: {
          label: `${key} (Free tier)`,
          provider: vendor === 'google' ? 'gemini' : vendor,
          effective_from: table?.effective_from || null,
          source: 'official_page',
          currency: table?.currency || 'USD',
          off: per1M(0, 0, 0),
        },
        estimated: false,
        priceStatus: 'known',
        matchType: 'free_tier',
      };
    }

    const withoutTag = tagMatch ? key.slice(0, tagMatch.index) : key;
    const leaf = withoutTag.includes('/') ? withoutTag.split('/').pop() : withoutTag;
    const dotNormalizedLeaf = leaf.replace(/(\d+)\.(\d+)/g, '$1-$2');
    const hasRoutingTag = Boolean(routingTag);

    for (const candidate of [withoutTag, leaf, dotNormalizedLeaf]) {
      const exact = findExactCaseInsensitive(models, candidate);
      if (exact) {
        return {
          entry: exact,
          estimated: hasRoutingTag,
          priceStatus: hasRoutingTag ? 'estimated' : 'known',
          matchType: hasRoutingTag ? 'routing_tag' : 'exact',
        };
      }
    }

    // Longest-key-first fuzzy match so specific variants (e.g. "gpt-4o-mini")
    // always win over shorter prefixes (e.g. "gpt-4o").
    const sortedEntries = Object.entries(models).sort((a, b) => b[0].length - a[0].length);
    const needles = [leaf.toLowerCase(), dotNormalizedLeaf.toLowerCase()];

    for (const [candidate, entry] of sortedEntries) {
      const candLower = candidate.toLowerCase();
      if (needles.some((n) => n.startsWith(candLower))) {
        return { entry, estimated: true, priceStatus: 'estimated', matchType: 'fuzzy' };
      }
    }
    for (const [candidate, entry] of sortedEntries) {
      const candLower = candidate.toLowerCase();
      if (needles.some((n) => n.includes(candLower))) {
        return { entry, estimated: true, priceStatus: 'estimated', matchType: 'fuzzy' };
      }
    }
  }

  if (isPriceStrict()) {
    throw new Error(`UAO_PRICE_STRICT=1: no price entry for model "${key}"; inject one via UAO_PRICE_TABLE or a custom price table`);
  }

  const explicitFallback = String(opts?.fallbackModel || process.env.UAO_PRICE_FALLBACK || '').trim();
  if (explicitFallback) {
    const fbEntry = findExactCaseInsensitive(models, explicitFallback);
    if (fbEntry) {
      return {
        entry: fbEntry,
        estimated: true,
        unknownModel: true,
        priceStatus: 'estimated',
        matchType: 'fallback',
        fallbackModel: explicitFallback,
      };
    }
  }

  return {
    entry: null,
    estimated: Boolean(key),
    unknownModel: true,
    priceStatus: 'UNKNOWN',
    matchType: 'unknown',
  };
}

export function ratesAt(model, at = Date.now(), table = DEFAULT_PRICE_TABLE, provider = null, opts = {}) {
  const {
    entry,
    estimated,
    unknownModel = false,
    priceStatus = 'known',
    matchType = 'exact',
    fallbackModel = null,
  } = resolveModelEntry(model, table, provider, opts);

  const tableVersion = table?.price_version || table?.version || 'UNKNOWN';
  const tableCurrency = table?.currency || 'UNKNOWN';
  const schedule = entry?.schedule ? { ...table, ...entry.schedule } : table;
  const timezone = (typeof schedule?.timezone === 'string' && schedule.timezone.trim())
    ? schedule.timezone.trim()
    : 'UTC';

  if (!entry || priceStatus === 'UNKNOWN') {
    return {
      tier: 'unknown',
      estimated: Boolean(estimated),
      unknownModel: true,
      priceStatus: 'UNKNOWN',
      matchType,
      currency: tableCurrency,
      price_version: tableVersion,
      effective_from: null,
      source: 'UNKNOWN',
      timezone,
      cacheMiss: null,
      cacheHit: null,
      cacheWrite: null,
      output: null,
      reasoning: null,
    };
  }

  const peak = isPeakAt(at, schedule);
  const base = entry.off || {};
  const mult = peak ? (Number(schedule?.peakMultiplier) || 1) : 1;
  const peakEntry = peak && entry.peak ? entry.peak : null;
  const rate = (bucket, fallback = base[bucket]) =>
    peakEntry?.[bucket] ?? (metric(fallback) ? Number(fallback) * mult : null);
  const selected = {
    cacheMiss: rate('cacheMiss'),
    cacheHit: rate('cacheHit'),
    cacheWrite: rate('cacheWrite', base.cacheWrite ?? base.cacheMiss),
    output: rate('output'),
    reasoning: rate('reasoning', base.reasoning ?? base.output),
  };
  return {
    tier: peak ? 'peak' : 'off',
    estimated,
    unknownModel,
    priceStatus,
    matchType,
    ...(fallbackModel ? { fallbackModel } : {}),
    currency: entry.currency || tableCurrency,
    price_version: entry.price_version || tableVersion,
    effective_from: entry.effective_from || table?.effective_from || null,
    source: entry.source || table?.source || 'official_page',
    timezone,
    ...selected,
  };
}

function metric(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
    && Number.isFinite(Number(value)) && Number(value) >= 0;
}

export function hasCompleteUsage(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const optional = (...values) => values.every(value => value === undefined || metric(value));
  if ('cacheMiss' in raw || 'cacheHit' in raw || 'cacheWrite' in raw) {
    return metric(raw.cacheMiss) && metric(raw.output ?? raw.outputTokens)
      && optional(raw.cacheHit, raw.cacheWrite, raw.reasoning ?? raw.reasoningTokens);
  }
  if ('input_tokens' in raw || 'cache_read_input_tokens' in raw) {
    return metric(raw.input_tokens) && metric(raw.output_tokens)
      && optional(raw.cache_read_input_tokens, raw.cache_creation_input_tokens, raw.thinking_tokens ?? raw.reasoning_tokens);
  }
  if ('promptTokenCount' in raw || 'candidatesTokenCount' in raw) {
    return metric(raw.promptTokenCount) && metric(raw.candidatesTokenCount)
      && optional(raw.cachedContentTokenCount, raw.thoughtsTokenCount);
  }
  if ('prompt_tokens' in raw || 'completion_tokens' in raw || 'inputTokens' in raw) {
    return metric(raw.prompt_tokens ?? raw.inputTokens) && metric(raw.completion_tokens ?? raw.outputTokens)
      && optional(raw.prompt_cache_miss_tokens, raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cachedTokens,
        raw.cache_creation_tokens, raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens ?? raw.reasoningTokens);
  }
  return metric(raw.input) && metric(raw.output) && optional(raw.reasoning);
}

export function priceUsage(rawUsage, { model, at = Date.now(), table = DEFAULT_PRICE_TABLE, provider = null, fallbackModel = null } = {}) {
  const buckets = normalizeUsage(rawUsage);
  const rates = ratesAt(model, at, table, provider, { fallbackModel });
  const scale = 1 / 1_000_000;

  const rawCostVal = rawUsage && typeof rawUsage === 'object'
    ? (rawUsage.cost ?? rawUsage.total_cost)
    : undefined;
  const explicitCurrency = typeof rawUsage?.currency === 'string' && /^[A-Z]{3}$/.test(rawUsage.currency)
    ? rawUsage.currency : null;
  const upstreamCurrency = explicitCurrency ?? (provider === 'openrouter' ? 'USD'
    : (rates.priceStatus !== 'UNKNOWN' && rateCurrencyKnown(rates.currency) ? rates.currency : 'UNKNOWN'));
  const hasUpstreamCost = metric(rawCostVal) && (Number(rawCostVal) === 0 || upstreamCurrency !== 'UNKNOWN');
  const upstreamCost = hasUpstreamCost ? Number(rawCostVal) : null;
  const usagePresent = hasCompleteUsage(rawUsage);
  const pricesComplete = Object.entries(buckets).every(([key, count]) => count === 0 || metric(rates[key]));

  if (!hasUpstreamCost && (rates.priceStatus === 'UNKNOWN' || !usagePresent || !pricesComplete || !rateCurrencyKnown(rates.currency))) {
    return {
      bill_unit: 'token',
      currency: rates.currency,
      price_version: rates.price_version,
      usageMissing: !usagePresent,
      buckets,
      rates,
      cost: {
        cacheMiss: 'UNKNOWN',
        cacheHit: 'UNKNOWN',
        cacheWrite: 'UNKNOWN',
        output: 'UNKNOWN',
        reasoning: 'UNKNOWN',
        total: 'UNKNOWN',
        costSource: 'UNKNOWN',
        estimated: false,
        matchType: rates.matchType,
      },
    };
  }

  const isEstimated = !hasUpstreamCost && Boolean(rates.estimated || rates.priceStatus === 'estimated');
  const priceBucket = key => {
    if (upstreamCost === 0 || buckets[key] === 0) return 0;
    if (!usagePresent || !metric(rates[key]) || (hasUpstreamCost && upstreamCurrency !== rates.currency)) return 'UNKNOWN';
    return buckets[key] * rates[key] * scale;
  };
  const cost = {
    cacheMiss: priceBucket('cacheMiss'),
    cacheHit: priceBucket('cacheHit'),
    cacheWrite: priceBucket('cacheWrite'),
    output: priceBucket('output'),
    reasoning: priceBucket('reasoning'),
    total: 0,
    costSource: hasUpstreamCost ? 'upstream' : (isEstimated ? 'estimated' : 'table'),
    estimated: isEstimated,
    matchType: rates.matchType,
  };
  cost.total = hasUpstreamCost ? upstreamCost : cost.cacheMiss + cost.cacheHit + cost.cacheWrite + cost.output + cost.reasoning;
  return {
    bill_unit: 'token',
    currency: hasUpstreamCost ? upstreamCurrency : rates.currency,
    price_version: rates.price_version,
    usageMissing: !usagePresent,
    buckets,
    rates,
    cost,
  };
}

function rateCurrencyKnown(currency) {
  return typeof currency === 'string' && /^[A-Z]{3}$/.test(currency);
}

function unknownBillResult(billUnit, item, table, reason) {
  return {
    bill_unit: billUnit,
    key: item?.sku || item?.model || item?.key || 'unknown',
    currency: item?.currency || table?.currency || 'UNKNOWN',
    price_version: table?.price_version || table?.version || 'UNKNOWN',
    cost: 'UNKNOWN',
    dataSource: 'UNKNOWN',
    unknownPrice: true,
    reason,
  };
}

/**
 * Price a single billing item across independent bill_units:
 *   token | search_call | image | cache_storage | discount
 * Missing unit price or invalid quantity returns cost: 'UNKNOWN' (never 0).
 */
export function priceBillItem(item = {}, { at = Date.now(), table = DEFAULT_PRICE_TABLE, provider = null, fallbackModel = null } = {}) {
  const billUnit = String(item?.bill_unit || 'token').trim();
  if (!BILL_UNITS.includes(billUnit)) {
    return unknownBillResult(billUnit, item, table, 'unsupported_bill_unit');
  }
  if (billUnit === 'token') {
    return priceUsage(item?.usage ?? item, {
      model: item?.model,
      at,
      table,
      provider,
      fallbackModel,
    });
  }

  const version = table?.price_version || table?.version || 'UNKNOWN';
  const currency = item?.currency || table?.currency || 'UNKNOWN';
  const key = String(item?.sku || item?.model || item?.key || '').trim();

  if (billUnit === 'discount') {
    const rawAmt = item?.amount ?? item?.cost ?? item?.value;
    const n = Number(rawAmt);
    if (rawAmt === undefined || rawAmt === null || rawAmt === '' || !Number.isFinite(n)) {
      return unknownBillResult('discount', item, table, 'missing_discount_amount');
    }
    return {
      bill_unit: 'discount',
      key: key || 'discount',
      currency,
      price_version: version,
      cost: n > 0 ? -n : n,
      dataSource: item?.source || 'table',
      unknownPrice: false,
    };
  }

  const unitMap = table?.unitPrices?.[billUnit] || {};
  const entry = key ? unitMap[key] : null;
  const rawPrice = item?.unitPrice ?? (typeof entry === 'number' ? entry : entry?.unitPrice);
  const unitPrice = Number(rawPrice);
  if (rawPrice === undefined || rawPrice === null || rawPrice === '' || !Number.isFinite(unitPrice) || unitPrice < 0) {
    return unknownBillResult(billUnit, item, table, 'missing_unit_price');
  }

  let quantity = item?.quantity;
  if (billUnit === 'cache_storage' && quantity === undefined && item?.tokens !== undefined && item?.hours !== undefined) {
    const tok = Number(item.tokens);
    const hrs = Number(item.hours);
    if (Number.isFinite(tok) && tok >= 0 && Number.isFinite(hrs) && hrs >= 0) {
      quantity = (tok / 1_000_000) * hrs;
    }
  }
  const qty = Number(quantity);
  if (quantity === undefined || quantity === null || quantity === '' || !Number.isFinite(qty) || qty < 0) {
    return unknownBillResult(billUnit, item, table, 'missing_quantity');
  }

  return {
    bill_unit: billUnit,
    key: key || billUnit,
    currency: (typeof entry === 'object' && entry?.currency) || currency,
    price_version: (typeof entry === 'object' && entry?.price_version) || version,
    effective_from: (typeof entry === 'object' && entry?.effective_from) || table?.effective_from || null,
    source: (typeof entry === 'object' && entry?.source) || table?.source || 'official_page',
    unitPrice,
    quantity: qty,
    cost: unitPrice * qty,
    dataSource: 'table',
    unknownPrice: false,
  };
}

export function createPriceTable(overrides = {}) {
  const version = overrides.price_version || overrides.version || DEFAULT_PRICE_TABLE.version;
  return {
    ...DEFAULT_PRICE_TABLE,
    ...overrides,
    version,
    price_version: version,
    models: {
      ...DEFAULT_PRICE_TABLE.models,
      ...(overrides.models || {}),
    },
    unitPrices: {
      ...DEFAULT_PRICE_TABLE.unitPrices,
      ...(overrides.unitPrices || {}),
    },
  };
}
