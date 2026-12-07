/**
 * Universal Token Ledger
 * Extends cost & token accounting to work standalone with any Agent / Provider
 * (OpenAI, Anthropic, Gemini, DeepSeek, LiteLLM, Local LLM), while preserving
 * compatibility with the original JSONL schema.
 */

import fs from 'node:fs';
import path from 'node:path';
import { extractCacheUsage } from '../core/cache-guard.js';
import {
  DEFAULT_PRICE_TABLE,
  ZERO_BUCKETS,
  accountingProvider,
  addBuckets,
  inputTokensOf,
  priceUsage,
  totalTokensOf,
} from '../core/model-prices.js';

export class UniversalTokenLedger {
  constructor({ file = null, priceTable = DEFAULT_PRICE_TABLE, now = () => Date.now() } = {}) {
    this.file = file;
    this.priceTable = priceTable;
    this.now = now;
    this.entries = [];
    if (this.file) this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = fs.readFileSync(this.file, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object') this.entries.push(parsed);
        } catch {}
      }
    } catch {}
  }

  record({
    agentId = 'default',
    sessionId = 'default',
    conversationKey = 'default',
    provider = 'deepseek',
    upstreamProvider = null,
    model = 'deepseek-chat',
    turn = 0,
    step = 0,
    usage,
    observed = true,
    overheadCost = 0,
    metadata = null,
    ts = this.now(),
  }) {
    const priced = priceUsage(usage, {
      model, at: ts, table: this.priceTable, provider: accountingProvider(provider, upstreamProvider), accounting: true,
    });
    const buckets = priced.buckets;
    const safeOverhead = Math.max(0, Number(overheadCost) || 0);
    const entry = {
      ts,
      agentId,
      sessionId,
      conversationKey,
      provider,
      ...(upstreamProvider ? { upstreamProvider } : {}),
      model,
      turn,
      step,
      buckets,
      cost: priced.cost,
      overheadCost: safeOverhead,
      totalCost: priced.cost.total == null ? null : priced.cost.total + safeOverhead,
      tier: priced.rates.tier,
      estimatedPrice: priced.cost.costSource === 'unavailable' ? null
        : priced.cost.costSource === 'table' && priced.rates.estimated,
      unknownModel: priced.rates.unknownModel,
      unmatchedProvider: priced.rates.unmatchedProvider,
      reportedCacheHitTokens: observed ? extractCacheUsage(usage)?.cached ?? null : null,
      dataSource: observed ? 'observed' : 'estimated',
      ...(metadata ? { metadata } : {}),
    };
    this.entries.push(entry);
    if (this.file) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {}
    }
    return entry;
  }

  summary({ agentId = null, sessionId = null, since = 0 } = {}) {
    let buckets = { ...ZERO_BUCKETS };
    let apiCost = 0;
    let upstreamApiCost = 0;
    let tableApiCost = 0;
    let overheadCost = 0;
    let calls = 0;
    let observedCalls = 0;
    let estimatedCalls = 0;
    let upstreamCostCalls = 0;
    let estimatedPriceCalls = 0;
    let unknownModelCalls = 0;
    let unavailableCostCalls = 0;
    const byModel = new Map();

    for (const e of this.entries) {
      if (e.ts < since) continue;
      if (agentId && e.agentId !== agentId) continue;
      if (sessionId && e.sessionId !== sessionId) continue;
      calls += 1;
      if (e.dataSource === 'observed') observedCalls += 1;
      else estimatedCalls += 1;
      const upstreamCost = e.cost.costSource === 'upstream';
      const unavailableCost = e.cost.total == null || (!upstreamCost && (e.unknownModel || e.unmatchedProvider));
      if (upstreamCost) {
        upstreamCostCalls += 1;
        upstreamApiCost += e.cost.total;
      } else if (!unavailableCost) {
        tableApiCost += e.cost.total;
      }
      if (e.estimatedPrice === true) estimatedPriceCalls += 1;
      if (e.unknownModel === true) unknownModelCalls += 1;
      buckets = addBuckets(buckets, e.buckets);
      if (unavailableCost) unavailableCostCalls += 1;
      else apiCost += e.cost.total;
      overheadCost += e.overheadCost;

      const m = byModel.get(e.model) || { model: e.model, calls: 0, cost: 0, inputTokens: 0, outputTokens: 0 };
      m.calls += 1;
      m.cost += unavailableCost ? e.overheadCost : e.totalCost;
      m.inputTokens += inputTokensOf(e.buckets);
      m.outputTokens += e.buckets.output + e.buckets.reasoning;
      byModel.set(e.model, m);
    }

    const inputTokens = inputTokensOf(buckets);
    const totalTokens = totalTokensOf(buckets);
    return {
      currency: this.priceTable.currency,
      symbol: this.priceTable.symbol,
      calls,
      observedCalls,
      estimatedCalls,
      upstreamCostCalls,
      estimatedPriceCalls,
      unknownModelCalls,
      unavailableCostCalls,
      buckets,
      inputTokens,
      totalTokens,
      cacheHitRate: inputTokens > 0 ? buckets.cacheHit / inputTokens : null,
      apiCost,
      upstreamApiCost,
      tableApiCost,
      overheadCost,
      totalCost: apiCost + overheadCost,
      byModel: [...byModel.values()],
    };
  }

  reset() {
    this.entries = [];
    if (this.file) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, '', 'utf8');
      } catch {}
    }
  }
}
