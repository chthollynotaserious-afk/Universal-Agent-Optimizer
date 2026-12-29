/**
 * UniversalAgentOptimizer Orchestrator
 *
 * Coordinates:
 *   - Invocation Controller (Opt-4)
 *   - Session Lifecycle Controller (Opt-1)
 *   - Tool Schema Governance (Opt-2)
 *   - Static Context Dedup (Opt-3)
 *   - Tool Result Retention & Single-Compressor Guard
 *   - Optional StateProvider
 *   - Token Ledger, Cost Tracker, Cache Tracker & Audit Log
 */

import crypto from 'node:crypto';
import { DEFAULT_PRICE_TABLE, observeProvider, getPricingMetrics, hasUsageReport } from './model-prices.js';
import { estimateTokens } from './cache-economics.js';
import { resolveModelProfile } from './model-profile.js';
import { extractCacheUsage, resolveCacheGuards } from './cache-guard.js';
import { SessionLifecycleController } from './session-lifecycle.js';
import { InvocationController } from './invocation-controller.js';
import { recommendTaskPath } from './task-advice.js';
import { TaskTracker } from '../observability/task-tracker.js';
import { ToolGovernance } from './tool-governance.js';
import { evaluateUniversalDedup, commitUniversalDedupState } from './static-context-dedup.js';
import { ToolResultRetentionStore } from './tool-output-retention.js';
import { NoopStateProvider } from '../plugins/state-provider.js';
import { SingleCompressorCoordinator } from '../plugins/compression.js';
import { UniversalTokenLedger } from '../observability/token-ledger.js';
import { CostTracker } from '../observability/cost-tracker.js';
import { CacheTracker } from '../observability/cache-tracker.js';
import { AuditLog } from '../observability/audit-log.js';

function receiptStatus(response, prior, hasUsage) {
  if (prior === 'accepted') return prior;
  if (response.error || response.ok === false || response.status >= 400 || response.accepted === false) {
    return 'rejected';
  }
  if (response.accepted === 'unknown') return 'unknown';
  if (response.accepted === true || response.ok === true) return 'accepted';
  // Legacy callbacks only provide usage. Late usage alone cannot override
  // an explicit rejection or an unresolved delivery.
  return prior ?? (hasUsage ? 'accepted' : 'unknown');
}

export class UniversalAgentOptimizer {
  constructor(config = {}) {
    this.config = config;
    this.priceTable = config.priceTable || DEFAULT_PRICE_TABLE;
    this.auditLog = config.auditLog || new AuditLog({ file: config.auditFile || null });
    this.stateProvider = config.stateProvider || new NoopStateProvider();
    this.retentionStore = config.retentionStore || new ToolResultRetentionStore(config.retention || {});
    this.compressor = config.compressor || new SingleCompressorCoordinator({
      plugins: config.compressionPlugins || [],
      minQualityScore: config.minQualityScore ?? 72,
      retentionStore: this.retentionStore,
      auditLog: this.auditLog,
    });
    this.invocation = config.invocation || new InvocationController({
      config: config.invocationConfig || {},
      stateProvider: this.stateProvider,
      auditLog: this.auditLog,
    });
    this.lifecycle = config.lifecycle || new SessionLifecycleController({
      limits: config.lifecycleLimits || {},
      stateProvider: this.stateProvider,
      auditLog: this.auditLog,
    });
    this.toolGovernance = config.toolGovernance || new ToolGovernance({
      ...(config.toolGovernanceConfig || {}),
      auditLog: this.auditLog,
    });
    this.ledger = config.ledger || new UniversalTokenLedger({
      file: config.ledgerFile || null,
      priceTable: this.priceTable,
    });
    this.costTracker = config.costTracker || new CostTracker({ priceTable: this.priceTable });
    this.cacheTracker = config.cacheTracker || new CacheTracker();
    this.profileCounts = {};
    this.guardCounts = { skipCompressBelowCacheThreshold: 0 };
    // observed-hit-ratio freeze (cacheGuards.freezeOnObservedHitRatio / minInputForRatio, env UAO_CACHE_FREEZE_RATIO)
    this.cacheGuards = resolveCacheGuards(config.cacheGuards);
    this.cacheGuardCounts = { frozenSessions: 0, frozenSkippedBytes: 0 };
    // cache-protect min-prefix guard (UAO_MIN_COMPRESSED_TOKENS, default 2500; chars/4 estimate)
    const envMin = Number(process.env.UAO_MIN_COMPRESSED_TOKENS);
    this.minCompressedTokens = Number.isFinite(Number(config.minCompressedTokens)) && config.minCompressedTokens !== undefined
      ? Number(config.minCompressedTokens)
      : (Number.isFinite(envMin) && process.env.UAO_MIN_COMPRESSED_TOKENS ? envMin : 2500);
    this.minCompressedRequireObserved = config.minCompressedRequireObserved ?? process.env.UAO_MIN_COMPRESSED_REQUIRE_OBSERVED === '1';

    // Runtime per-conversation state
    this.globalState = { sessions: {}, sessionHistory: {} };
    this.conversationStates = new Map();
    this.taskTracker = config.taskTracker || new TaskTracker(config.taskTracking);
    this.receipts = new Map();
    this.receiptLimit = config.receiptLimit ?? 10000;
    if (!Number.isSafeInteger(this.receiptLimit) || this.receiptLimit < 1) throw new RangeError('Invalid receiptLimit');
  }

  _getConversationState(key, initialSessionId = null) {
    let st = this.conversationStates.get(key);
    if (!st) {
      st = {
        sessionTurns: 0,
        sequence: 0,
        lastCommitted: 0,
        lastActionAt: 0,
        staticContextState: null,
        pendingHandoff: null,
        recentMessages: [],
        lastInputTokens: 0,
        frozenToolOutputs: new Map(),
        observedCacheHitTokens: 0,
        observedInputTokens: 0,
        cacheHitForRatio: 0,
        cacheFrozen: false,
        skipLogged: false,
      };
      this.conversationStates.set(key, st);
    }
    if (!this.globalState.sessions[key] && initialSessionId) {
      this.globalState.sessions[key] = initialSessionId;
    }
    return st;
  }

  async beforeWake(triggerEvent) {
    const decision = await this.invocation.evaluateWake(triggerEvent);
    const advice = this.config.taskAdvice;
    if (!decision.allow || !['shadow', 'advisory'].includes(advice?.mode)) return decision;
    const suggestion = triggerEvent?.priority === 'urgent' || triggerEvent?.urgent === true
      ? { path: 'full', reason: 'urgent' }
      : recommendTaskPath(triggerEvent?.task, advice);
    this.auditLog.log('task_advice', advice.mode, suggestion);
    return advice.mode === 'shadow' ? decision : { ...decision, suggestion };
  }

  async prepareRequest(ctx = {}) {
    if (ctx.taskId != null && (typeof ctx.taskId !== 'string' || !ctx.taskId.trim())) {
      throw new TypeError('A non-empty taskId is required');
    }
    const key = String(ctx.conversationKey || ctx.sessionId || 'default');
    const st = this._getConversationState(key, ctx.sessionId || `sess_${key}`);
    const now = ctx.now ?? Date.now();

    // 1. Check transactional session rotation (Opt-1)
    // A retry still needs the preceding handoff, even if the host repeats
    // the previous session's high input-token count.
    // Concurrent preparations wait for verification or rollback before reading
    // the new session and its handoff.
    while (st.rotating) await st.rotating;
    let rotation = { rotated: false, rolledBack: false };
    if (!st.pendingHandoff?.summary) {
      st.rotating = this.lifecycle.rotateIfNeeded(key, st, this.globalState, {
        currentInputTokens: ctx.currentInputTokens ?? st.lastInputTokens,
        now,
        onBeforeRotate: ctx.onBeforeRotate,
        verifyPersistence: ctx.verifyPersistence,
        verifyRecovery: ctx.verifyRecovery,
        agentName: ctx.agentId || 'Assistant',
      });
      try {
        rotation = await st.rotating;
      } finally {
        st.rotating = null;
      }
    }

    if (rotation.rotated) {
      st.observedInputTokens = st.cacheHitForRatio = st.observedCacheHitTokens = st.lastInputTokens = 0;
      st.cacheFrozen = false;
    }

    const activeSessionId = this.globalState.sessions[key] || ctx.sessionId || `sess_${key}`;
    this.globalState.sessions[key] = activeSessionId;

    const handoffText = this.lifecycle.peekPendingHandoff?.(st) ?? (st.pendingHandoff?.summary || '');
    const sequence = ++st.sequence;

    // 2. Govern Tool Schemas (Opt-2)
    const toolDecision = this.toolGovernance.govern({
      sessionId: activeSessionId,
      scene: ctx.scene || 'default',
      tools: ctx.tools || [],
      allowedTools: ctx.allowedTools,
      deniedTools: ctx.deniedTools,
    });

    // 3. Static Context Dedup (Opt-3)
    const staticText = ctx.staticText || '';
    const dedup = evaluateUniversalDedup({
      sessionId: activeSessionId,
      staticText,
      subBlocks: ctx.subBlocks || {},
      items: ctx.contextItems || [],
      prevState: st.staticContextState,
      forceFull: ctx.forceFullStatic === true,
      config: ctx.dedupConfig,
    });

    // 4. Optional StateProvider hints
    const stateSignals = await this.stateProvider.getContextSignals({ conversationKey: key, now });

    // 5. Retain / compress oversized tool messages safely
    //    Behaviour depends on the per-model profile (see model-profile.js):
    //      aggressive    -> compress on every request (legacy)
    //      cache-protect -> compress once before first send, then reuse the frozen result byte-for-byte
    //      output-first  -> leave input untouched
    // Pass the provider through: the same model name can be served at two very different price
    // sheets (e.g. deepseek-v4.1-flash via Wafer vs the official Baidu route), and without it the
    // profile resolver always falls back to the top-level node and silently misprices the session.
    const profile = resolveModelProfile(ctx.model || 'deepseek-chat', {
      table: this.priceTable,
      overrides: this.config.modelProfile,
      provider: ctx.provider || null,
    });
    this.profileCounts[profile.name] = (this.profileCounts[profile.name] || 0) + 1;
    const messages = [];
    const frozenKeyOf = (msg) => `${msg.tool_call_id || ''}:${crypto.createHash('sha256').update(msg.content, 'utf8').digest('hex').slice(0, 24)}`;
    const isEligible = (msg) => msg.role === 'tool' && typeof msg.content === 'string'
      && msg.content.length > this.retentionStore.maxInlineChars;
    // B: lossless JSON slimming first, then the (lossy) compressor on the slimmed text
    const compressMsg = (msg) => {
      const slim = this.retentionStore.compact(msg.content, profile.name).text;
      // Threshold separation: maxInlineChars gates the ORIGINAL size only. Once the lossless slim pass
      // already fits, handing the shrunken text to a coarser (head/tail) compressor can only cut into
      // real content for a few bytes of gain - it used to delete mid-content facts. Stop here.
      if (slim.length <= this.retentionStore.maxInlineChars) {
        return { ok: true, applied: slim !== msg.content, content: slim, compressedBy: null, tokensSaved: 0 };
      }
      return this.compressor.compressOnce(slim, {
        contentType: 'tool_output',
        model: ctx.model || 'deepseek-chat',
        alreadyCompressedBy: msg._compressedBy || null,
      });
    };

    // cache-protect min-prefix guard: decide ONCE per not-yet-frozen tool output. If compressing would push the
    // whole prompt under the provider's implicit-cache threshold (and cache evidence exists), freeze the ORIGINAL.
    if (profile.toolOutput === 'freeze' && !st.cacheFrozen) {
      const fresh = (ctx.messages || []).filter((m) => isEligible(m) && !st.frozenToolOutputs.has(frozenKeyOf(m)));
      if (fresh.length) {
        const comps = new Map();
        for (const m of fresh) comps.set(frozenKeyOf(m), await compressMsg(m));
        const projected = (ctx.messages || []).map((m) => {
          if (!isEligible(m)) return m;
          const k = frozenKeyOf(m);
          const f = st.frozenToolOutputs.get(k) || (comps.get(k) && { content: comps.get(k).content });
          return f ? { ...m, content: f.content } : m;
        });
        const projectedTokens = estimateTokens(projected) + Math.ceil(String(ctx.staticText || '').length / 4);
        const cacheEvidence = !this.minCompressedRequireObserved || st.observedCacheHitTokens > 0;
        const skip = cacheEvidence && projectedTokens < this.minCompressedTokens;
        if (skip && !st.skipLogged) {
          st.skipLogged = true;
          this.guardCounts.skipCompressBelowCacheThreshold += 1;
          console.warn(`[uao] skip compress: below cache threshold (projected ~${projectedTokens} < ${this.minCompressedTokens} tokens, model=${ctx.model})`);
        } else if (skip) {
          this.guardCounts.skipCompressBelowCacheThreshold += 1;
        }
        for (const m of fresh) {
          const k = frozenKeyOf(m);
          const comp = comps.get(k);
          if (st.frozenToolOutputs.size >= 2000) st.frozenToolOutputs.delete(st.frozenToolOutputs.keys().next().value);
          st.frozenToolOutputs.set(k, skip
            ? { content: m.content, compressedBy: null }
            : { content: comp.content, compressedBy: comp.compressedBy || null });
        }
      }
    }

    for (const msg of (ctx.messages || [])) {
      const eligible = isEligible(msg);
      if (!eligible) {
        messages.push(msg);
        continue;
      }
      const compressOne = () => compressMsg(msg);
      if (st.cacheFrozen || profile.toolOutput === 'none') {
        // output-first (none): entry normalisation only -> lossless slimming of first-seen outputs, ledgered so replays stay byte-identical.
        // A: session is served from cache -> history is immutable. Seen messages keep their exact earlier form;
        // first-seen ones skip the lossy compressor (only lossless slimming, which touches the new tail only).
        const k = frozenKeyOf(msg);
        let f = st.frozenToolOutputs.get(k);
        if (!f) {
          f = { content: this.retentionStore.compact(msg.content, profile.name).text, compressedBy: null };
          if (st.cacheFrozen) this.cacheGuardCounts.frozenSkippedBytes += msg.content.length;
          if (st.frozenToolOutputs.size >= 2000) st.frozenToolOutputs.delete(st.frozenToolOutputs.keys().next().value);
          st.frozenToolOutputs.set(k, f);
        }
        messages.push({ ...msg, content: f.content, _compressedBy: f.compressedBy });
      } else if (profile.toolOutput === 'freeze') {
        const frozen = st.frozenToolOutputs.get(frozenKeyOf(msg));
        messages.push({ ...msg, content: frozen.content, _compressedBy: frozen.compressedBy });
      } else {
        const comp = await compressOne();
        // remember what was sent so a later freeze keeps this message byte-identical
        if (st.frozenToolOutputs.size >= 2000) st.frozenToolOutputs.delete(st.frozenToolOutputs.keys().next().value);
        st.frozenToolOutputs.set(frozenKeyOf(msg), { content: comp.content, compressedBy: comp.compressedBy || null });
        messages.push({ ...msg, content: comp.content, _compressedBy: comp.compressedBy || null });
      }
    }

    // 6. Inspect prefix stability
    const cacheCheck = this.cacheTracker.inspectRequest({
      sessionId: activeSessionId,
      messages,
      tools: toolDecision.tools,
    });

    return {
      sessionId: activeSessionId,
      conversationKey: key,
      rotated: rotation.rotated,
      agentId: ctx.agentId || 'default',
      provider: ctx.provider,
      model: ctx.model,
      taskId: ctx.taskId,
      taskPath: ctx.taskPath,
      requestId: ctx.requestId ?? crypto.randomUUID(),
      attemptId: ctx.attemptId ?? ctx.retry ?? 0,
      step: ctx.step ?? 1,
      _sequence: sequence,
      rolledBack: rotation.rolledBack,
      handoffText,
      staticText: dedup.staticText,
      emittedSubBlocks: dedup.emittedSubBlocks,
      emittedItems: dedup.emittedItems,
      stateSignals,
      messages,
      profile,
      outputControl: profile.outputControl ? { ...profile.outputControl, ...(this.config.outputControl || {}) } : null,
      tools: toolDecision.tools,
      toolGovernance: toolDecision,
      cacheCheck,
      _pendingDedupCommit: dedup.pendingCommit,
      estimatedInputTokens: estimateTokens(messages) + estimateTokens(toolDecision.tools),
    };
  }

  async manageToolResult(toolCall, rawResult, opts = {}) {
    const raw = typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult ?? '', null, 2);
    return await this.compressor.compressOnce(raw, {
      contentType: opts.contentType || 'tool_output',
      model: opts.model || 'deepseek-chat',
      alreadyCompressedBy: opts.alreadyCompressedBy || null,
    });
  }

  retrieveToolResult(refId, opts = {}) {
    return this.retentionStore.retrieve(refId, opts);
  }

  recordTaskOutcome(outcome) {
    this.taskTracker.recordOutcome(outcome);
  }

  getTaskReport(options) {
    return this.taskTracker.report(options);
  }

  async afterResponse(ctx = {}, response = {}, prepared = null) {
    if (ctx.requestId != null && prepared?.requestId != null && prepared.requestId !== ctx.requestId) {
      throw new Error('Request ID does not match the preparation');
    }
    const key = String(prepared?.conversationKey ?? ctx.conversationKey ?? ctx.sessionId ?? 'default');
    const st = this._getConversationState(key, ctx.sessionId);
    const now = ctx.now ?? Date.now();
    const sessionId = prepared?.sessionId ?? this.globalState.sessions[key] ?? ctx.sessionId ?? 'default';
    const agentId = prepared?.agentId ?? ctx.agentId ?? 'default';
    const taskId = prepared?.taskId ?? ctx.taskId;
    const step = ctx.step ?? prepared?.step ?? 1;
    const attemptId = ctx.attemptId ?? ctx.retry ?? prepared?.attemptId ?? 0;
    const requestId = prepared?.requestId ?? ctx.requestId;
    const receiptId = JSON.stringify([agentId, key, sessionId, requestId ?? crypto.randomUUID(), attemptId, step]);
    const prior = this.receipts.get(receiptId);
    const hasUsage = hasUsageReport(response.usage);
    const status = receiptStatus(response, prior?.status, hasUsage);
    const accepted = status === 'accepted';
    const current = (!prepared || sessionId === this.globalState.sessions[key])
      && (prepared?._sequence == null || prepared._sequence >= st.lastCommitted);
    const commit = accepted && current && prior?.status !== 'accepted'
      && (prepared?._sequence == null || prepared._sequence > st.lastCommitted);
    // Acknowledgement and usage can arrive separately, in either order.
    // A duplicate must not change cache statistics, the turn count or the bill.
    const bill = hasUsage && !prior?.entry;
    if (prior && !bill && !commit && prior.status === status) return prior.entry;

    const model = ctx.model ?? prepared?.model ?? null;
    const provider = ctx.provider ?? prepared?.provider ?? null;
    const reportedProvider = response.upstreamProvider ?? response.provider;
    const upstreamProvider = typeof reportedProvider === 'string' ? reportedProvider.trim() : null;
    const observed = response.observed ?? hasUsage;
    const entry = bill ? this.ledger.record({
      agentId,
      sessionId,
      conversationKey: key,
      provider,
      upstreamProvider,
      model,
      turn: st.sessionTurns + Number(commit),
      step,
      usage: response.usage,
      observed,
      overheadCost: response.overheadCost || 0,
      ts: now,
    }) : (prior?.entry ?? null);
    if (requestId != null) {
      if (!prior && this.receipts.size >= this.receiptLimit) this.receipts.delete(this.receipts.keys().next().value);
      this.receipts.set(receiptId, { entry, status });
    }
    if (commit) {
      st.sessionTurns++;
      st.lastActionAt = now;
      if (prepared?._sequence != null) st.lastCommitted = prepared._sequence;
      if (Array.isArray(ctx.messages)) st.recentMessages = ctx.messages.slice(-10);
      if (prepared?.handoffText && st.pendingHandoff && prepared._sequence != null) {
        this.lifecycle.consumePendingHandoff(st);
      }
      if (prepared?._pendingDedupCommit) {
        st.staticContextState = commitUniversalDedupState(st.staticContextState, prepared._pendingDedupCommit, now);
      }
    }
    if (taskId) {
      this.taskTracker.recordStep({
        agentId, taskId, receiptId, status, ts: now, path: ctx.taskPath ?? prepared?.taskPath,
        entry: entry || { provider, model, overheadCost: response.overheadCost },
        currency: entry?.currency ?? this.priceTable.currency,
      });
      if (response.taskOutcome) this.recordTaskOutcome({ ...response.taskOutcome, agentId, taskId, ts: now });
    }

    // (model, provider) pricing: remember which upstream node answered so the NEXT request is classified on its real price
    // (OpenRouter returns it as top-level provider; Anthropic has none -> skipped).
    if (entry && current && accepted && (bill || commit)) {
      observeProvider(entry.model, entry.upstreamProvider ?? null);
      st.lastInputTokens = entry.buckets.cacheMiss + entry.buckets.cacheHit + entry.buckets.cacheWrite;
      st.observedCacheHitTokens += entry.buckets.cacheHit || 0;
      this._observeCacheHit(st, bill ? response.usage : null, entry);
    }

    if (bill && response.baselineUsage && (!entry.currency || entry.currency === this.priceTable.currency)) {
      this.costTracker.trackStep({
        sessionId: entry.sessionId,
        model: entry.model,
        provider: entry.provider,
        upstreamProvider: entry.upstreamProvider,
        baselineUsage: response.baselineUsage,
        optimizedUsage: response.usage,
        overheadCost: response.overheadCost || 0,
        observed,
        at: now,
      });
    }

    return entry;
  }

  /** A: accumulate hit ratio per conversation; freeze once it is high enough on enough input. */
  _observeCacheHit(st, usage, entry) {
    const u = extractCacheUsage(usage);
    const input = u ? u.input : (entry.buckets.cacheMiss + entry.buckets.cacheHit + entry.buckets.cacheWrite);
    const cached = u ? u.cached : entry.buckets.cacheHit;
    st.observedInputTokens += input;
    st.cacheHitForRatio += cached;
    const { freezeOnObservedHitRatio: thr, minInputForRatio: minIn } = this.cacheGuards;
    if (!st.cacheFrozen && thr > 0 && st.observedInputTokens >= minIn && st.cacheHitForRatio / st.observedInputTokens >= thr) {
      st.cacheFrozen = true;
      this.cacheGuardCounts.frozenSessions += 1;
      console.warn(`[uao] cache freeze: session hit ratio ${(st.cacheHitForRatio / st.observedInputTokens).toFixed(3)} >= ${thr}; compression disabled for this session`);
    }
  }

  /**
   * High-level single-call wrapper combining prepareRequest -> invokeUpstream -> afterResponse.
   */
  async optimizeRequest({ invokeUpstream, ...ctx } = {}) {
    if (typeof invokeUpstream !== 'function') {
      throw new TypeError('optimizeRequest: invokeUpstream callback is required');
    }
    const prepared = await this.prepareRequest(ctx);
    const payload = {
      ...ctx,
      sessionId: prepared.sessionId,
      conversationKey: prepared.conversationKey,
      messages: prepared.messages,
      tools: prepared.tools,
      staticText: prepared.staticText,
      handoffText: prepared.handoffText,
      prepared,
    };
    let response;
    try {
      response = await invokeUpstream(payload);
    } catch (error) {
      if (ctx.taskId) await this.afterResponse(ctx, { accepted: 'unknown' }, prepared);
      throw error;
    }
    const entry = await this.afterResponse(ctx, response || {}, prepared);
    return {
      response,
      prepared,
      entry,
      telemetry: {
        ...entry,
        cacheCheck: prepared.cacheCheck,
        rotated: prepared.rotated,
        rolledBack: prepared.rolledBack,
      },
    };
  }

  getMetrics() {
    return {
      ledger: this.ledger.summary(),
      tasks: this.getTaskReport(),
      costComparison: this.costTracker.report(),
      cache: this.cacheTracker.stats(),
      profiles: { ...this.profileCounts },
      guards: { ...this.guardCounts },
      cacheGuards: { ...this.cacheGuardCounts },
      pricing: getPricingMetrics(),
      retention: { ...this.retentionStore.compactStats },
      auditCount: this.auditLog.entries.length,
    };
  }
}
