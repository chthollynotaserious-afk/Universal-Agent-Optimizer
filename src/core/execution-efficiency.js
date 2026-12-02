/**
 * Execution Efficiency Primitives (Default Off / Advisory-Only)
 *
 * Converged fail-closed primitives aligned with tool-output-retention & turn-guard:
 *   - ToolExecutionCache: version-, permission-, principal-, workspace-, and TTL-aware advisory cache
 *   - ExecutionLoopDetector: detects consecutive repeats, A->B->A->B oscillation, and error loops
 *   - ExecutionCheckpointStore: stores verified read-only checkpoints with strict invalidation
 *
 * Default mode is 'off', 'advisory' only returns suggestions (never auto-skips tool execution),
 * and this module is NOT wired into live host request paths.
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

/**
 * Extract a trusted content-verified version token.
 * mtimeMs + size alone is NOT sufficient proof that content is unchanged.
 */
function normalizeTrustedVersionToken(resourceVersion) {
  if (resourceVersion == null) return null;
  if (typeof resourceVersion === 'string' || typeof resourceVersion === 'number') {
    const s = String(resourceVersion).trim();
    if (!s || s.startsWith('mtime+size:')) return null;
    return s;
  }
  if (typeof resourceVersion !== 'object') return null;
  const strongVer = resourceVersion.contentHash ?? resourceVersion.sha256 ?? resourceVersion.version ?? resourceVersion.commit ?? resourceVersion.blob ?? resourceVersion.revision ?? resourceVersion.etag ?? null;
  if (!strongVer) return null;
  return sha256Short(stableStringify({
    strongVer,
    mtimeMs: resourceVersion.mtimeMs ?? null,
    size: resourceVersion.size ?? null,
  }), 20);
}

function normalizePermissionScope(permissionScope) {
  if (permissionScope == null || permissionScope === '') return null;
  if (typeof permissionScope === 'string') return permissionScope;
  return sha256Short(stableStringify(permissionScope), 16);
}

/**
 * Version-aware, permission-aware, principal- & workspace-isolated read-only advisory cache.
 * Fail-closed:
 *   - sideEffect=true or readOnly!==true is never cached/reused
 *   - missing principalId / workspaceId / permissionScope / trusted resourceVersion / validator -> denied
 *   - permissionRevoked=true -> denied
 *   - mtime+size without contentHash -> denied (possibly_unchanged only, never reused)
 *   - advisory mode returns suggestion only (hit: false, suggestedReuse: true, advisoryOnly: true)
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
      advisorySuggestions: 0,
      misses: 0,
      shadowHits: 0,
      bypassedOff: 0,
      bypassedSideEffect: 0,
      rejectedUnsafeContext: 0,
      expired: 0,
      invalidated: 0,
    };
  }

  _buildKey({
    principalId,
    workspaceId,
    toolName,
    args = {},
    permissionScope,
    versionToken,
  }) {
    const argsHash = sha256Short(stableStringify(args ?? {}), 16);
    const permHash = normalizePermissionScope(permissionScope);
    return `${String(principalId)}|${String(workspaceId)}|${String(toolName)}|${argsHash}|${permHash}|${versionToken}`;
  }

  lookup({
    principalId = null,
    workspaceId = null,
    toolName = '',
    args = {},
    readOnly = false,
    sideEffect = false,
    permissionScope = null,
    permissionRevoked = false,
    resourceVersion = null,
    validator = null,
    now = Date.now(),
  } = {}) {
    this.stats.lookups += 1;
    const deny = (reason, classification = 'not_reusable', extra = {}) => ({
      hit: false,
      suggestedReuse: false,
      advisoryOnly: true,
      mode: this.mode,
      classification,
      reason,
      ...extra,
    });

    if (this.mode === 'off') {
      this.stats.bypassedOff += 1;
      return deny('mode_off');
    }
    if (!readOnly || sideEffect === true) {
      this.stats.bypassedSideEffect += 1;
      return deny('not_read_only');
    }
    if (permissionRevoked === true || validator?.permissionRevoked === true) {
      this.stats.rejectedUnsafeContext += 1;
      return deny('permission_revoked');
    }
    const permToken = normalizePermissionScope(permissionScope);
    const activeVersion = validator?.resourceVersion ?? resourceVersion;
    const versionToken = normalizeTrustedVersionToken(activeVersion);
    if (!principalId || !workspaceId || !permToken) {
      this.stats.rejectedUnsafeContext += 1;
      return deny('missing_principal_workspace_or_permission');
    }
    if (!activeVersion) {
      this.stats.rejectedUnsafeContext += 1;
      return deny('missing_validator_or_version');
    }
    if (!versionToken) {
      this.stats.rejectedUnsafeContext += 1;
      return deny('mtime_size_not_content_proof', 'possibly_unchanged');
    }

    const key = this._buildKey({
      principalId,
      workspaceId,
      toolName,
      args,
      permissionScope: permToken,
      versionToken,
    });
    const rec = this.entries.get(key);
    if (!rec) {
      this.stats.misses += 1;
      return deny('miss', 'not_reusable', { key });
    }

    if (now > rec.expiresAt) {
      this.entries.delete(key);
      this.stats.expired += 1;
      this.stats.misses += 1;
      return deny('ttl_expired', 'not_reusable', { key });
    }

    if (this.mode === 'shadow') {
      this.stats.shadowHits += 1;
      return {
        hit: false,
        suggestedReuse: false,
        wouldSuggestReuse: true,
        advisoryOnly: true,
        mode: 'shadow',
        classification: 'verified_unchanged',
        reason: 'shadow_only',
        key,
        reuseRef: rec.reuseRef,
      };
    }

    this.stats.advisorySuggestions += 1;
    return {
      hit: false,
      suggestedReuse: true,
      advisoryOnly: true,
      mode: 'advisory',
      classification: 'verified_unchanged',
      reason: 'advisory_suggestion',
      key,
      result: rec.result,
      reuseRef: rec.reuseRef,
      savedCharsEstimate: Math.max(0, rec.resultChars - rec.reuseRef.length),
    };
  }

  store({
    principalId = null,
    workspaceId = null,
    toolName = '',
    args = {},
    resourcePath = null,
    readOnly = false,
    sideEffect = false,
    permissionScope = null,
    permissionRevoked = false,
    resourceVersion = null,
    result = '',
    ttlMs = this.defaultTtlMs,
    now = Date.now(),
  } = {}) {
    if (this.mode === 'off' || !readOnly || sideEffect === true || permissionRevoked === true) {
      return { stored: false, reason: this.mode === 'off' ? 'mode_off' : 'not_cacheable' };
    }
    const permToken = normalizePermissionScope(permissionScope);
    const versionToken = normalizeTrustedVersionToken(resourceVersion);
    if (!principalId || !workspaceId || !permToken || !versionToken) {
      return { stored: false, reason: 'missing_trusted_context_or_version' };
    }

    const key = this._buildKey({
      principalId,
      workspaceId,
      toolName,
      args,
      permissionScope: permToken,
      versionToken,
    });
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }
    const text = typeof result === 'string' ? result : stableStringify(result ?? '');
    const digest = sha256Short(text, 12);
    const reuseRef = `[CachedToolResult: tool=${toolName}, sha256=${digest}, chars=${text.length}, ver=${versionToken}]`;
    this.entries.set(key, {
      key,
      principalId: String(principalId),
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

  invalidate({ principalId = null, workspaceId = null, resourcePath = null } = {}) {
    let removed = 0;
    for (const [k, rec] of this.entries.entries()) {
      const matchPrincipal = principalId == null || rec.principalId === String(principalId);
      const matchWs = workspaceId == null || rec.workspaceId === String(workspaceId);
      const matchPath = resourcePath == null || rec.resourcePath === String(resourcePath);
      if (matchPrincipal && matchWs && matchPath) {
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
      return { detected: false, advisoryOnly: true, mode: 'off', kind: null, evidence: null };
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
          advisoryOnly: true,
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

    let consecutive = 0;
    for (let i = hist.length - 1; i >= 0; i -= 1) {
      if (hist[i] === sig) consecutive += 1;
      else break;
    }
    if (consecutive >= this.maxConsecutiveIdentical) {
      return {
        detected: true,
        advisoryOnly: true,
        mode: this.mode,
        kind: 'consecutive_identical_loop',
        evidence: { toolName, count: consecutive, threshold: this.maxConsecutiveIdentical },
      };
    }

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
            advisoryOnly: true,
            mode: this.mode,
            kind: 'oscillation_loop',
            evidence: { cycleLength: 2, cycles: this.maxOscillationCycles, tools: [a.split('|')[0], b.split('|')[0]] },
          };
        }
      }
    }

    return { detected: false, advisoryOnly: true, mode: this.mode, kind: null, evidence: null };
  }
}

/**
 * Stores verified read-only execution checkpoints bound to principal, workspace,
 * trusted resourceVersion, permissionScope, and TTL.
 */
export class ExecutionCheckpointStore {
  constructor({ mode = 'off', defaultTtlMs = 5 * 60_000 } = {}) {
    this.mode = EXECUTION_EFFICIENCY_MODES.includes(mode) ? mode : 'off';
    this.defaultTtlMs = Math.max(1, Number(defaultTtlMs) || 5 * 60_000);
    this.checkpoints = new Map();
  }

  _key(principalId, workspaceId, checkpointId) {
    return `${String(principalId)}|${String(workspaceId)}|${String(checkpointId)}`;
  }

  save({
    principalId = null,
    workspaceId = null,
    checkpointId,
    evidence,
    resourceVersion = null,
    permissionScope = null,
    permissionRevoked = false,
    ttlMs = this.defaultTtlMs,
    now = Date.now(),
  } = {}) {
    if (this.mode === 'off' || !checkpointId || permissionRevoked === true) {
      return { saved: false, reason: this.mode === 'off' ? 'mode_off' : 'invalid_context' };
    }
    const versionToken = normalizeTrustedVersionToken(resourceVersion);
    const permissionToken = normalizePermissionScope(permissionScope);
    if (!principalId || !workspaceId || !versionToken || !permissionToken) {
      return { saved: false, reason: 'missing_trusted_context_or_version' };
    }
    const k = this._key(principalId, workspaceId, checkpointId);
    this.checkpoints.set(k, {
      checkpointId: String(checkpointId),
      principalId: String(principalId),
      workspaceId: String(workspaceId),
      evidence,
      versionToken,
      permissionToken,
      expiresAt: now + Math.max(1, Number(ttlMs) || this.defaultTtlMs),
    });
    return { saved: true, key: k };
  }

  restore({
    principalId = null,
    workspaceId = null,
    checkpointId,
    resourceVersion = null,
    permissionScope = null,
    permissionRevoked = false,
    now = Date.now(),
  } = {}) {
    if (this.mode === 'off') return { valid: false, advisoryOnly: true, reason: 'mode_off' };
    if (permissionRevoked === true) return { valid: false, advisoryOnly: true, reason: 'permission_revoked' };
    const permToken = normalizePermissionScope(permissionScope);
    const versionToken = normalizeTrustedVersionToken(resourceVersion);
    if (!principalId || !workspaceId || !permToken || !versionToken) {
      return { valid: false, advisoryOnly: true, reason: 'missing_trusted_context_or_version' };
    }
    const k = this._key(principalId, workspaceId, checkpointId);
    const cp = this.checkpoints.get(k);
    if (!cp) return { valid: false, advisoryOnly: true, reason: 'not_found' };
    if (now > cp.expiresAt) {
      this.checkpoints.delete(k);
      return { valid: false, advisoryOnly: true, reason: 'ttl_expired' };
    }
    if (cp.versionToken !== versionToken) {
      return { valid: false, advisoryOnly: true, reason: 'version_mismatch' };
    }
    if (cp.permissionToken !== permToken) {
      return { valid: false, advisoryOnly: true, reason: 'permission_mismatch' };
    }
    if (this.mode === 'shadow') {
      return { valid: false, wouldRestore: true, advisoryOnly: true, reason: 'shadow_only', evidence: cp.evidence };
    }
    return { valid: true, advisoryOnly: true, reason: 'checkpoint_valid', evidence: cp.evidence };
  }
}
