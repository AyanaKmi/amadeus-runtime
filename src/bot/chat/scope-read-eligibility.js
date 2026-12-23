// 把生效域读取集合编译成与 `/不看` 相同的读取资格接口。
//
// 只依赖 core 的可见性代数；不读 ChatStore、配置或时钟。
// 非 all 域对转发内容一律按「无法证明来源」处理，避免跨域泄漏。

import { readSetAllows } from '../context-scope/core/policy.js';
import { normalizeProvenance, provenanceFields } from '../context-scope/core/provenance.js';

/**
 * 本轮派生记录的来源域：读取集合就是本轮可见材料。all 无法证明单一来源，
 * 记为 crossScope（仅 all 可见）；无绑定/群聊/失败关闭不写标签，按 legacy 处理。
 * @returns {{scopeId:string}|{scopeIds:string[]}|{crossScope:true}|null}
 */
export function derivedProvenanceOf(readSet) {
  if (!readSet || readSet.reason !== 'OK' || readSet.failedClosed === true) return null;
  if (readSet.mode === 'all') return Object.freeze(provenanceFields(normalizeProvenance({ crossScope: true })));
  if (readSet.mode !== 'set') return null;
  const rawIds = Array.isArray(readSet.ids) ? Array.from(readSet.ids) : [];
  const ids = [...new Set(rawIds.map(String))].sort();
  if (!ids.length) return Object.freeze(provenanceFields(normalizeProvenance({ crossScope: true })));
  const normalized = ids.length === 1
    ? normalizeProvenance({ scopeId: ids[0] })
    : normalizeProvenance({ scopeIds: ids });
  return Object.freeze(provenanceFields(normalized));
}

/** 每轮 Run 的域审计信封；无绑定的 all 私聊不写，避免空噪声。 */
export function scopeAuditOf(scopeRead, writeScopeId = null) {
  if (!scopeRead) return null;
  if (!writeScopeId && scopeRead.mode === 'all' && !scopeRead.failedClosed) return null;
  return Object.freeze({
    scopeId: writeScopeId ?? null,
    readMode: scopeRead.mode,
    readScopeIds: Object.freeze([...(scopeRead.ids ?? [])]),
    reason: scopeRead.reason ?? null,
    failedClosed: scopeRead.failedClosed === true,
    scopeHiddenCount: null,
    scopeVisibleCount: null,
    derivedHiddenCount: null,
    derivedHiddenSources: Object.freeze([]),
  });
}

export function applyScopeAuditCounts(audit, { scopeHiddenCount = 0, scopeVisibleCount = 0, derivedHiddenSources = [] } = {}) {
  if (!audit) return null;
  const sources = Object.freeze([...derivedHiddenSources]);
  return Object.freeze({
    ...audit,
    scopeHiddenCount,
    scopeVisibleCount,
    derivedHiddenCount: sources.length,
    derivedHiddenSources: sources,
  });
}

function belongs(chatKey, scopeChatKey) {
  return chatKey == null || String(chatKey) === String(scopeChatKey);
}

/**
 * @param {{mode:'all'|'set'|'none', ids?: string[]}|null} readSet
 * @param {string} chatKey
 * @returns {object|null} null = 不过滤（all）
 */
export function compileScopeReadEligibility(readSet, chatKey, { overrides = null } = {}) {
  if (!readSet) return null;
  const overrideMap = new Map();
  if (Array.isArray(overrides)) {
    for (const row of overrides) {
      const localId = Number(row?.localId);
      if (Number.isSafeInteger(localId) && localId > 0) overrideMap.set(localId, row.visible === true);
    }
  } else if (overrides instanceof Map) {
    for (const [localId, visible] of overrides) overrideMap.set(Number(localId), visible === true);
  }
  const mode = readSet.mode;
  if (mode === 'all' && overrideMap.size === 0) return null;
  const ids = Object.freeze([...(readSet.ids ?? [])]);
  const key = String(chatKey);

  function hiddenReason(candidateKey, row) {
    if (!belongs(candidateKey, key)) return null;
    if (mode === 'none') return 'scope';
    if (row?.id != null && overrideMap.has(Number(row.id))) {
      return overrideMap.get(Number(row.id)) ? null : 'message';
    }
    if (mode === 'all') return null;
    if (!readSetAllows(readSet, row?.scopeId ?? null)) return 'scope';
    return null;
  }

  return Object.freeze({
    chatKey: key,
    revision: 1,
    isEmpty: false,
    hasIds: false,
    hasRanges: false,
    hasFloor: false,
    scopeLocked: true,
    readMode: mode,
    scopeIds: ids,
    overrides: overrideMap.size,
    hiddenReason,
    visible: (candidateKey, row) => hiddenReason(candidateKey, row) == null,
    excludesId: () => false,
    excludesMid: () => false,
    excludesTs: () => false,
    filter(candidateKey, rows) {
      if (!belongs(candidateKey, key)) return Array.isArray(rows) ? rows.slice() : [];
      return (Array.isArray(rows) ? rows : []).filter(row => hiddenReason(candidateKey, row) == null);
    },
    // 非 all 域无法逐节点证明来源：整条转发按不可验证处理。
    forwardNodeStatus(candidateKey) {
      return belongs(candidateKey, key)
        ? { status: 'unknown', reason: 'scope-unverifiable' }
        : { status: 'visible', reason: null };
    },
    describe() {
      return { version: 1, source: 'scope', chatKey: key, mode, scopeIds: ids, revision: 1, overrides: overrideMap.size };
    },
  });
}

/** 合并 `/不看` 与生效域：任一不允许即隐藏。 */
export function combineReadEligibilities(left, right) {
  if (!left) return right ?? null;
  if (!right) return left;
  const chatKey = left.chatKey ?? right.chatKey ?? null;
  const forwardStatus = (candidateKey, node) => {
    const a = left.forwardNodeStatus?.(candidateKey, node) ?? { status: 'visible', reason: null };
    const b = right.forwardNodeStatus?.(candidateKey, node) ?? { status: 'visible', reason: null };
    if (a.status === 'hidden' || b.status === 'hidden') {
      return { status: 'hidden', reason: a.status === 'hidden' ? a.reason : b.reason };
    }
    if (a.status === 'unknown' || b.status === 'unknown') {
      return { status: 'unknown', reason: a.status === 'unknown' ? a.reason : b.reason };
    }
    return { status: 'visible', reason: null };
  };
  return Object.freeze({
    chatKey,
    revision: Math.max(Number(left.revision) || 0, Number(right.revision) || 0),
    isEmpty: false,
    hasIds: Boolean(left.hasIds || right.hasIds),
    hasRanges: Boolean(left.hasRanges || right.hasRanges),
    hasFloor: Boolean(left.hasFloor || right.hasFloor),
    scopeLocked: Boolean(left.scopeLocked || right.scopeLocked),
    hiddenReason(candidateKey, row) {
      return left.hiddenReason?.(candidateKey, row) ?? right.hiddenReason?.(candidateKey, row) ?? null;
    },
    visible(candidateKey, row) {
      return this.hiddenReason(candidateKey, row) == null;
    },
    excludesId(candidateKey, id) {
      return Boolean(left.excludesId?.(candidateKey, id) || right.excludesId?.(candidateKey, id));
    },
    excludesMid(candidateKey, mid) {
      return Boolean(left.excludesMid?.(candidateKey, mid) || right.excludesMid?.(candidateKey, mid));
    },
    excludesTs(candidateKey, ts) {
      return Boolean(left.excludesTs?.(candidateKey, ts) || right.excludesTs?.(candidateKey, ts));
    },
    filter(candidateKey, rows) {
      const list = Array.isArray(rows) ? rows : [];
      return list.filter(row => this.visible(candidateKey, row));
    },
    forwardNodeStatus: forwardStatus,
    describe() {
      return {
        version: 1,
        source: 'combined',
        chatKey,
        parts: [left.describe?.() ?? null, right.describe?.() ?? null],
      };
    },
  });
}
