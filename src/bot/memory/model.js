// 用户印象记忆的纯数据映射：摘要、成员号校验、仓储归一化与来源域编解码。
// 纯模块：只依赖 node:crypto 与 ContextScope 纯契约，不访问存储/运行时/身份服务。

import { createHash } from 'node:crypto';
import {
  normalizeProvenance,
  parseStoredProvenance,
  provenanceFields,
  PROVENANCE_STATUS,
} from '../context-scope/core/provenance.js';

export const MEMORY_IMPRESSION_LIMIT = 20;
export const MEMORY_CONTENT_LIMIT = 300;

/** 内容摘要：与 memory_impressions.digest 同口径（sha256 utf8 hex）。 */
export function contentDigest(content) {
  return createHash('sha256').update(String(content), 'utf8').digest('hex');
}

const MEMBER_KEY_MAX_LENGTH = 200;
const MEMBER_KEY_BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function encodeMemberKeyBase32(text) {
  const buffer = Buffer.from(String(text), 'utf8');
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += MEMBER_KEY_BASE32_ALPHABET[(value >>> bits) & 31];
    }
    value &= bits > 0 ? (1 << bits) - 1 : 0;
  }
  if (bits > 0) out += MEMBER_KEY_BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function boundedMemberKey(prefix, hashedPrefix, payload, domain) {
  const encoded = `${prefix}${encodeMemberKeyBase32(payload)}`;
  if (encoded.length <= MEMBER_KEY_MAX_LENGTH) return encoded;
  return `${hashedPrefix}${createHash('sha256').update(`${domain}:${payload}`, 'utf8').digest('hex')}`;
}

/**
 * Stable logical member key shared by JSON and SQLite memory backends.
 *
 * Identity equivalence is still `String(value).trim()` only: no case folding,
 * Unicode normalization or whitespace collapsing. Numeric ids keep their
 * historical bare-digit keys. Non-numeric ids use an injective UTF-8 base32
 * namespace (`u2_...`) with a domain-separated hash fallback for long values;
 * name-only keys use `_n2_...`. These namespaces are disjoint from all legacy
 * generated keys (`u_...`, `_n_...`) and from bare numeric keys, so new writes
 * can never collide with old sanitized keys or with each other.
 */
export function memberKeyFor(userId, name = '') {
  const id = String(userId ?? '').trim();
  if (id) {
    if (/^\d+$/.test(id) && id.length <= MEMBER_KEY_MAX_LENGTH) return id;
    return boundedMemberKey('u2_', 'u2h_', id, 'uid');
  }
  const nm = String(name ?? '').trim() || 'unknown';
  return boundedMemberKey('_n2_', '_n2h_', nm, 'name');
}

/** Historical generated member key, kept only for read/upgrade compatibility. */
export function legacyMemberKeyFor(userId, name = '') {
  const id = String(userId ?? '').trim();
  if (id) return /^\d+$/.test(id) ? id : `u_${id.replace(/[^a-z0-9_]/gi, '_')}`;
  const safe = String(name || 'unknown').trim().replace(/[^a-z0-9_\u4e00-\u9fa5]/gi, '_').slice(0, 40);
  return `_n_${safe || 'unknown'}`;
}

/** QQ 数字成员号（去首尾空白后严格匹配 1–15 位数字）。 */
export function isQqMemberId(userId) {
  return /^\d{1,15}$/.test(String(userId ?? '').trim());
}

/**
 * 条目级来源域（P4.5）：严格沿用 ContextScope 纯契约。
 * 新写入非法/冲突直接拒绝；null/undefined 表示 legacy（无来源标签）。
 */
export function normalizeEntryProvenance(entry) {
  return normalizeProvenance(entry);
}

/**
 * 仓储写入前的印象归一化（与 SQLite 投影口径完全一致）：
 * trim + 截断 300 字、丢弃空内容、按 digest 去重、最多 20 条，
 * createdAt 取 Number(...) || 0，来源域严格归一化（非法直接抛错）。
 */
export function normalizeImpressions(list) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    const content = String(entry?.content ?? '').trim().slice(0, MEMORY_CONTENT_LIMIT);
    if (!content) continue;
    const digest = contentDigest(content);
    if (seen.has(digest)) continue;
    seen.add(digest);
    const provenance = normalizeEntryProvenance(entry);
    out.push({ content, createdAt: Number(entry?.createdAt) || 0, ...provenance });
  }
  return out.slice(0, MEMORY_IMPRESSION_LIMIT);
}

/** 归一化来源域 → memory_impressions 投影列（scopeIds 以 JSON 数组存储）。 */
export function encodeProvenance(record) {
  const provenance = normalizeProvenance(record);
  return {
    scopeId: provenance.scopeId,
    scopeIdsJson: provenance.scopeIds ? JSON.stringify(provenance.scopeIds) : null,
    crossScope: provenance.crossScope ? 1 : 0,
  };
}

/** 行 → 条目级来源域；坏 JSON/冲突/空数组等历史异常行保守按 cross 返回。 */
export function decodeProvenance(row) {
  let scopeIds = null;
  if (row?.scope_ids_json !== null && row?.scope_ids_json !== undefined) {
    try {
      const parsed = JSON.parse(row.scope_ids_json);
      // 非 NULL 列解析成 JSON null 属于历史异常，不能当作“列不存在”的单域。
      if (parsed === null) return { scopeId: null, scopeIds: null, crossScope: true };
      scopeIds = parsed;
    } catch { return { scopeId: null, scopeIds: null, crossScope: true }; }
  }
  const crossRaw = row?.cross_scope;
  const crossScope = crossRaw === 1 || crossRaw === true
    ? true
    : (crossRaw === 0 || crossRaw === false || crossRaw === null || crossRaw === undefined ? false : 'invalid');
  const parsed = parseStoredProvenance({
    scopeId: row?.scope_id ?? null,
    scopeIds,
    crossScope,
  });
  if (parsed.status === PROVENANCE_STATUS.SINGLE) {
    return { scopeId: parsed.scopeId, scopeIds: null, crossScope: false };
  }
  if (parsed.status === PROVENANCE_STATUS.MULTI) {
    return { scopeId: null, scopeIds: [...parsed.scopeIds], crossScope: false };
  }
  if (parsed.status === PROVENANCE_STATUS.CROSS || parsed.status === PROVENANCE_STATUS.INVALID) {
    return { scopeId: null, scopeIds: null, crossScope: true };
  }
  return { scopeId: null, scopeIds: null, crossScope: false };
}

/** 按内容继承旧条目的来源域：只有原文完全相同才沿用，不猜测改写后的归属。 */
export function provenanceByContent(impressions) {
  const map = new Map();
  for (const entry of Array.isArray(impressions) ? impressions : []) {
    const content = String(entry?.content ?? '').trim();
    if (content) map.set(content, provenanceFields(entry));
  }
  return map;
}

/** 从 provenanceByContent 结果取同内容条目的来源域字段；无匹配返回空对象。 */
export function carryProvenance(priorByContent, content) {
  return priorByContent?.get?.(content) ?? {};
}
