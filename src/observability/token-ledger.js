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

function readAmount(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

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
    priceTable = null,
    ts = this.now(),
  }) {
    const activeTable = priceTable || this.priceTable;
    const priced = priceUsage(usage, { model, at: ts, table: activeTable, provider });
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
      currency: priced.currency || activeTable?.currency || 'UNKNOWN',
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
    let calls = 0;
    let knownCalls = 0;
    let observedCalls = 0;
    let estimatedCalls = 0;
    let unknownCostCalls = 0;
    const byModel = new Map();
    const byCurrency = new Map();
    const currencies = new Set();

    for (const e of this.entries) {
      if (e.ts < since) continue;
      if (agentId && e.agentId !== agentId) continue;
      if (sessionId && e.sessionId !== sessionId) continue;
      calls += 1;
      if (e.dataSource === 'observed') observedCalls += 1;
      else estimatedCalls += 1;
      buckets = addBuckets(buckets, e.buckets);

      const cur = e.currency || 'UNKNOWN';
      if (cur !== 'UNKNOWN') currencies.add(cur);

      const entryApiCost = readAmount(e.cost?.total);
      const entryOverhead = readAmount(e.overheadCost) ?? 0;
      const unknownCost = cur === 'UNKNOWN' || entryApiCost === null;
      // Legacy rows may omit the combined amount. Use the same total in both summaries.
      const entryTotalCost = unknownCost ? null : (readAmount(e.totalCost) ?? entryApiCost + entryOverhead);

      const cRec = byCurrency.get(cur) || {
        currency: cur,
        calls: 0,
        knownCalls: 0,
        unknownCostCalls: 0,
        knownApiCost: 0,
        knownTotalCost: 0,
        overheadCost: 0,
      };
      cRec.calls += 1;
      if (cur !== 'UNKNOWN') cRec.overheadCost += entryOverhead;

      if (unknownCost) {
        unknownCostCalls += 1;
        cRec.unknownCostCalls += 1;
      } else {
        knownCalls += 1;
        cRec.knownCalls += 1;
        cRec.knownApiCost += entryApiCost;
        cRec.knownTotalCost += entryTotalCost;
      }
      byCurrency.set(cur, cRec);

      const m = byModel.get(e.model) || {
        model: e.model,
        currency: cur,
        calls: 0,
        knownCalls: 0,
        unknownCostCalls: 0,
        subtotals: new Map(),
        inputTokens: 0,
        outputTokens: 0,
      };
      m.calls += 1;
      if (m.currency !== cur) m.currency = 'MIXED';
      if (unknownCost || !Number.isFinite(entryTotalCost)) {
        m.unknownCostCalls += 1;
      } else {
        m.knownCalls += 1;
        m.subtotals.set(cur, (m.subtotals.get(cur) ?? 0) + entryTotalCost);
      }
      m.inputTokens += inputTokensOf(e.buckets);
      m.outputTokens += e.buckets.output + e.buckets.reasoning;
      byModel.set(e.model, m);
    }

    const currencyMixed = currencies.size > 1;
    let costCompleteness = 'complete';
    if (currencyMixed) costCompleteness = 'mixed_currency';
    else if (unknownCostCalls > 0) costCompleteness = knownCalls > 0 ? 'partial' : 'unknown';

    const byCurrencyOut = {};
    for (const [cur, rec] of byCurrency.entries()) {
      byCurrencyOut[cur] = {
        ...rec,
        costCompleteness: rec.unknownCostCalls > 0 ? (rec.knownCalls > 0 ? 'partial' : 'unknown') : 'complete',
      };
    }

    const inputTokens = inputTokensOf(buckets);
    const totalTokens = totalTokensOf(buckets);
    const [currency] = currencies;
    const subtotal = currencyMixed ? null : byCurrency.get(currency);
    const absentSubtotal = currencyMixed || unknownCostCalls > 0 ? 'UNKNOWN' : 0;
    const knownApiCost = subtotal?.knownApiCost ?? absentSubtotal;
    const knownTotalCost = subtotal?.knownTotalCost ?? absentSubtotal;
    const overheadCost = byCurrency.has('UNKNOWN') ? 'UNKNOWN' : subtotal?.overheadCost ?? absentSubtotal;
    return {
      currency: currencyMixed ? 'MIXED' : (currencies.size === 1 ? [...currencies][0] : this.priceTable.currency),
      symbol: currencyMixed ? '' : this.priceTable.symbol,
      currencyMixed,
      costCompleteness,
      calls,
      knownCalls,
      observedCalls,
      estimatedCalls,
      unknownCostCalls,
      buckets,
      inputTokens,
      totalTokens,
      cacheHitRate: inputTokens > 0 ? buckets.cacheHit / inputTokens : null,
      knownApiCost,
      knownTotalCost,
      apiCost: costCompleteness === 'complete' ? knownApiCost : 'UNKNOWN',
      overheadCost,
      totalCost: costCompleteness === 'complete' ? knownTotalCost : 'UNKNOWN',
      byCurrency: byCurrencyOut,
      byModel: [...byModel.values()].map(({ subtotals, ...m }) => {
        const currencyKnown = m.currency !== 'MIXED' && m.currency !== 'UNKNOWN';
        const knownCost = currencyKnown ? subtotals.get(m.currency) ?? 0 : 'UNKNOWN';
        return {
          ...m, knownCost,
          byCurrency: Object.fromEntries(subtotals),
          costCompleteness: m.currency === 'MIXED'
            ? 'mixed_currency'
            : (m.unknownCostCalls > 0 ? (m.knownCalls > 0 ? 'partial' : 'unknown') : 'complete'),
          cost: currencyKnown && m.unknownCostCalls === 0 ? knownCost : 'UNKNOWN',
        };
      }),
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
