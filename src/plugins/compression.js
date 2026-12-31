/**
 * Compression Plugin Interface + Single-Compressor Guard + Quality/Cost Gate
 *
 * Guarantees:
 *   1. Content is NEVER passed through two lossy compressors in sequence.
 *   2. Quality Gate (ContextPilot-inspired, default threshold 72/100) + Net Savings Gate:
 *      if quality drops below threshold OR compression increases net cost (e.g. cache rebuild),
 *      safely falls back to the unmodified original content.
 */

import crypto from 'node:crypto';
import { estimateTokens, shouldRewritePrefix } from '../core/cache-economics.js';
import { missingProtectedLines, missingProtectedSpans, PROTECTED_BLOCK_HEADER } from '../core/model-profile.js';

function isStructuredJson(text) {
  const s = String(text ?? '').trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return false;
  try {
    const v = JSON.parse(s);
    return v !== null && typeof v === 'object';
  } catch {
    return false;
  }
}

export class SingleCompressorCoordinator {
  constructor({
    plugins = [],
    minQualityScore = 72,
    retentionStore = null,
    auditLog = null,
    protectedContent = true, // false to disable, or { patterns, maxLines, maxLineChars }
  } = {}) {
    this.protectedContent = protectedContent;
    this.plugins = plugins;
    this.minQualityScore = minQualityScore;
    this.retentionStore = retentionStore;
    this.auditLog = auditLog;
  }

  /**
   * Re-append lines carrying IDs / paths / ports / hashes that compression dropped.
   * Measure the entire candidate, including protection and recall instructions.
   */
  _withProtected(raw, content) {
    if (!this.protectedContent) return { content, protectedLines: 0 };
    const opts = typeof this.protectedContent === 'object' ? this.protectedContent : {};
    const missing = missingProtectedLines(raw, content, opts);
    // A single-line payload (minified JSON, one-shot MCP dump) is one "line" and is skipped by the
    // line-based scan above. Fall back to scanning the raw string so those IDs still survive.
    const spans = missingProtectedSpans(raw, content, opts)
      .filter((s) => !missing.includes(s) && !content.includes(s));
    const kept = [...missing, ...spans];
    if (kept.length === 0) return { content, protectedLines: 0 };
    const merged = `${content}\n${PROTECTED_BLOCK_HEADER}\n${kept.join('\n')}`;
    return { content: merged, protectedLines: kept.length };
  }

  _checkCandidate(raw, candidate, originalRefId) {
    const { content, protectedLines } = this._withProtected(raw, candidate);
    const deltaChars = content.length - raw.length;
    const deltaTokens = estimateTokens(content) - estimateTokens(raw);
    if (deltaChars < 0 && deltaTokens < 0 && candidate.trim()) {
      return { content, protectedLines, tokensSaved: -deltaTokens };
    }
    const fallbackReason = protectedLines ? 'protected_content_no_savings' : 'no_net_savings';
    this.auditLog?.log('compression', 'no_gain', { fallbackReason, deltaChars, deltaTokens });
    return { fallback: {
      ok: true, applied: false, content: raw, originalRefId, tokensSaved: 0,
      fallbackReason, deltaChars, deltaTokens,
    } };
  }

  register(plugin) {
    this.plugins.push(plugin);
  }

  _hash(text) {
    return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
  }

  /**
   * Compress a single content item at most once, enforcing quality and cache-cost gates.
   */
  async compressOnce(item, {
    contentType = 'tool_output',
    budgetTokens = null,
    preservePrefix = false,
    expectedRemainingTurns = 1,
    model = 'deepseek-chat',
    alreadyCompressedBy = null,
  } = {}) {
    const raw = typeof item === 'string' ? item : JSON.stringify(item ?? '');
    if (alreadyCompressedBy) {
      return {
        ok: true,
        applied: false,
        content: raw,
        compressedBy: alreadyCompressedBy,
        fallbackReason: 'already_compressed_guard',
      };
    }

    const contentHash = this._hash(raw);
    const candidates = this.plugins.filter(
      (p) => !p.supportedContentTypes || p.supportedContentTypes.includes(contentType)
    );

    for (const plugin of candidates) {
      let available = false;
      try {
        available = await plugin.isAvailable();
      } catch {
        available = false;
      }
      if (!available) continue;

      try {
        const res = await plugin.compress({
          content: raw,
          contentType,
          budgetTokens,
          preservePrefix,
          contentHash,
        });

        if (!res || res.ok !== true || typeof res.content !== 'string') {
          this.auditLog?.log('compression', 'fallback', {
            plugin: plugin.name,
            reason: res?.fallbackReason || 'plugin_returned_not_ok',
          });
          continue;
        }

        const quality = Number(res.qualityScore);
        if (Number.isFinite(quality) && quality < this.minQualityScore) {
          this.auditLog?.log('compression', 'quality_gate_reject', {
            plugin: plugin.name,
            quality,
            minQualityScore: this.minQualityScore,
          });
          return {
            ok: true,
            applied: false,
            content: raw,
            fallbackReason: `quality_below_${this.minQualityScore}`,
          };
        }

        const checked = this._checkCandidate(raw, res.content, res.originalRefId || null);
        if (checked.fallback) return checked.fallback;
        const { tokensSaved } = checked;

        if (preservePrefix && res.mutatedPrefixTokens > 0) {
          const econ = shouldRewritePrefix({
            tokensSaved,
            invalidatedPrefixTokens: res.mutatedPrefixTokens,
            expectedRemainingTurns,
            compressionOverheadCost: Number(res.overheadCost) || 0,
            model,
          });
          if (!econ.worthwhile) {
            this.auditLog?.log('compression', 'cache_gate_reject', {
              plugin: plugin.name,
              netExpectedSavings: econ.netExpectedSavings,
            });
            return {
              ok: true,
              applied: false,
              content: raw,
              fallbackReason: 'cache_rebuild_cost_exceeds_savings',
            };
          }
        }

        // Optionally retain original before returning compressed text
        let originalRefId = res.originalRefId || null;
        if (!originalRefId && this.retentionStore && tokensSaved > 0) {
          const retained = this.retentionStore.retain({ toolName: contentType, rawOutput: raw });
          originalRefId = retained.refId;
        }

        return {
          ok: true,
          applied: true,
          content: checked.content,
          compressedBy: plugin.name,
          originalRefId,
          qualityScore: Number.isFinite(quality) ? quality : null,
          tokensSaved,
        };
      } catch (err) {
        this.auditLog?.log('compression', 'plugin_error_fallback', {
          plugin: plugin.name,
          error: err?.message || String(err),
        });
      }
    }

    // Fallback to built-in lossless retention handle if raw exceeds inline limit
    if (this.retentionStore && contentType === 'tool_output') {
      // Structured payloads must never go through head/tail slicing: it cuts the middle out of a
      // single-line JSON blob and silently drops facts (measured: a 10 KB MCP dump lost an ID that
      // sat at item 30). Ordered compaction is the only lossless option here, so bail out instead.
      if (isStructuredJson(raw)) {
        return {
          ok: true,
          applied: false,
          content: raw,
          fallbackReason: 'structured_json_skips_inline_truncation',
        };
      }
      const retained = this.retentionStore.retain({ toolName: contentType, rawOutput: raw });
      if (retained.retained) {
        const prot = this._checkCandidate(raw, retained.inlineText, retained.refId);
        if (prot.fallback) return prot.fallback;
        return {
          ok: true,
          applied: true,
          content: prot.content,
          compressedBy: 'builtin-retention',
          originalRefId: retained.refId,
          protectedLines: prot.protectedLines,
          tokensSaved: prot.tokensSaved,
        };
      }
    }

    return {
      ok: true,
      applied: false,
      content: raw,
      fallbackReason: 'no_compression_applied',
    };
  }
}
