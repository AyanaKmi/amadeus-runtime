// Shared admission boundary for search, read and corroboration.
import { resolveValidity } from './schema.js';
import { computeScopeMatch } from './metrics.js';
import { derivedVisible } from '../context-scope/application/derived.js';
import { parseChatKey } from '../../../shared/identity-lexical.js';

export function documentVisibleTo(doc, chatKey) {
  const visibility = doc?.visibility ?? 'public';
  if (visibility === 'public') return true;
  if (visibility !== 'private' && visibility !== 'group') return false;
  const parsed = parseChatKey(chatKey);
  if (!parsed.ok || parsed.shape !== 'qq' || parsed.kind !== visibility) return false;
  if (visibility === 'private') return Boolean(doc.ownerUserId) && parsed.externalId === String(doc.ownerUserId);
  return Boolean(doc.sharedGroupId) && parsed.externalId === String(doc.sharedGroupId);
}

/** 聊天派生语料：旧文档按 org 识别，新文档写 chatDerived。 */
export function isChatDerivedDocument(doc) {
  return doc?.chatDerived === true || /聊天存档|聊天摘要|日摘要/u.test(String(doc?.org ?? ''));
}

/** 聊天派生文档的生效域可见性；外部文档不受影响。 */
export function documentContextVisible(doc, { readSet = null, chatDerivedPaused = false } = {}) {
  if (!isChatDerivedDocument(doc)) return true;
  if (chatDerivedPaused) return false;
  if (!readSet) return true;
  return derivedVisible(doc, readSet);
}

export function evidenceContext(state, { chatKey, topicIds, filters = {}, now, isWithdrawn = () => false, isDocumentAllowed = () => true, readSet = null, chatDerivedPaused = false, diagnostics, readModel = null } = {}) {
  const exclude = (reason, item, expose = false) => {
    if (diagnostics) {
      diagnostics.counts[reason] = (diagnostics.counts[reason] ?? 0) + 1;
      if (expose) diagnostics.items.push({ itemId: item.itemId, title: item.title, revision: item.revision, reason });
    }
    return false;
  };
  const subscribed = new Set(state.subscriptions.filter((s) => s.chatKey === chatKey && s.status === 'active').map((s) => s.topicId));
  const topics = new Set(state.topics.filter((t) => t.status === 'active'
    && subscribed.has(t.topicId) && (!topicIds || topicIds.includes(t.topicId))
    && !isWithdrawn('topic', t.topicId)).map((t) => t.topicId));
  // Diagnostics require exact counts over every state item (including historical
  // withdrawn rows). Normal queries only scan the generation's active projection.
  const useProjection = !diagnostics && readModel && readModel.snapshot === state
    && Array.isArray(readModel.activeItems) && readModel.docById && readModel.revisionByKey;
  const docById = useProjection ? readModel.docById : new Map(state.documents.map((d) => [d.docId, d]));
  const revisionByKey = useProjection ? readModel.revisionByKey : new Map(state.revisions.map((r) => [`${r.docId}#${r.revision}`, r]));
  const sourceItems = useProjection ? readModel.activeItems : state.items;
  const admitted = sourceItems.filter((item) => {
    const doc = docById.get(item.docId);
    const revision = revisionByKey.get(`${item.docId}#${item.revision}`);
    // Keep every dynamic admission check per query even when the item came
    // from the active projection (permissions/time/filter/floor are never cached).
    if (!doc || !topics.has(doc.topicId)) return exclude('outside_subscription', item);
    if (!documentVisibleTo(doc, chatKey) || !isDocumentAllowed(doc, chatKey)
      || !documentContextVisible(doc, { readSet, chatDerivedPaused })) return exclude('not_visible', item);
    if (item.status !== 'active' || doc.status !== 'active' || isWithdrawn('item', item.itemId) || isWithdrawn('doc', doc.docId)) return exclude('withdrawn', item);
    if (!revision || revision.extraction === 'failed') return exclude('extraction_failed', item, true);
    return true;
  });
  const candidates = admitted.flatMap((item) => {
    if (filters.identity && item.identity !== filters.identity) { exclude('identity_mismatch', item, true); return []; }
    const validity = resolveValidity(item, { now });
    if (filters.freshness ? validity.freshness !== filters.freshness : validity.notYetEffective) { exclude('freshness_filtered', item, true); return []; }
    const scope = computeScopeMatch(item.scope, filters);
    if (scope.match === 'mismatch') { exclude('scope_mismatch', item, true); return []; }
    return [{ item, doc: docById.get(item.docId), revision: revisionByKey.get(`${item.docId}#${item.revision}`), validity, scope }];
  });
  const claimItems = new Map();
  for (const { item } of candidates) {
    if (!item.claimKey) continue;
    if (!claimItems.has(item.claimKey)) claimItems.set(item.claimKey, []);
    claimItems.get(item.claimKey).push(item);
  }
  return { admitted, candidates, claimItems, docById, revisionByKey };
}
