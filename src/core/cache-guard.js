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

const nn = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
const has = (o, k) => o != null && Object.hasOwn(o, k) && o[k] !== undefined && o[k] !== null;

/**
 * Adapter table: provider usage shape -> { input, cached }. First matching entry wins.
 *   deepseek   prompt_cache_hit_tokens                 input = prompt_tokens (or hit + miss)
 *   openai     prompt_tokens_details.cached_tokens     input = prompt_tokens        (OpenAI / OpenRouter)
 *   anthropic  cache_read_input_tokens                 input = input_tokens + cache_read + cache_creation
 *   responses  input_tokens_details.cached_tokens      input = input_tokens
 */
export const CACHE_USAGE_ADAPTERS = [
  {
    name: 'deepseek',
    match: (u) => has(u, 'prompt_cache_hit_tokens'),
    read: (u) => ({
      cached: nn(u.prompt_cache_hit_tokens),
      input: has(u, 'prompt_tokens') ? nn(u.prompt_tokens) : nn(u.prompt_cache_hit_tokens) + nn(u.prompt_cache_miss_tokens),
    }),
  },
  {
    name: 'anthropic',
    match: (u) => has(u, 'cache_read_input_tokens'),
    read: (u) => ({
      cached: nn(u.cache_read_input_tokens),
      input: nn(u.input_tokens) + nn(u.cache_read_input_tokens) + nn(u.cache_creation_input_tokens),
    }),
  },
  {
    name: 'openai',
    match: (u) => has(u?.prompt_tokens_details, 'cached_tokens'),
    read: (u) => ({ cached: nn(u.prompt_tokens_details.cached_tokens), input: nn(u.prompt_tokens ?? u.input_tokens) }),
  },
  {
    name: 'responses',
    match: (u) => has(u?.input_tokens_details, 'cached_tokens'),
    read: (u) => ({ cached: nn(u.input_tokens_details.cached_tokens), input: nn(u.input_tokens) }),
  },
  {
    name: 'dashscope',
    match: (u) => has(u, 'cached_tokens'),
    read: (u) => ({ cached: nn(u.cached_tokens), input: nn(u.prompt_tokens ?? u.input_tokens) }),
  },
];

/** @returns {{input:number, cached:number, adapter:string} | null} null when the usage carries no cache field. */
export function extractCacheUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  for (const a of CACHE_USAGE_ADAPTERS) {
    if (a.match(usage)) {
      const { input, cached } = a.read(usage);
      return { input, cached: Math.min(cached, input || cached), adapter: a.name };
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
