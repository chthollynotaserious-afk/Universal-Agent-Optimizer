/**
 * Universal Static Context Deduplication (Opt-3 evolved)
 *
 * Generalizes static & semi-static deduplication beyond Denia:
 *   - Supports arbitrary named staticBlocks & subBlocks (e.g. persona, rules, repoMap)
 *   - Supports incremental item tracking by ID (memory/RAG chunks)
 *   - Never mutates historical messages, preserving prefix KV Cache
 */

import crypto from 'node:crypto';

export const DEFAULT_UNIVERSAL_DEDUP_CONFIG = Object.freeze({
  refreshEveryTurns: 25,
  maxTrackedItemIds: 300,
});

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function prepareItems(items) {
  if (!Array.isArray(items)) return [];
  // A retraction takes precedence over stale copies in the same batch.
  // Strip the body even when no session exists to track deduplication.
  const removed = new Set();
  for (const item of items) {
    if (item?.retracted === true && item.id != null) removed.add(String(item.id));
  }
  const result = [];
  for (const item of items) {
    if (item?.retracted === true) {
      if (item.id != null) result.push({ id: item.id, retracted: true });
    } else if (item?.id == null || !removed.has(String(item.id))) {
      result.push(item);
    }
  }
  return result;
}

export function evaluateUniversalDedup({
  sessionId,
  staticText = '',
  subBlocks = {},
  items = [],
  prevState = null,
  forceFull = false,
  config = {},
} = {}) {
  const cfg = { ...DEFAULT_UNIVERSAL_DEDUP_CONFIG, ...config };
  const itemList = prepareItems(items);
  if (!sessionId) {
    return {
      canOmitStatic: false,
      staticText,
      emittedSubBlocks: { ...subBlocks },
      emittedItems: itemList,
      pendingCommit: null,
    };
  }

  const staticHash = sha256(`u1|${sessionId}|${staticText}`);
  const maxTurns = Math.max(1, Number(cfg.refreshEveryTurns) || 25);

  const canOmitStatic = Boolean(
    !forceFull
      && prevState
      && prevState.sessionId === sessionId
      && prevState.staticHash === staticHash
      && Number(prevState.turnsSinceFullInject || 0) < maxTurns
  );

  const nextSubHashes = {};
  const emittedSubBlocks = {};
  for (const [k, val] of Object.entries(subBlocks || {})) {
    const raw = String(val ?? '');
    const h = raw ? sha256(raw).slice(0, 16) : '';
    nextSubHashes[k] = h;
    if (!canOmitStatic || !h || prevState?.subHashes?.[k] !== h) {
      if (raw) emittedSubBlocks[k] = raw;
    }
  }

  // Preserve ID-only semantics for immutable items. A revision or tombstone
  // changes only the appended tail. Do not store the item body in dedup state.
  const versions = new Map(canOmitStatic
    ? (prevState.injectedItemIds || []).map(id => [String(id), null]) : []);
  if (canOmitStatic) {
    for (const [id, version] of prevState.itemVersions || []) versions.set(id, version);
  }
  const emittedItems = [];
  for (const item of itemList) {
    if (item?.id == null) { emittedItems.push(item); continue; }
    const id = String(item.id);
    const revision = item.version ?? item.contentHash ?? null;
    const version = item.retracted === true ? 'removed' : revision == null ? null : sha256(JSON.stringify(revision));
    if (versions.get(id) === version) continue;
    emittedItems.push(item);
    versions.delete(id);
    versions.set(id, version);
  }
  const tracked = [...versions].slice(-Math.max(1, cfg.maxTrackedItemIds));

  return {
    canOmitStatic,
    staticText: canOmitStatic ? '' : staticText,
    emittedSubBlocks,
    emittedItems,
    pendingCommit: {
      sessionId,
      staticHash,
      omitted: canOmitStatic,
      subHashes: nextSubHashes,
      injectedItemIds: tracked.map(([id]) => id),
      itemVersions: tracked.filter(([, version]) => version !== null),
    },
  };
}

export function commitUniversalDedupState(prevState, pendingCommit, now = Date.now()) {
  if (!pendingCommit) return prevState;
  return {
    sessionId: pendingCommit.sessionId,
    staticHash: pendingCommit.staticHash,
    turnsSinceFullInject: pendingCommit.omitted ? Number(prevState?.turnsSinceFullInject || 0) + 1 : 0,
    updatedAt: now,
    subHashes: pendingCommit.subHashes || {},
    injectedItemIds: pendingCommit.injectedItemIds || [],
    itemVersions: pendingCommit.itemVersions || [],
  };
}
