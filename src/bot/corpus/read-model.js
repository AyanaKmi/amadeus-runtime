// Derived read-only query model over a committed CorpusStore snapshot.
//
// The model only holds references to the immutable snapshot and indexes derived
// from it (maps, active items, chunks grouped by active item). It is cached by
// `${contentGen}:${tombstoneSeq}` and never mutates the snapshot. Dynamic
// admission inputs (chatKey, subscriptions, visibility, isDocumentAllowed,
// readSet/chatDerivedPaused, filters, clock, evidence floor) are evaluated on
// every query by search.js/access.js.

import { tokenStats } from './query-analysis.js';

const READ_MODEL_CACHE = new WeakMap(); // store -> { key, model }
const TOKEN_STATS_CACHE = new WeakMap(); // read model object -> Map<chunkId, stats>
const STATUS_COUNTS_CACHE = new WeakMap(); // store -> { key, projection }

/** Bounded per-generation chunk token statistics cache (in chunks). */
export const MAX_CHUNK_TOKEN_CACHE = 5000;

export function readModelGenerationKey(generation = {}) {
  const contentGen = Number.isInteger(generation.contentGen)
    ? generation.contentGen
    : (Number.isInteger(generation.stateVersion) ? generation.stateVersion : 0);
  const tombstoneSeq = Number.isInteger(generation.tombstoneSeq) ? generation.tombstoneSeq : 0;
  return `${contentGen}:${tombstoneSeq}`;
}

/**
 * Build a derived read-only model from a committed state snapshot.
 * Never modifies `snapshot`; callers must treat the returned model as read-only.
 */
export function buildReadModel(snapshot, { isWithdrawn = () => false, key = null, contentGen = 0, tombstoneSeq = 0 } = {}) {
  if (!snapshot || typeof snapshot !== 'object') throw new TypeError('read model requires a state snapshot');
  const docById = new Map();
  for (const doc of snapshot.documents ?? []) docById.set(doc.docId, doc);
  const topicById = new Map();
  for (const topic of snapshot.topics ?? []) topicById.set(topic.topicId, topic);
  const revisionByKey = new Map();
  for (const revision of snapshot.revisions ?? []) {
    revisionByKey.set(`${revision.docId}#${revision.revision}`, revision);
  }
  // Only retrieval-active items can ever be admitted; historical withdrawn
  // items and items whose parent document is not active are excluded from the
  // per-query scan. Tombstone changes are part of the generation key.
  const activeItems = [];
  const activeItemIds = new Set();
  for (const item of snapshot.items ?? []) {
    const doc = docById.get(item.docId);
    if (!doc || item.status !== 'active' || doc.status !== 'active') continue;
    if (isWithdrawn('item', item.itemId) || isWithdrawn('doc', doc.docId)) continue;
    activeItems.push(item);
    activeItemIds.add(item.itemId);
  }
  // Keep each chunk's original state.chunks index so candidate chunk rows can
  // be restored to the exact pre-optimization order (BM25 floating sums rely
  // on row order).
  const chunksByItemId = new Map();
  let order = 0;
  for (const chunk of snapshot.chunks ?? []) {
    const chunkOrder = order;
    order += 1;
    if (!activeItemIds.has(chunk.itemId)) continue;
    let list = chunksByItemId.get(chunk.itemId);
    if (!list) {
      list = [];
      chunksByItemId.set(chunk.itemId, list);
    }
    list.push({ chunk, order: chunkOrder });
  }
  return {
    key: key ?? `${contentGen}:${tombstoneSeq}`,
    contentGen,
    tombstoneSeq,
    snapshot,
    docById,
    topicById,
    revisionByKey,
    activeItems,
    chunksByItemId
  };
}

/**
 * Return the cached read model for a store, rebuilding only when
 * contentGen or tombstoneSeq changes. Uses store.readSnapshot() without a
 * deep clone.
 */
export function getReadModel(store) {
  if (!store || typeof store.readSnapshot !== 'function') {
    throw new Error('read model requires store.readSnapshot()');
  }
  const generation = typeof store.contentGeneration === 'function'
    ? store.contentGeneration()
    : {
      stateVersion: store.stateVersion,
      contentGen: store.contentGen,
      tombstoneSeq: store.tombstoneSeq
    };
  const key = readModelGenerationKey(generation);
  const cached = READ_MODEL_CACHE.get(store);
  if (cached && cached.key === key) return cached.model;
  if (cached?.model) TOKEN_STATS_CACHE.delete(cached.model);
  const snapshot = store.readSnapshot();
  const contentGen = Number.isInteger(generation.contentGen)
    ? generation.contentGen
    : (Number.isInteger(snapshot.contentGen) ? snapshot.contentGen : 0);
  const tombstoneSeq = Number.isInteger(generation.tombstoneSeq) ? generation.tombstoneSeq : 0;
  const model = buildReadModel(snapshot, {
    isWithdrawn: (kind, id) => typeof store.isWithdrawn === 'function' && store.isWithdrawn(kind, id) === true,
    key,
    contentGen,
    tombstoneSeq
  });
  READ_MODEL_CACHE.set(store, { key, model });
  return model;
}

/**
 * Build/cache lightweight status counts without deep-cloning state or scanning
 * historical bodies. Cached by stateVersion + contentGen + tombstoneSeq so
 * bookkeeping-only (content=false) commits, content commits and ledger changes
 * all invalidate it even though search's read model only keys on contentGen.
 *
 * The raw state counts include withdrawn objects (console audit views list
 * them); private-document visibility is applied when `ownerId` is supplied,
 * matching the console inspectable-document filter exactly.
 */
export function getStatusCounts(store, { ownerId = null } = {}) {
  if (!store || typeof store.readSnapshot !== 'function') {
    throw new Error('status counts require store.readSnapshot()');
  }
  const generation = typeof store.contentGeneration === 'function'
    ? store.contentGeneration()
    : {
      stateVersion: store.stateVersion,
      contentGen: store.contentGen,
      tombstoneSeq: store.tombstoneSeq
    };
  const stateVersion = Number.isInteger(generation.stateVersion)
    ? generation.stateVersion
    : (Number.isInteger(store.stateVersion) ? store.stateVersion : 0);
  const key = `${stateVersion}:${readModelGenerationKey(generation)}`;
  let cached = STATUS_COUNTS_CACHE.get(store);
  if (!cached || cached.key !== key) {
    const snapshot = store.readSnapshot();
    const docById = new Map();
    const privateOwners = new Map();
    let publicDocs = 0;
    for (const doc of snapshot.documents ?? []) {
      docById.set(doc.docId, doc);
      if ((doc.visibility ?? 'public') !== 'private') {
        publicDocs += 1;
        continue;
      }
      const owner = doc.ownerUserId ? String(doc.ownerUserId) : null;
      if (!owner) continue; // private without owner is never inspectable
      const entry = privateOwners.get(owner) ?? { docs: 0, items: 0 };
      entry.docs += 1;
      privateOwners.set(owner, entry);
    }
    let publicItems = 0;
    for (const item of snapshot.items ?? []) {
      const doc = docById.get(item.docId);
      if (!doc) continue;
      if ((doc.visibility ?? 'public') !== 'private') {
        publicItems += 1;
        continue;
      }
      const owner = doc.ownerUserId ? String(doc.ownerUserId) : null;
      if (!owner) continue;
      const entry = privateOwners.get(owner);
      if (entry) entry.items += 1;
    }
    cached = {
      key,
      projection: {
        topics: (snapshot.topics ?? []).length,
        subscriptions: (snapshot.subscriptions ?? []).length,
        records: (snapshot.records ?? []).length,
        gaps: (snapshot.gaps ?? []).length,
        publicDocs,
        publicItems,
        privateOwners
      }
    };
    STATUS_COUNTS_CACHE.set(store, cached);
  }
  const { projection } = cached;
  const ownerKey = String(ownerId ?? '');
  const own = ownerKey ? projection.privateOwners.get(ownerKey) : null;
  return {
    topics: projection.topics,
    documents: projection.publicDocs + (own?.docs ?? 0),
    items: projection.publicItems + (own?.items ?? 0),
    subscriptions: projection.subscriptions,
    records: projection.records,
    gaps: projection.gaps
  };
}

/**
 * Per-generation, bounded token statistics cache. The model object is replaced
 * whenever contentGen/tombstoneSeq changes, so a new model starts with an empty
 * cache; the old model's cache is dropped from the WeakMap as well.
 */
export function cachedChunkTokenStats(cache, chunk, tokenize) {
  const existing = cache.get(chunk.chunkId);
  if (existing && existing.text === chunk.text) return existing;
  const stats = tokenStats(chunk.text, tokenize(chunk.text));
  if (existing) {
    cache.delete(chunk.chunkId);
  } else if (cache.size >= MAX_CHUNK_TOKEN_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(chunk.chunkId, stats);
  return stats;
}

export function getChunkTokenStats(model, chunk, tokenize) {
  let cache = TOKEN_STATS_CACHE.get(model);
  if (!cache) {
    cache = new Map();
    TOKEN_STATS_CACHE.set(model, cache);
  }
  return cachedChunkTokenStats(cache, chunk, tokenize);
}
