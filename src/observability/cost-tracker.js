/**
 * CostTracker: aggregates baseline vs optimized net savings across sessions and agents.
 */
import { evaluateOptimizationEconomics } from '../core/cache-economics.js';
import { DEFAULT_PRICE_TABLE } from '../core/model-prices.js';

export class CostTracker {
  constructor({ priceTable = DEFAULT_PRICE_TABLE } = {}) {
    this.priceTable = priceTable;
    this.records = [];
  }

  trackStep({
    sessionId,
    model,
    provider,
    baselineUsage,
    optimizedUsage,
    overheadCost = 0,
    rebuildPenaltyTokens = 0,
    observed = false,
    priceTable = null,
    at = Date.now(),
  }) {
    const econ = evaluateOptimizationEconomics({
      baselineUsage,
      optimizedUsage,
      overheadCost,
      rebuildPenaltyTokens,
      model,
      provider,
      at,
      table: priceTable || this.priceTable,
      observed,
    });
    const rec = { sessionId, at, ...econ };
    this.records.push(rec);
    return rec;
  }

  report() {
    let knownSteps = 0;
    let observedCount = 0;
    let estimatedCount = 0;
    let unknownCount = 0;
    let negativeCount = 0;
    const currencies = new Set();
    const byCurrency = new Map();

    for (const r of this.records) {
      const cur = r.currency || 'UNKNOWN';
      if (cur !== 'UNKNOWN') currencies.add(cur);
      const cRec = byCurrency.get(cur) || {
        currency: cur,
        steps: 0,
        knownSteps: 0,
        unknownCount: 0,
        knownBaselineCost: 0,
        knownOptimizedTotalCost: 0,
        knownNetSavings: 0,
      };
      cRec.steps += 1;

      if (cur === 'UNKNOWN' || r.dataSource === 'UNKNOWN' || r.baselineCost === 'UNKNOWN' || r.optimizedTotalCost === 'UNKNOWN') {
        unknownCount += 1;
        cRec.unknownCount += 1;
        byCurrency.set(cur, cRec);
        continue;
      }
      knownSteps += 1;
      cRec.knownSteps += 1;
      cRec.knownBaselineCost += r.baselineCost;
      cRec.knownOptimizedTotalCost += r.optimizedTotalCost;
      cRec.knownNetSavings += r.netSavings;
      byCurrency.set(cur, cRec);

      if (r.dataSource === 'observed') observedCount += 1;
      else estimatedCount += 1;
      if (r.netSavings < 0) negativeCount += 1;
    }

    const currencyMixed = currencies.size > 1;
    let costCompleteness = 'complete';
    if (currencyMixed) costCompleteness = 'mixed_currency';
    else if (unknownCount > 0) costCompleteness = knownSteps > 0 ? 'partial' : 'unknown';

    const byCurrencyOut = {};
    for (const [cur, rec] of byCurrency.entries()) {
      const complete = rec.unknownCount === 0;
      byCurrencyOut[cur] = {
        ...rec,
        costCompleteness: complete ? 'complete' : (rec.knownSteps > 0 ? 'partial' : 'unknown'),
        savingsPct: complete && rec.knownBaselineCost > 0
          ? (rec.knownNetSavings / rec.knownBaselineCost) * 100
          : 'UNKNOWN',
      };
    }

    const complete = costCompleteness === 'complete';
    const [currency] = currencies;
    const subtotal = currencyMixed ? 'UNKNOWN' : byCurrency.get(currency);
    const knownBaselineCost = subtotal === 'UNKNOWN' ? subtotal : subtotal?.knownBaselineCost ?? (unknownCount ? 'UNKNOWN' : 0);
    const knownOptimizedTotalCost = subtotal === 'UNKNOWN' ? subtotal : subtotal?.knownOptimizedTotalCost ?? (unknownCount ? 'UNKNOWN' : 0);
    const knownNetSavings = subtotal === 'UNKNOWN' ? subtotal : subtotal?.knownNetSavings ?? (unknownCount ? 'UNKNOWN' : 0);
    return {
      steps: this.records.length,
      knownSteps,
      observedCount,
      estimatedCount,
      unknownCount,
      costCompleteness,
      currencyMixed,
      negativeSavingsSteps: negativeCount,
      knownBaselineCost,
      knownOptimizedTotalCost,
      knownNetSavings,
      baselineCost: complete ? knownBaselineCost : 'UNKNOWN',
      optimizedTotalCost: complete ? knownOptimizedTotalCost : 'UNKNOWN',
      netSavings: complete ? knownNetSavings : 'UNKNOWN',
      savingsPct: complete ? (knownBaselineCost > 0 ? (knownNetSavings / knownBaselineCost) * 100 : 0) : 'UNKNOWN',
      currency: currencyMixed ? 'MIXED' : (currencies.size === 1 ? [...currencies][0] : this.priceTable.currency),
      symbol: currencyMixed ? '' : this.priceTable.symbol,
      byCurrency: byCurrencyOut,
    };
  }
}
