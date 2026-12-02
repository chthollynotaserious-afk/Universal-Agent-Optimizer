/**
 * Tool Result Retention & On-Demand Recovery (P1)
 *
 * Inspired by context-compress & Headroom CCR, implemented with zero external dependencies:
 *   - Retains full original tool outputs locally (memory + optional disk persistence)
 *   - Returns a compact summary handle with original sha256 & line/char stats for context
 *   - Allows exact recovery via retrieve(refId, { startLine, endLine, query, maxChars })
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { compactJsonText, DEFAULT_STRIP_KEYS, DEFAULT_PRIORITY_KEYS } from './compact-json.js';

export const FRESHNESS_CLASSES = Object.freeze([
  'immutable',
  'validatable',
  'volatile',
  'side_effect',
]);

/**
 * Pure advisory reuse check for retained tool outputs (fail-closed, default off).
 * Never mutates entry or triggers execution; returns an advisory verdict only.
 */
export function canReuse(entry, currentValidator = null, principal = null, { now = Date.now() } = {}) {
  const deny = (reason, classification = 'not_reusable') => ({
    reusable: false,
    advisoryOnly: true,
    classification,
    reason,
  });

  if (!entry || typeof entry !== 'object') return deny('missing_entry');
  const freshness = entry.freshness_class || entry.freshnessClass || null;
  if (freshness === 'side_effect') return deny('side_effect_forbidden');
  if (!FRESHNESS_CLASSES.includes(freshness)) return deny('unknown_freshness');

  const versionKey = entry.version_key || entry.versionKey || null;
  const scope = entry.scope && typeof entry.scope === 'object' ? entry.scope : null;
  const validUntil = entry.valid_until ?? entry.validUntil ?? null;

  if (
    !versionKey
    || !scope?.principalId
    || !scope?.workspaceId
    || !scope?.permissionScope
    || !scope?.toolName
    || !scope?.resource
    || !principal?.principalId
    || !principal?.workspaceId
    || !principal?.permissionScope
    || !currentValidator
    || typeof currentValidator !== 'object'
    || !currentValidator.toolName
    || !currentValidator.resource
  ) {
    return deny('missing_required_context_or_validator');
  }

  if (principal.permissionRevoked === true || currentValidator.permissionRevoked === true
      || currentValidator.permissionGranted !== true) {
    return deny('permission_revoked_or_mismatch');
  }
  if (String(principal.principalId) !== String(scope.principalId)) {
    return deny('cross_principal_forbidden');
  }
  if (String(principal.workspaceId) !== String(scope.workspaceId)) {
    return deny('cross_workspace_forbidden');
  }
  if (String(principal.permissionScope) !== String(scope.permissionScope)) {
    return deny('permission_revoked_or_mismatch');
  }
  if (scope.toolName !== currentValidator.toolName) {
    return deny('tool_mismatch');
  }
  if (scope.resource !== currentValidator.resource) {
    return deny('resource_mismatch');
  }

  if (freshness === 'volatile') {
    if (validUntil == null || !Number.isFinite(Number(validUntil)) || Number(now) > Number(validUntil)) {
      return deny('ttl_expired');
    }
  } else if (validUntil != null && Number.isFinite(Number(validUntil)) && Number(now) > Number(validUntil)) {
    return deny('ttl_expired');
  }

  const validatorKey = currentValidator.version_key || currentValidator.versionKey || null;
  const validatorSha = currentValidator.contentSha256 || currentValidator.sha256 || null;
  if (typeof versionKey !== 'string' || !/^(commit|blob|sha256|revision|etag|mtime\+size):.+$/.test(versionKey)) {
    return deny('unknown_version');
  }
  if (!validatorKey && !validatorSha) {
    return deny('missing_required_context_or_validator');
  }

  // mtime+size alone never proves content is unchanged (e.g. cp -p / git checkout)
  if (String(versionKey).startsWith('mtime+size:')) {
    if (validatorKey && String(validatorKey) !== String(versionKey)) {
      return deny('version_mismatch');
    }
    if (!validatorSha) {
      return deny('mtime_size_not_content_proof', 'possibly_unchanged');
    }
    if (!entry.sha256 || String(validatorSha) !== String(entry.sha256)) {
      return deny('content_changed_same_mtime_size');
    }
    return {
      reusable: true,
      advisoryOnly: true,
      classification: 'verified_unchanged',
      reason: 'verified_unchanged',
    };
  }

  if (!validatorKey || String(validatorKey) !== String(versionKey)) {
    return deny('version_mismatch');
  }
  if (validatorSha && entry.sha256 && String(validatorSha) !== String(entry.sha256)) {
    return deny('content_hash_mismatch');
  }

  return {
    reusable: true,
    advisoryOnly: true,
    classification: 'verified_unchanged',
    reason: 'verified_unchanged',
  };
}

export class ToolResultRetentionStore {
  constructor({
    dir = null,
    maxInlineChars = 2400,
    headChars = 700,
    tailChars = 500,
    maxEntries = 1000,
    compactJson = true,
    maxArrayItems = 20,
    maxBatchChars = 4000,
    stripKeys = DEFAULT_STRIP_KEYS,
    priorityKeys = DEFAULT_PRIORITY_KEYS,
    truncateByProfile = {},
  } = {}) {
    this.dir = dir;
    this.maxInlineChars = maxInlineChars;
    this.headChars = headChars;
    this.tailChars = tailChars;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    // lossless JSON slimming (runs before compression); UAO_COMPACT_JSON=0|1 overrides the option
    const envCj = process.env.UAO_COMPACT_JSON;
    this.compactJson = envCj === '0' || envCj === 'false' ? false : (envCj === '1' || envCj === 'true' ? true : compactJson !== false);
    this.maxArrayItems = maxArrayItems;
    this.maxBatchChars = maxBatchChars;
    this.stripKeys = stripKeys;
    this.priorityKeys = priorityKeys;
    // per-profile switch for budget-driven array dropping; output-first never drops items (input stays semantically lossless)
    this.truncateByProfile = { 'cache-protect': true, aggressive: true, 'output-first': false, ...truncateByProfile };
    this.compactStats = { applied: 0, charsSaved: 0 };
  }

  /** Lossless JSON slimming of one tool output; returns the input untouched when disabled / not JSON / no gain. */
  compact(text, profileName = null) {
    if (!this.compactJson) return { text, changed: false, stats: { skipped: 'disabled' } };
    const r = compactJsonText(text, { maxArrayItems: this.maxArrayItems, maxBatchChars: this.maxBatchChars, stripKeys: this.stripKeys, priorityKeys: this.priorityKeys, truncate: profileName == null ? true : this.truncateByProfile[profileName] !== false });
    if (r.changed) { this.compactStats.applied += 1; this.compactStats.charsSaved += r.stats.charsBefore - r.stats.charsAfter; }
    return r;
  }

  retain({
    toolName = 'tool',
    rawOutput,
    now = Date.now(),
    version_key = null,
    versionKey = null,
    freshness_class = null,
    freshnessClass = null,
    scope = null,
    valid_until = null,
    validUntil = null,
  }) {
    const text = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput ?? '', null, 2);
    if (text.length <= this.maxInlineChars) {
      return {
        retained: false,
        refId: null,
        inlineText: text,
        originalChars: text.length,
      };
    }

    const sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    const refId = `tr_${sha256.slice(0, 12)}`;
    const lines = text.split(/\r?\n/);

    const resolvedVersionKey = version_key ?? versionKey ?? null;
    const resolvedFreshness = freshness_class ?? freshnessClass ?? null;
    const resolvedValidUntil = valid_until ?? validUntil ?? null;
    const record = {
      refId,
      toolName,
      sha256,
      originalChars: text.length,
      lineCount: lines.length,
      createdAt: now,
      ...(resolvedVersionKey ? { version_key: resolvedVersionKey } : {}),
      ...(resolvedFreshness ? { freshness_class: resolvedFreshness } : {}),
      ...(scope && typeof scope === 'object' ? { scope: { ...scope } } : {}),
      ...(resolvedValidUntil != null ? { valid_until: resolvedValidUntil } : {}),
      text,
    };

    if (!this.entries.has(refId) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }
    this.entries.set(refId, record);

    if (this.dir) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(path.join(this.dir, `${refId}.txt`), text, 'utf8');
      } catch {}
    }

    const head = text.slice(0, this.headChars).trimEnd();
    const tail = text.slice(-this.tailChars).trimStart();
    const omittedChars = Math.max(0, text.length - head.length - tail.length);
    const inlineText = [
      `[Retained Tool Output: refId=${refId}, tool=${toolName}, chars=${text.length}, lines=${lines.length}, sha256=${sha256.slice(0, 10)}]`,
      '--- HEAD ---',
      head,
      `--- MIDDLE OMITTED: ${omittedChars} chars (this is NOT the full output) ---`,
      '--- TAIL ---',
      tail,
      `[Use retrieveToolResult("${refId}", { startLine, endLine, query }) to inspect omitted middle lines.]`,
    ].join('\n');

    return {
      retained: true,
      refId,
      sha256,
      inlineText,
      originalChars: text.length,
      inlineChars: inlineText.length,
      lineCount: lines.length,
    };
  }

  _loadRaw(refId) {
    const cached = this.entries.get(refId);
    if (cached) return cached;
    if (this.dir) {
      const file = path.join(this.dir, `${refId}.txt`);
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8');
        const sha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
        const record = {
          refId,
          toolName: 'disk',
          sha256,
          originalChars: text.length,
          lineCount: text.split(/\r?\n/).length,
          text,
        };
        this.entries.set(refId, record);
        return record;
      }
    }
    return null;
  }

  retrieve(refId, { startLine = null, endLine = null, query = null, contextLines = 2, maxChars = 6000 } = {}) {
    const record = this._loadRaw(refId);
    if (!record) return { found: false, refId, content: '', reason: 'not_found' };

    const lines = record.text.split(/\r?\n/);

    if (query) {
      const q = String(query).toLowerCase();
      const matchedLineNums = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(q)) matchedLineNums.push(i);
      }
      if (matchedLineNums.length === 0) {
        return { found: true, refId, sha256: record.sha256, matches: 0, content: '' };
      }
      const pickedIndices = new Set();
      for (const idx of matchedLineNums) {
        const from = Math.max(0, idx - contextLines);
        const to = Math.min(lines.length - 1, idx + contextLines);
        for (let j = from; j <= to; j += 1) pickedIndices.add(j);
      }
      const snippet = [...pickedIndices]
        .sort((a, b) => a - b)
        .map((idx) => `${idx + 1}: ${lines[idx]}`)
        .join('\n')
        .slice(0, maxChars);
      return {
        found: true,
        refId,
        sha256: record.sha256,
        matches: matchedLineNums.length,
        content: snippet,
      };
    }

    if (startLine != null || endLine != null) {
      const from = Math.max(1, Number(startLine) || 1);
      const to = Math.min(lines.length, Number(endLine) || from + 100);
      const slice = lines
        .slice(from - 1, to)
        .map((line, offset) => `${from + offset}: ${line}`)
        .join('\n')
        .slice(0, maxChars);
      return {
        found: true,
        refId,
        sha256: record.sha256,
        startLine: from,
        endLine: to,
        totalLines: lines.length,
        content: slice,
      };
    }

    return {
      found: true,
      refId,
      sha256: record.sha256,
      totalLines: lines.length,
      content: record.text.slice(0, maxChars),
      truncated: record.text.length > maxChars,
    };
  }
}
