// Task outcomes are host facts. Model acceptance, zero cost and an HTTP success
// are insufficient evidence of delivery. This tracker never retains payloads.
const OUTCOMES = new Set(['completed', 'silent', 'failed', 'undelivered', 'unknown']);
const isAmount = value => Number.isFinite(value) && value >= 0;

function newTotals(currency) {
  return { currency, steps: 0, pricedSteps: 0, upstream: 0, estimated: 0, overhead: 0 };
}

function addStep(totals, step) {
  totals.steps++;
  totals.overhead += step.overhead;
  if (step.source === 'unavailable') return;
  totals.pricedSteps++;
  if (step.source === 'upstream') totals.upstream += step.cost;
  else totals.estimated += step.cost;
}

function finish(totals) {
  const knownCost = totals.upstream + totals.estimated + totals.overhead;
  const missingSteps = totals.steps - totals.pricedSteps;
  const coverage = totals.steps ? totals.pricedSteps / totals.steps : null;
  return { ...totals, coverage, missingSteps, knownCost, totalCost: missingSteps ? null : knownCost };
}

export class TaskTracker {
  constructor({ maxTasks = 10000 } = {}) {
    if (!Number.isSafeInteger(maxTasks) || maxTasks <= 0) throw new RangeError('Invalid maxTasks');
    this.maxTasks = maxTasks;
    this.tasks = new Map();
    this.evicted = 0;
  }

  _task({ agentId = 'default', taskId }) {
    if (typeof taskId !== 'string' || !taskId.trim()) throw new TypeError('A non-empty taskId is required');
    const key = JSON.stringify([agentId, taskId]);
    let task = this.tasks.get(key);
    if (!task) {
      if (this.tasks.size >= this.maxTasks) {
        this.tasks.delete(this.tasks.keys().next().value);
        this.evicted++;
      }
      task = { agentId, taskId, steps: new Map(), outcome: null };
      this.tasks.set(key, task);
    }
    return task;
  }

  recordStep({ agentId, taskId, receiptId, entry, path, status, currency, ts = Date.now() }) {
    if (!receiptId) throw new TypeError('A receiptId is required');
    const task = this._task({ agentId, taskId });
    // A late receipt can price a previously unresolved attempt.
    const previous = task.steps.get(receiptId);
    if (previous && previous.source !== 'unavailable') {
      if (previous.status !== 'accepted') previous.status = status;
      return;
    }
    const cost = entry?.cost?.total;
    const source = entry?.cost?.costSource;
    task.steps.set(receiptId, {
      ts: previous?.ts ?? ts, status: previous?.status === 'accepted' ? 'accepted' : status,
      path: path ?? previous?.path, currency: currency || 'UNKNOWN',
      provider: entry?.provider || 'unknown', model: entry?.model || 'unknown',
      cost, overhead: previous?.overhead || (isAmount(entry?.overheadCost) ? entry.overheadCost : 0),
      source: isAmount(cost) && (source === 'upstream' || source === 'table') ? source : 'unavailable',
    });
  }

  recordOutcome({ agentId, taskId, status, fallback = false, latencyMs, ts = Date.now() }) {
    if (!OUTCOMES.has(status)) throw new TypeError('Unknown task outcome');
    if (latencyMs != null && !isAmount(latencyMs)) throw new RangeError('Invalid task latency');
    const task = this._task({ agentId, taskId });
    if (task.outcome && task.outcome.ts > ts) return;
    task.outcome = { status, fallback: fallback === true, latencyMs, ts };
  }

  report({ since = -Infinity, until = Infinity, agentId, taskId, accountDebits = [] } = {}) {
    const routes = new Map();
    const currencies = new Map();
    const inWindow = ts => ts >= since && ts < until;
    const result = {
      tasks: 0, unmeteredTasks: 0, steps: 0, acceptedSteps: 0, rejectedSteps: 0, unknownSteps: 0,
      fallbacks: 0, lightSteps: 0, fullSteps: 0,
      completed: 0, silent: 0, failed: 0, undelivered: 0, unknown: 0, evictedTasks: this.evicted,
    };
    let latencySum = 0;
    let latencySamples = 0;
    for (const task of this.tasks.values()) {
      if (agentId != null && task.agentId !== agentId) continue;
      if (taskId != null && task.taskId !== taskId) continue;
      const outcome = task.outcome && inWindow(task.outcome.ts) ? task.outcome : null;
      const steps = [...task.steps.values()].filter(step => inWindow(step.ts));
      if (!steps.length && !outcome) continue;
      result.tasks++;
      if (!steps.length) result.unmeteredTasks++;
      result[outcome?.status ?? 'unknown']++;
      if (isAmount(outcome?.latencyMs)) {
        latencySamples++;
        latencySum += outcome.latencyMs;
      }
      let light = false, full = false;
      for (const step of steps) {
        result.steps++;
        if (step.status === 'accepted') result.acceptedSteps++;
        else if (step.status === 'rejected') result.rejectedSteps++;
        else result.unknownSteps++;
        if (step.path === 'light') { light = true; result.lightSteps++; }
        if (step.path === 'full') { full = true; result.fullSteps++; }
        const { provider, model, currency } = step;
        const key = JSON.stringify([provider, model, currency]);
        if (!routes.has(key)) routes.set(key, { provider, model, ...newTotals(currency) });
        if (!currencies.has(currency)) currencies.set(currency, newTotals(currency));
        addStep(routes.get(key), step);
        addStep(currencies.get(currency), step);
      }
      if (outcome?.fallback || (light && full)) result.fallbacks++;
    }
    const byRoute = [...routes.values()].map(finish);
    const byCurrency = [...currencies.values()].map(finish);
    // Cost per completion includes failed work and fallback. Report no unit price
    // when a window contains incomplete costs or multiple currencies.
    const total = byCurrency.length === 1 ? byCurrency[0] : null;
    return {
      ...result, byRoute, byCurrency, latencySamples,
      meanLatencyMs: latencySamples ? latencySum / latencySamples : null,
      successRate: result.tasks ? result.completed / result.tasks : null,
      fallbackRate: result.tasks ? result.fallbacks / result.tasks : null,
      stepsPerCompletion: result.completed ? result.steps / result.completed : null,
      costPerCompletion: total?.totalCost != null && total.currency !== 'UNKNOWN' && result.completed && !result.unmeteredTasks
        ? { currency: total.currency, amount: total.totalCost / result.completed } : null,
      reconciliation: accountDebits.map(({ provider, currency, amount }) => {
        if (!isAmount(amount) || !provider || !currency) throw new TypeError('Invalid account debit');
        const matching = byRoute.filter(r => r.provider === provider && r.currency === currency);
        const upstream = matching.reduce((sum, r) => sum + r.upstream, 0);
        const estimated = matching.reduce((sum, r) => sum + r.estimated, 0);
        const knownApiCost = upstream + estimated;
        return { provider, currency, amount, upstream, estimated, knownApiCost, unexplained: amount - knownApiCost };
      }),
    };
  }
}
