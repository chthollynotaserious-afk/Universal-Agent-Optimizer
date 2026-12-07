/**
 * Observed-hit-ratio freeze (cacheGuards)
 *
 * When a session is already served mostly from the provider's prompt cache (e.g. DeepSeek miss:hit price = 50x),
 * any rewrite of history turns cached tokens into misses. Once the observed cumulative hit ratio of a session
 * reaches the threshold, the optimizer stops lossy compression for that session.
 *
 * Config (all optional):
 *   cacheGuards.freezeOnObservedHitRatio  default 0.9   (<= 0 disables; env UAO_CACHE_FREEZE_RATIO overrides)
 *   cacheGuards.minInputForRatio          default 2000  (cumulative input tokens needed before the ratio counts)
 */

import { inputTokensOf, normalizeUsage } from './model-prices.js';

const has = (o, k) => o != null && Object.hasOwn(o, k) && o[k] !== undefined && o[k] !== null;

/**
 * The first matching field identifies reported cache coverage. Use the same token
 * buckets for the cache guard, proxy metrics and ledger.
 */
export const CACHE_USAGE_ADAPTERS = [
  {
    name: 'deepseek',
    match: (u) => has(u, 'prompt_cache_hit_tokens') || (has(u, 'prompt_tokens') && has(u, 'prompt_cache_miss_tokens')),
  },
  {
    name: 'anthropic',
    match: (u) => has(u, 'cache_read_input_tokens'),
  },
  {
    name: 'responses',
    match: (u) => has(u?.input_tokens_details, 'cached_tokens'),
  },
  {
    name: 'openai',
    match: (u) => has(u?.prompt_tokens_details, 'cached_tokens'),
  },
  {
    name: 'gemini',
    match: (u) => has(u, 'cachedContentTokenCount'),
  },
  {
    name: 'dashscope',
    match: (u) => has(u, 'cached_tokens'),
  },
  {
    name: 'legacy',
    match: (u) => has(u, 'cachedTokens') || has(u, 'cacheHit'),
  },
];

/** @returns {{input:number, cached:number, adapter:string} | null} null when the usage carries no cache field. */
export function extractCacheUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  for (const a of CACHE_USAGE_ADAPTERS) {
    if (a.match(usage)) {
      const buckets = normalizeUsage(usage);
      return { input: inputTokensOf(buckets), cached: buckets.cacheHit, adapter: a.name };
    }
  }
  return null;
}

export function resolveCacheGuards(config = {}, env = process.env) {
  const cfg = config || {};
  let ratio = Number.isFinite(Number(cfg.freezeOnObservedHitRatio)) && cfg.freezeOnObservedHitRatio !== undefined
    ? Number(cfg.freezeOnObservedHitRatio) : 0.9;
  const e = env?.UAO_CACHE_FREEZE_RATIO;
  if (e !== undefined && e !== '' && Number.isFinite(Number(e))) ratio = Number(e);
  const minInput = Number.isFinite(Number(cfg.minInputForRatio)) && cfg.minInputForRatio !== undefined
    ? Number(cfg.minInputForRatio) : 2000;
  return { freezeOnObservedHitRatio: ratio, minInputForRatio: minInput };
}
