// 指标聚合：范围匹配、印证、地板与证据卡字段。纯函数，不读写存储。
//
// 与规格 r2.1 §4、§5、§6.3 对应；检索层负责调用顺序（admission → scope → score → floor）。

import { SCOPE_DIMENSIONS, resolveValidity } from './schema.js';

export const AUTHORITY_SCORE = Object.freeze({
  official: 1.0, first_party: 0.8, media: 0.5, community: 0.3, unknown: 0.1
});
export const FRESHNESS_SCORE = Object.freeze({
  fresh: 1.0, aging: 0.5, stale: 0.1, unknown: 0.2, not_yet_effective: 0.3
});
export const SCOPE_SCORE = Object.freeze({ exact: 1.0, partial: 0.5, unknown: 0.3 });
export const DEFAULT_WEIGHTS = Object.freeze({ w1: 0.6, w2: 0.2, w3: 0.15, w4: 0.05 });

export function authorityScore(authority) {
  return AUTHORITY_SCORE[authority] ?? AUTHORITY_SCORE.unknown;
}

export function freshnessScore(freshness) {
  return FRESHNESS_SCORE[freshness] ?? FRESHNESS_SCORE.unknown;
}

export function scopeScore(scopeMatch) {
  return SCOPE_SCORE[scopeMatch] ?? SCOPE_SCORE.unknown;
}

/** 权重必须都在 [0,1] 且和为 1（浮点容差 1e-6）。 */
export function validateWeights(weights = DEFAULT_WEIGHTS) {
  const keys = ['w1', 'w2', 'w3', 'w4'];
  const sum = keys.reduce((acc, key) => acc + Number(weights[key] ?? 0), 0);
  const ok = keys.every((key) => {
    const v = Number(weights[key]);
    return Number.isFinite(v) && v >= 0 && v <= 1;
  }) && Math.abs(sum - 1) <= 1e-6;
  return { ok, sum, errors: ok ? [] : ['weights must be within [0,1] and sum to 1'] };
}

/**
 * 只比较适用范围维度（version/platform/region/year/batch）。
 * identity/freshness 是条目属性过滤，由调用方单独处理。
 */
export function computeScopeMatch(scope = {}, filters = {}) {
  const dims = Object.keys(filters ?? {}).filter((key) => SCOPE_DIMENSIONS.includes(key));
  let evaluated = 0;
  let missing = 0;
  for (const dim of dims) {
    const queryValue = filters[dim];
    if (queryValue === undefined || queryValue === null || queryValue === '') continue;
    evaluated += 1;
    const itemValue = scope?.[dim];
    if (itemValue === undefined || itemValue === null || itemValue === '') {
      missing += 1;
      continue;
    }
    if (String(itemValue) !== String(queryValue)) {
      return { match: 'mismatch', mismatch: [dim], evaluated };
    }
  }
  if (!evaluated) return { match: 'unknown', mismatch: [], evaluated: 0 };
  return { match: missing ? 'partial' : 'exact', mismatch: [], evaluated, missing };
}

/**
 * 印证与冲突。独立性：org 不同、docId 不同、且双方都不是转载（repostOf）。
 * 冲突只来自人工 contradicts 互链（第一批不做语义判定）。
 */
export function computeCorroboration(item, { items = [], docById = new Map(), isWithdrawn = () => false } = {}) {
  const ownDoc = docById.get(item.docId);
  const topicId = ownDoc?.topicId;
  const related = item.claimKey
    ? items.filter((other) => other.itemId !== item.itemId
      && other.status === 'active'
      && other.claimKey === item.claimKey
      && computeScopeMatch(other.scope, item.scope).match !== 'mismatch'
      && docById.get(other.docId)?.status === 'active'
      && docById.get(other.docId)?.topicId === topicId
      && !isWithdrawn('item', other.itemId)
      && !isWithdrawn('doc', other.docId))
    : [];
  const relatedIds = new Set(related.map((other) => other.itemId));
  const conflictIds = (item.contradicts ?? []).filter((id) => relatedIds.has(id));
  // 只有非社区、非未知、非转载的来源才算“独立来源”。
  const eligible = (docId) => {
    const doc = docById.get(docId);
    return Boolean(doc) && !doc.repostOf && doc.authority !== 'community' && doc.authority !== 'unknown';
  };
  const orgs = new Map(); // org -> Set(docId)
  const addDoc = (docId) => {
    if (!eligible(docId)) return;
    const doc = docById.get(docId);
    if (!orgs.has(doc.org)) orgs.set(doc.org, new Set());
    orgs.get(doc.org).add(docId);
  };
  addDoc(item.docId);
  for (const other of related) addDoc(other.docId);
  const independent = orgs.size;
  const value = conflictIds.length ? 'conflict' : independent >= 2 ? 'multi' : 'single';
  return { value, conflicts: conflictIds, independent, conflict: conflictIds.length > 0 };
}

/**
 * 地板：official/first_party、管理员整理，或“至少两个独立来源”（冲突对同样要求双方独立）。
 */
export function passesFloor({ authority, corroboration, independent = 0, identity }) {
  if (identity === 'administered') return true;
  if (authority === 'official' || authority === 'first_party') return true;
  if (corroboration === 'multi') return true;
  if (corroboration === 'conflict' && independent >= 2) return true;
  return false;
}

export function floorReasons({ authority, corroboration, independent = 0, identity }) {
  const reasons = [];
  if (identity !== 'administered') reasons.push('identity_not_administered');
  if (authority !== 'official' && authority !== 'first_party') reasons.push('authority_below_floor');
  if (corroboration !== 'multi' && !(corroboration === 'conflict' && independent >= 2)) {
    reasons.push('corroboration_single');
  }
  return reasons;
}

export function validityOf(item, now) {
  return resolveValidity(item, { now });
}

/** 组合分：四项分量 + 权重；保留 4 位小数。 */
export function compositeScore({ relevance, authority, freshness, scope }, weights = DEFAULT_WEIGHTS) {
  const v = Number(relevance) * weights.w1
    + authorityScore(authority) * weights.w2
    + freshnessScore(freshness) * weights.w3
    + scopeScore(scope) * weights.w4;
  return Math.round(v * 10000) / 10000;
}
