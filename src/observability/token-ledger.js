/**
 * Universal Token Ledger
 * Extends cost & token accounting to work standalone with any Agent / Provider
 * (OpenAI, Anthropic, Gemini, DeepSeek, LiteLLM, Local LLM), while preserving
 * compatibility with the original JSONL schema.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PRICE_TABLE,
  ZERO_BUCKETS,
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
    model = 'deepseek-chat',
    turn = 0,
    step = 0,
    usage,
    observed = true,
    overheadCost = 0,
    metadata = null,
    ts = this.now(),
  }) {
    const priced = priceUsage(usage, { model, at: ts, table: this.priceTable, provider });
    const buckets = priced.buckets;
    const safeOverhead = Math.max(0, Number(overheadCost) || 0);
    const isUnknownCost = priced.cost.total === 'UNKNOWN' || !Number.isFinite(Number(priced.cost.total));
    const entry = {
      ts,
      agentId,
      sessionId,
      conversationKey,
      provider,
      model,
      turn,
      step,
      buckets,
      cost: priced.cost,
      overheadCost: safeOverhead,
      totalCost: isUnknownCost ? 'UNKNOWN' : priced.cost.total + safeOverhead,
      costStatus: isUnknownCost ? 'UNKNOWN' : 'known',
      price_version: priced.price_version,
      tier: priced.rates.tier,
      estimatedPrice: priced.cost.costSource === 'upstream' ? false : priced.rates.estimated,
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
    let overheadCost = 0;
    let calls = 0;
    let observedCalls = 0;
    let estimatedCalls = 0;
    let unknownCostCalls = 0;
    const byModel = new Map();

    for (const e of this.entries) {
      if (e.ts < since) continue;
      if (agentId && e.agentId !== agentId) continue;
      if (sessionId && e.sessionId !== sessionId) continue;
      calls += 1;
      if (e.dataSource === 'observed') observedCalls += 1;
      else estimatedCalls += 1;
      buckets = addBuckets(buckets, e.buckets);
      const entryApiCost = Number(e.cost?.total);
      const entryTotalCost = Number(e.totalCost);
      const unknownCost = e.cost?.total === 'UNKNOWN' || !Number.isFinite(entryApiCost);
      if (unknownCost) {
        unknownCostCalls += 1;
      } else {
        apiCost += entryApiCost;
      }
      overheadCost += Number(e.overheadCost) || 0;

      const m = byModel.get(e.model) || { model: e.model, calls: 0, unknownCostCalls: 0, cost: 0, inputTokens: 0, outputTokens: 0 };
      m.calls += 1;
      if (unknownCost || !Number.isFinite(entryTotalCost)) {
        m.unknownCostCalls += 1;
      } else {
        m.cost += entryTotalCost;
      }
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
      unknownCostCalls,
      buckets,
      inputTokens,
      totalTokens,
      cacheHitRate: inputTokens > 0 ? buckets.cacheHit / inputTokens : null,
      apiCost,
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
