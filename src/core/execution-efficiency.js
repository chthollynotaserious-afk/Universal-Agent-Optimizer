/**
 * Execution Efficiency Primitives (Default Off / Offline Shadow)
 *
 * Provides safe, fail-closed execution-level efficiency primitives:
 *   - ToolExecutionCache: version-, permission-, workspace-, and TTL-aware read-only result reuse
 *   - ExecutionLoopDetector: detects consecutive repeats, A->B->A->B oscillation, and error loops
 *   - ExecutionCheckpointStore: stores verified read-only execution checkpoints with strict invalidation
 *
 * Default mode is 'off' and this module is NOT wired into live host request paths.
 */

import crypto from 'node:crypto';

export const EXECUTION_EFFICIENCY_MODES = Object.freeze(['off', 'shadow', 'advisory']);

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function sha256Short(text, len = 16) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, len);
}

function normalizeVersionToken(resourceVersion) {
  if (resourceVersion == null) return 'none';
  if (typeof resourceVersion === 'string' || typeof resourceVersion === 'number') {
    return String(resourceVersion);
  }
  return sha256Short(stableStringify({
    contentHash: resourceVersion.contentHash ?? null,
    mtimeMs: resourceVersion.mtimeMs ?? null,
    size: resourceVersion.size ?? null,
    version: resourceVersion.version ?? null,
  }), 20);
}

function normalizePermissionScope(permissionScope) {
  if (permissionScope == null) return 'none';
  if (typeof permissionScope === 'string') return permissionScope;
  return sha256Short(stableStringify(permissionScope), 16);
}

/**
 * Version-aware, permission-aware, workspace-isolated read-only tool result cache.
 * Fail-closed: tools with sideEffect=true or readOnly!==true are never cached or reused.
 */
export class ToolExecutionCache {
  constructor({
    mode = 'off',
    defaultTtlMs = 5 * 60_000,
    maxEntries = 1000,
  } = {}) {
    this.mode = EXECUTION_EFFICIENCY_MODES.includes(mode) ? mode : 'off';
    this.defaultTtlMs = Math.max(1, Number(defaultTtlMs) || 5 * 60_000);
    this.maxEntries = Math.max(1, Number(maxEntries) || 1000);
    this.entries = new Map();
    this.stats = {
      lookups: 0,
      hits: 0,
      misses: 0,
      shadowHits: 0,
      bypassedOff: 0,
      bypassedSideEffect: 0,
      expired: 0,
      invalidated: 0,
    };
  }

  _buildKey({
    workspaceId = 'default',
    toolName = '',
    args = {},
    permissionScope = null,
    resourceVersion = null,
  }) {
    const argsHash = sha256Short(stableStringify(args ?? {}), 16);
    const permHash = normalizePermissionScope(permissionScope);
    const verHash = normalizeVersionToken(resourceVersion);
    return `${String(workspaceId)}|${String(toolName)}|${argsHash}|${permHash}|${verHash}`;
  }

  lookup({
    workspaceId = 'default',
    toolName = '',
    args = {},
    readOnly = false,
    sideEffect = false,
    permissionScope = null,
    resourceVersion = null,
    now = Date.now(),
  } = {}) {
    this.stats.lookups += 1;
    if (this.mode === 'off') {
      this.stats.bypassedOff += 1;
      return { hit: false, mode: this.mode, reason: 'mode_off' };
    }
    if (!readOnly || sideEffect === true) {
      this.stats.bypassedSideEffect += 1;
      return { hit: false, mode: this.mode, reason: 'not_read_only' };
    }

    const key = this._buildKey({ workspaceId, toolName, args, permissionScope, resourceVersion });
    const rec = this.entries.get(key);
    if (!rec) {
      this.stats.misses += 1;
      return { hit: false, mode: this.mode, reason: 'miss', key };
    }

    if (now > rec.expiresAt) {
      this.entries.delete(key);
      this.stats.expired += 1;
      this.stats.misses += 1;
      return { hit: false, mode: this.mode, reason: 'ttl_expired', key };
    }

    if (this.mode === 'shadow') {
      this.stats.shadowHits += 1;
      return {
        hit: false,
        wouldHit: true,
        mode: 'shadow',
        reason: 'shadow_only',
        key,
        reuseRef: rec.reuseRef,
      };
    }

    this.stats.hits += 1;
    return {
      hit: true,
      mode: this.mode,
      reason: 'cache_hit',
      key,
      result: rec.result,
      reuseRef: rec.reuseRef,
      savedCharsEstimate: Math.max(0, rec.resultChars - rec.reuseRef.length),
    };
  }

  store({
    workspaceId = 'default',
    toolName = '',
    args = {},
    resourcePath = null,
    readOnly = false,
    sideEffect = false,
    permissionScope = null,
    resourceVersion = null,
    result = '',
    ttlMs = this.defaultTtlMs,
    now = Date.now(),
  } = {}) {
    if (this.mode === 'off' || !readOnly || sideEffect === true) {
      return { stored: false, reason: this.mode === 'off' ? 'mode_off' : 'not_read_only' };
    }
    const key = this._buildKey({ workspaceId, toolName, args, permissionScope, resourceVersion });
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }
    const text = typeof result === 'string' ? result : stableStringify(result ?? '');
    const digest = sha256Short(text, 12);
    const reuseRef = `[CachedToolResult: tool=${toolName}, sha256=${digest}, chars=${text.length}, ver=${normalizeVersionToken(resourceVersion)}]`;
    this.entries.set(key, {
      key,
      workspaceId: String(workspaceId),
      resourcePath: resourcePath ? String(resourcePath) : null,
      toolName: String(toolName),
      result,
      resultChars: text.length,
      reuseRef,
      createdAt: now,
      expiresAt: now + Math.max(1, Number(ttlMs) || this.defaultTtlMs),
    });
    return { stored: true, key, reuseRef };
  }

  invalidate({ workspaceId = null, resourcePath = null } = {}) {
    let removed = 0;
    for (const [k, rec] of this.entries.entries()) {
      const matchWs = workspaceId == null || rec.workspaceId === String(workspaceId);
      const matchPath = resourcePath == null || rec.resourcePath === String(resourcePath);
      if (matchWs && matchPath) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    this.stats.invalidated += removed;
    return removed;
  }

  getStats() {
    return { ...this.stats, size: this.entries.size, mode: this.mode };
  }
}

/**
 * Detects unproductive execution loops:
 *   - consecutive identical calls without state/version progress
 *   - alternating A->B->A->B oscillation without state/version progress
 *   - repeated identical errors
 */
export class ExecutionLoopDetector {
  constructor({
    mode = 'off',
    windowSize = 12,
    maxConsecutiveIdentical = 3,
    maxOscillationCycles = 2,
    maxRepeatedErrors = 3,
  } = {}) {
    this.mode = EXECUTION_EFFICIENCY_MODES.includes(mode) ? mode : 'off';
    this.windowSize = Math.max(4, Number(windowSize) || 12);
    this.maxConsecutiveIdentical = Math.max(2, Number(maxConsecutiveIdentical) || 3);
    this.maxOscillationCycles = Math.max(2, Number(maxOscillationCycles) || 2);
    this.maxRepeatedErrors = Math.max(2, Number(maxRepeatedErrors) || 3);
    this.historyBySession = new Map();
    this.errorCountsBySession = new Map();
  }

  record({
    sessionId = 'default',
    toolName = '',
    args = {},
    stateVersion = null,
    error = null,
  } = {}) {
    if (this.mode === 'off') {
      return { detected: false, mode: 'off', kind: null, evidence: null };
    }

    const sig = `${String(toolName)}|${sha256Short(stableStringify(args ?? {}), 12)}|${stateVersion ?? 'no_ver'}`;
    if (error != null && String(error).trim() !== '') {
      const errMap = this.errorCountsBySession.get(sessionId) || new Map();
      const errSig = `${String(toolName)}|${String(error).trim().slice(0, 120)}`;
      const count = (errMap.get(errSig) || 0) + 1;
      errMap.set(errSig, count);
      this.errorCountsBySession.set(sessionId, errMap);
      if (count >= this.maxRepeatedErrors) {
        return {
          detected: true,
          mode: this.mode,
          kind: 'repeated_error_loop',
          evidence: { toolName, count, threshold: this.maxRepeatedErrors },
        };
      }
    }

    const hist = this.historyBySession.get(sessionId) || [];
    hist.push(sig);
    if (hist.length > this.windowSize) hist.shift();
    this.historyBySession.set(sessionId, hist);

    // Consecutive identical check
    let consecutive = 0;
    for (let i = hist.length - 1; i >= 0; i -= 1) {
      if (hist[i] === sig) consecutive += 1;
      else break;
    }
    if (consecutive >= this.maxConsecutiveIdentical) {
      return {
        detected: true,
        mode: this.mode,
        kind: 'consecutive_identical_loop',
        evidence: { toolName, count: consecutive, threshold: this.maxConsecutiveIdentical },
      };
    }

    // Oscillation A -> B -> A -> B check
    const needed = this.maxOscillationCycles * 2;
    if (hist.length >= needed) {
      const tail = hist.slice(-needed);
      const a = tail[0];
      const b = tail[1];
      if (a !== b) {
        let matches = true;
        for (let i = 0; i < tail.length; i += 1) {
          if (tail[i] !== (i % 2 === 0 ? a : b)) {
            matches = false;
            break;
          }
        }
        if (matches) {
          return {
            detected: true,
            mode: this.mode,
            kind: 'oscillation_loop',
            evidence: { cycleLength: 2, cycles: this.maxOscillationCycles, tools: [a.split('|')[0], b.split('|')[0]] },
          };
        }
      }
    }

    return { detected: false, mode: this.mode, kind: null, evidence: null };
  }
}

/**
 * Stores verified read-only execution checkpoints bound to workspace, resourceVersion,
 * permissionScope, and TTL so stale evidence is never reused.
 */
export class ExecutionCheckpointStore {
  constructor({ mode = 'off', defaultTtlMs = 5 * 60_000 } = {}) {
    this.mode = EXECUTION_EFFICIENCY_MODES.includes(mode) ? mode : 'off';
    this.defaultTtlMs = Math.max(1, Number(defaultTtlMs) || 5 * 60_000);
    this.checkpoints = new Map();
  }

  _key(workspaceId, checkpointId) {
    return `${String(workspaceId)}|${String(checkpointId)}`;
  }

  save({
    workspaceId = 'default',
    checkpointId,
    evidence,
    resourceVersion = null,
    permissionScope = null,
    ttlMs = this.defaultTtlMs,
    now = Date.now(),
  } = {}) {
    if (this.mode === 'off' || !checkpointId) return { saved: false, reason: this.mode === 'off' ? 'mode_off' : 'missing_id' };
    const k = this._key(workspaceId, checkpointId);
    this.checkpoints.set(k, {
      checkpointId: String(checkpointId),
      workspaceId: String(workspaceId),
      evidence,
      versionToken: normalizeVersionToken(resourceVersion),
      permissionToken: normalizePermissionScope(permissionScope),
      expiresAt: now + Math.max(1, Number(ttlMs) || this.defaultTtlMs),
    });
    return { saved: true, key: k };
  }

  restore({
    workspaceId = 'default',
    checkpointId,
    resourceVersion = null,
    permissionScope = null,
    now = Date.now(),
  } = {}) {
    if (this.mode === 'off') return { valid: false, reason: 'mode_off' };
    const k = this._key(workspaceId, checkpointId);
    const cp = this.checkpoints.get(k);
    if (!cp) return { valid: false, reason: 'not_found' };
    if (now > cp.expiresAt) {
      this.checkpoints.delete(k);
      return { valid: false, reason: 'ttl_expired' };
    }
    if (cp.versionToken !== normalizeVersionToken(resourceVersion)) {
      return { valid: false, reason: 'version_mismatch' };
    }
    if (cp.permissionToken !== normalizePermissionScope(permissionScope)) {
      return { valid: false, reason: 'permission_mismatch' };
    }
    if (this.mode === 'shadow') {
      return { valid: false, wouldRestore: true, reason: 'shadow_only', evidence: cp.evidence };
    }
    return { valid: true, reason: 'checkpoint_valid', evidence: cp.evidence };
  }
}
