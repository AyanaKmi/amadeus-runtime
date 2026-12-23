// 语料库领域 schema：枚举、ID 格式、字段校验与“有效性”纯函数。
//
// 边界：
//   - 本文件不读配置、不写磁盘、不碰网络；
//   - 所有时间判断都接收 now 参数，便于测试固定时钟；
//   - 有效性判定（not_yet_effective / expired / fresh|aging|stale）在 A 增量落地，
//     检索侧如何使用它由 B 增量决定。

import { validateProposal, MAX_PROPOSALS } from './proposal-schema.js';
import { randomBytes } from 'node:crypto';
import { ALL_SCOPE_DIMENSIONS, DOMAIN_KEYS } from './domain.js';
import { isQqIdString, parseChatKey } from '../../../shared/identity-lexical.js';

export const SCHEMA_VERSION = 1;
export const METRICS_VERSION = 1;

export const TOPIC_STATUS = Object.freeze(['active', 'paused', 'archived']);
export const DOCUMENT_STATUS = Object.freeze(['active', 'withdrawn', 'quarantined']);
export const ITEM_STATUS = Object.freeze(['active', 'withdrawn']);
export const SUBSCRIPTION_STATUS = Object.freeze(['active', 'paused']);
export const TOPIC_CATEGORY = DOMAIN_KEYS;
export const AUTHORITY = Object.freeze(['official', 'first_party', 'media', 'community', 'unknown']);
export const IDENTITY = Object.freeze(['primary', 'ai_summary', 'opinion', 'administered']);
export const ITEM_TYPE = Object.freeze(['concept', 'versioned', 'news', 'policy']);
export const EXTRACTION = Object.freeze(['high', 'low', 'failed']);
export const FRESHNESS = Object.freeze(['fresh', 'aging', 'stale', 'unknown', 'not_yet_effective']);
export const SCOPE_DIMENSIONS = ALL_SCOPE_DIMENSIONS;
export const SOURCE_TYPES = Object.freeze(['official_notice', 'doc', 'faq', 'article', 'note', 'other']);
export const SOURCE_VISIBILITY = Object.freeze(['public', 'group', 'private']);

// itemType → 默认复核周期（小时）。见规格 §4.4。
export const DEFAULT_STALE_AFTER_HOURS = Object.freeze({
  concept: 4320,
  versioned: 2160,
  news: 336,
  policy: 720
});

// 合法状态转移。空数组 = 终态，不可再转出。
export const TRANSITIONS = Object.freeze({
  topic: { active: ['paused', 'archived'], paused: ['active', 'archived'], archived: [] },
  document: { active: ['withdrawn', 'quarantined'], withdrawn: [], quarantined: [] },
  item: { active: ['withdrawn'], withdrawn: [] },
  subscription: { active: ['paused'], paused: ['active'] }
});

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const ID_PATTERN = /^(tp|sub|doc|ki|ck)_[a-z2-7]{10}$/;
const PREFIXES = Object.freeze({
  topic: 'tp',
  subscription: 'sub',
  document: 'doc',
  item: 'ki',
  chunk: 'ck'
});
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

export class CorpusError extends Error {
  constructor(code, message = '', status = 400, detail = null) {
    super(message || code);
    this.name = 'CorpusError';
    this.code = code;
    this.status = status;
    if (detail) this.detail = detail;
  }
}

/** 50 bit 随机主体：10 个 base32 字符。测试可注入固定工厂。 */
export function randomIdBody() {
  const bytes = randomBytes(7);
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  bits = bits.slice(0, 50);
  let out = '';
  for (let i = 0; i < 50; i += 5) out += ID_ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}

export function makeId(kind, idFactory = randomIdBody) {
  const prefix = PREFIXES[kind];
  if (!prefix) throw new CorpusError('INVALID_ID_KIND', `unknown id kind: ${kind}`, 500);
  const body = String(idFactory());
  if (!/^[a-z2-7]{10}$/.test(body)) throw new CorpusError('INVALID_ID_FACTORY', 'id body must be 10 base32 chars', 500);
  return `${prefix}_${body}`;
}

export function isCorpusId(value, kind = null) {
  const s = String(value ?? '');
  if (!ID_PATTERN.test(s)) return false;
  return kind ? s.startsWith(`${PREFIXES[kind]}_`) : true;
}

export function isChatKey(value) {
  const parsed = parseChatKey(value);
  return parsed.ok && parsed.shape === 'qq';
}

// ── 基础判断 ──────────────────────────────────────────────────────────────

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v, max = Infinity) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max;
}

function isOptionalString(v, max = Infinity) {
  return v === undefined || v === null || (typeof v === 'string' && v.length <= max);
}

function isEnum(v, list) {
  return list.includes(v);
}

/** ISO 时间或 null；接受 YYYY-MM-DD 与带时区的完整写法。 */
export function toMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !ISO_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function isIsoTime(value) {
  return value === undefined || value === null || toMs(value) !== null;
}

function pushIf(errors, condition, field, code) {
  if (condition) errors.push({ field, code });
}

function checkEnum(errors, value, field, list, { optional = false } = {}) {
  if (optional && (value === undefined || value === null)) return;
  pushIf(errors, !isEnum(value, list), field, 'INVALID_ENUM');
}

/** 校验结果统一形状。 */
export function result(errors) {
  return { ok: errors.length === 0, errors };
}

export function assertValid(validation) {
  if (validation.ok) return validation;
  throw new CorpusError('INVALID_INPUT', 'corpus input failed validation', 400, validation.errors);
}

// ── 对象校验 ──────────────────────────────────────────────────────────────

export function validateTopic(input) {
  const errors = [];
  const t = isPlainObject(input) ? input : {};
  pushIf(errors, !isCorpusId(t.topicId, 'topic'), 'topicId', 'INVALID_ID');
  pushIf(errors, !isNonEmptyString(t.canonicalName, 100), 'canonicalName', 'REQUIRED');
  const aliases = t.aliases ?? [];
  pushIf(errors, !Array.isArray(aliases) || aliases.length > 20, 'aliases', 'INVALID_ARRAY');
  if (Array.isArray(aliases)) {
    const seen = new Set();
    for (const a of aliases) {
      if (!isNonEmptyString(a, 50)) { pushIf(errors, true, 'aliases', 'INVALID_ALIAS'); break; }
      if (seen.has(a)) { pushIf(errors, true, 'aliases', 'DUPLICATE_ALIAS'); break; }
      seen.add(a);
    }
  }
  checkEnum(errors, t.category, 'category', TOPIC_CATEGORY);
  if (t.dimensions !== undefined) {
    pushIf(errors, !isPlainObject(t.dimensions), 'dimensions', 'INVALID_OBJECT');
    if (isPlainObject(t.dimensions)) {
      for (const [k, v] of Object.entries(t.dimensions)) {
        if (!SCOPE_DIMENSIONS.includes(k)) pushIf(errors, true, `dimensions.${k}`, 'UNKNOWN_DIMENSION');
        else pushIf(errors, !isNonEmptyString(v, 64), `dimensions.${k}`, 'INVALID_VALUE');
      }
    }
  }
  checkEnum(errors, t.status, 'status', TOPIC_STATUS);
  pushIf(errors, typeof t.synthetic !== 'boolean', 'synthetic', 'INVALID_BOOLEAN');
  pushIf(errors, !isIsoTime(t.createdAt), 'createdAt', 'INVALID_TIME');
  return result(errors);
}

export function validateSubscription(input) {
  const errors = [];
  const s = isPlainObject(input) ? input : {};
  pushIf(errors, !isCorpusId(s.subId, 'subscription'), 'subId', 'INVALID_ID');
  pushIf(errors, !isChatKey(s.chatKey), 'chatKey', 'INVALID_CHAT');
  pushIf(errors, !isCorpusId(s.topicId, 'topic'), 'topicId', 'INVALID_ID');
  checkEnum(errors, s.status, 'status', SUBSCRIPTION_STATUS);
  pushIf(errors, s.createdBy !== 'console', 'createdBy', 'INVALID_ACTOR');
  pushIf(errors, !isIsoTime(s.createdAt), 'createdAt', 'INVALID_TIME');
  return result(errors);
}

export function validateDocument(input) {
  const errors = [];
  const d = isPlainObject(input) ? input : {};
  pushIf(errors, !isCorpusId(d.docId, 'document'), 'docId', 'INVALID_ID');
  pushIf(errors, !isCorpusId(d.topicId, 'topic'), 'topicId', 'INVALID_ID');
  pushIf(errors, d.docKey !== undefined && (!isNonEmptyString(d.docKey, 80) || !/^[A-Za-z0-9._-]+$/.test(d.docKey)),
    'docKey', 'INVALID_DOC_KEY');
  pushIf(errors, !isNonEmptyString(d.title, 200), 'title', 'REQUIRED');
  pushIf(errors, !isNonEmptyString(d.org, 200), 'org', 'REQUIRED');
  checkEnum(errors, d.sourceType, 'sourceType', SOURCE_TYPES);
  pushIf(errors, d.url !== undefined && d.url !== null && !isNonEmptyString(d.url, 2048), 'url', 'INVALID_URL');
  checkEnum(errors, d.authority, 'authority', AUTHORITY);
  pushIf(errors, d.adminApproved !== true, 'adminApproved', 'MUST_BE_SERVER_APPROVED');
  pushIf(errors, d.visibility !== undefined && !isEnum(d.visibility, SOURCE_VISIBILITY), 'visibility', 'INVALID_VISIBILITY');
  pushIf(errors, d.ownerUserId !== undefined && !isQqIdString(d.ownerUserId), 'ownerUserId', 'INVALID_OWNER');
  pushIf(errors, d.sharedGroupId !== undefined && !isQqIdString(d.sharedGroupId), 'sharedGroupId', 'INVALID_GROUP');
  if (d.visibility === 'private' || d.visibility === 'group') {
    pushIf(errors, !isQqIdString(d.ownerUserId), 'ownerUserId', 'OWNER_REQUIRED');
  }
  if (d.visibility === 'group') {
    pushIf(errors, !isQqIdString(d.sharedGroupId), 'sharedGroupId', 'GROUP_REQUIRED');
  }
  pushIf(errors, !isIsoTime(d.consentAt), 'consentAt', 'INVALID_TIME');
  checkEnum(errors, d.status, 'status', DOCUMENT_STATUS);
  pushIf(errors, !isIsoTime(d.createdAt), 'createdAt', 'INVALID_TIME');
  return result(errors);
}

export function validateRevision(input) {
  const errors = [];
  const r = isPlainObject(input) ? input : {};
  pushIf(errors, !isCorpusId(r.docId, 'document'), 'docId', 'INVALID_ID');
  pushIf(errors, !Number.isInteger(r.revision) || r.revision < 1 || r.revision > 9999, 'revision', 'INVALID_REVISION');
  pushIf(errors, !/^[a-f0-9]{64}$/.test(String(r.contentHash ?? '')), 'contentHash', 'INVALID_HASH');
  pushIf(errors, !/^[a-f0-9]{64}$/.test(String(r.normalizedHash ?? '')), 'normalizedHash', 'INVALID_HASH');
  pushIf(errors, !Number.isInteger(r.charCount) || r.charCount < 0, 'charCount', 'INVALID_NUMBER');
  pushIf(errors, !isIsoTime(r.importedAt), 'importedAt', 'INVALID_TIME');
  checkEnum(errors, r.extraction, 'extraction', EXTRACTION);
  pushIf(errors, !isOptionalString(r.extractionReason, 120), 'extractionReason', 'INVALID_STRING');
  return result(errors);
}

export function validateItem(input) {
  const errors = [];
  const i = isPlainObject(input) ? input : {};
  pushIf(errors, !isCorpusId(i.itemId, 'item'), 'itemId', 'INVALID_ID');
  pushIf(errors, !isCorpusId(i.docId, 'document'), 'docId', 'INVALID_ID');
  pushIf(errors, !Number.isInteger(i.revision) || i.revision < 1, 'revision', 'INVALID_REVISION');
  checkEnum(errors, i.identity, 'identity', IDENTITY);
  checkEnum(errors, i.itemType, 'itemType', ITEM_TYPE);
  pushIf(errors, !isNonEmptyString(i.title, 200), 'title', 'REQUIRED');
  const purged = i.status === 'withdrawn' && Boolean(i.purgedAt) && isIsoTime(i.purgedAt);
  pushIf(errors, typeof i.body !== 'string' || (!i.body.length && !purged), 'body', 'REQUIRED');
  pushIf(errors, !isIsoTime(i.purgedAt), 'purgedAt', 'INVALID_TIME');
  pushIf(errors, i.itemOrder !== undefined && (!Number.isInteger(i.itemOrder) || i.itemOrder < 0), 'itemOrder', 'INVALID_NUMBER');
  for (const f of ['publishedAt', 'effectiveFrom', 'effectiveUntil', 'lastCheckedAt']) {
    pushIf(errors, !isIsoTime(i[f]), f, 'INVALID_TIME');
  }
  pushIf(errors, !Number.isInteger(i.staleAfterHours) || i.staleAfterHours < 1 || i.staleAfterHours > 8760,
    'staleAfterHours', 'INVALID_RANGE');
  if (i.scope !== undefined) {
    pushIf(errors, !isPlainObject(i.scope), 'scope', 'INVALID_OBJECT');
    if (isPlainObject(i.scope)) {
      for (const [k, v] of Object.entries(i.scope)) {
        if (!SCOPE_DIMENSIONS.includes(k)) pushIf(errors, true, `scope.${k}`, 'UNKNOWN_DIMENSION');
        else pushIf(errors, !isNonEmptyString(v, 64), `scope.${k}`, 'INVALID_VALUE');
      }
    }
  }
  pushIf(errors, !isOptionalString(i.claimKey, 80), 'claimKey', 'INVALID_STRING');
  if (i.contradicts !== undefined) {
    pushIf(errors, !Array.isArray(i.contradicts) || i.contradicts.length > 10, 'contradicts', 'INVALID_ARRAY');
    if (Array.isArray(i.contradicts)) {
      for (const id of i.contradicts) if (!isCorpusId(id, 'item')) { pushIf(errors, true, 'contradicts', 'INVALID_ID'); break; }
    }
  }
  checkEnum(errors, i.status, 'status', ITEM_STATUS);
  pushIf(errors, i.supersededBy !== undefined && i.supersededBy !== null && !isCorpusId(i.supersededBy, 'item'),
    'supersededBy', 'INVALID_ID');
  pushIf(errors, !isIsoTime(i.createdAt), 'createdAt', 'INVALID_TIME');
  return result(errors);
}

export function validateChunk(input) {
  const errors = [];
  const c = isPlainObject(input) ? input : {};
  pushIf(errors, !isCorpusId(c.chunkId, 'chunk'), 'chunkId', 'INVALID_ID');
  pushIf(errors, !isCorpusId(c.itemId, 'item'), 'itemId', 'INVALID_ID');
  pushIf(errors, !Number.isInteger(c.ordinal) || c.ordinal < 0, 'ordinal', 'INVALID_NUMBER');
  pushIf(errors, !Number.isInteger(c.charStart) || c.charStart < 0, 'charStart', 'INVALID_NUMBER');
  pushIf(errors, !Number.isInteger(c.charEnd) || c.charEnd <= c.charStart, 'charEnd', 'INVALID_RANGE');
  pushIf(errors, !isNonEmptyString(c.text, 2000), 'text', 'REQUIRED');
  pushIf(errors, !isOptionalString(c.headingPath, 300), 'headingPath', 'INVALID_STRING');
  return result(errors);
}

export function validateState(state) {
  const errors = [];
  const s = isPlainObject(state) ? state : {};
  pushIf(errors, s.schemaVersion !== SCHEMA_VERSION, 'schemaVersion', 'UNSUPPORTED_SCHEMA');
  pushIf(errors, !Number.isInteger(s.stateVersion) || s.stateVersion < 0, 'stateVersion', 'INVALID_NUMBER');
  if (s.contentGen !== undefined) {
    pushIf(errors, !Number.isInteger(s.contentGen) || s.contentGen < 0, 'contentGen', 'INVALID_NUMBER');
  }
  for (const key of ['topics', 'subscriptions', 'documents', 'revisions', 'items', 'chunks', 'records', 'gaps']) {
    pushIf(errors, !Array.isArray(s[key]), key, 'INVALID_ARRAY');
  }
  if (s.proposals !== undefined) {
    pushIf(errors, !Array.isArray(s.proposals) || s.proposals.length > MAX_PROPOSALS, 'proposals', 'INVALID_ARRAY');
    if (Array.isArray(s.proposals)) for (const proposal of s.proposals) errors.push(...validateProposal(proposal).errors);
  }
  if (s.ownerActions !== undefined) {
    pushIf(errors, !Array.isArray(s.ownerActions) || s.ownerActions.length > 500, 'ownerActions', 'INVALID_ARRAY');
    if (Array.isArray(s.ownerActions)) for (const action of s.ownerActions) {
      pushIf(errors, !isPlainObject(action) || !isIsoTime(action.at) || typeof action.owner !== 'string'
        || !['delete'].includes(action.action) || !['topic', 'document'].includes(action.kind)
        || typeof action.id !== 'string' || typeof action.name !== 'string', 'ownerActions', 'INVALID_ENTRY');
    }
  }
  if (!errors.length) {
    // 逐对象校验：state 落盘前必须整体合法，避免半成品或手改文件混入。
    for (const t of s.topics) errors.push(...validateTopic(t).errors);
    for (const sub of s.subscriptions) errors.push(...validateSubscription(sub).errors);
    for (const d of s.documents) errors.push(...validateDocument(d).errors);
    for (const r of s.revisions) errors.push(...validateRevision(r).errors);
    for (const i of s.items) errors.push(...validateItem(i).errors);
    for (const c of s.chunks) errors.push(...validateChunk(c).errors);
  }
  if (!errors.length) {
    const checkUnique = (list, field, code) => {
      const seen = new Set();
      for (const entry of list) {
        const id = entry?.[field];
        if (seen.has(id)) { errors.push({ field, code: code || 'DUPLICATE_ID' }); return; }
        seen.add(id);
      }
    };
    if (s.proposals) checkUnique(s.proposals, 'proposalId');
    checkUnique(s.topics, 'topicId');
    checkUnique(s.subscriptions, 'subId');
    checkUnique(s.documents, 'docId');
    checkUnique(s.items, 'itemId');
    checkUnique(s.chunks, 'chunkId');
    const topicIds = new Set(s.topics.map((t) => t.topicId));
    const docById = new Map(s.documents.map((d) => [d.docId, d]));
    const revisionKeys = new Set(s.revisions.map((r) => `${r.docId}#${r.revision}`));
    if (revisionKeys.size !== s.revisions.length) errors.push({ field: 'revisions', code: 'DUPLICATE_REVISION' });
    for (const sub of s.subscriptions) if (!topicIds.has(sub.topicId)) errors.push({ field: 'subscriptions.topicId', code: 'UNKNOWN_TOPIC' });
    for (const doc of s.documents) if (!topicIds.has(doc.topicId)) errors.push({ field: 'documents.topicId', code: 'UNKNOWN_TOPIC' });
    for (const rev of s.revisions) if (!docById.has(rev.docId)) errors.push({ field: 'revisions.docId', code: 'UNKNOWN_DOCUMENT' });
    for (const item of s.items) {
      if (!docById.has(item.docId)) errors.push({ field: 'items.docId', code: 'UNKNOWN_DOCUMENT' });
      if (!revisionKeys.has(`${item.docId}#${item.revision}`)) errors.push({ field: 'items.revision', code: 'UNKNOWN_REVISION' });
    }
    const itemById = new Map(s.items.map((i) => [i.itemId, i]));
    for (const chunk of s.chunks) {
      const item = itemById.get(chunk.itemId);
      if (!item) errors.push({ field: 'chunks.itemId', code: 'UNKNOWN_ITEM' });
      else if (item.itemOrder !== undefined && item.body.slice(chunk.charStart, chunk.charEnd) !== chunk.text) {
        errors.push({ field: 'chunks', code: 'CHUNK_BODY_MISMATCH' });
      }
    }
  }
  return result(errors);
}

// ── 有效性纯函数（A 增量） ────────────────────────────────────────────────

/** itemType → 默认 staleAfterHours；未知类型回落 720（policy）。 */
export function defaultStaleAfterHours(itemType) {
  return DEFAULT_STALE_AFTER_HOURS[itemType] ?? DEFAULT_STALE_AFTER_HOURS.policy;
}

function maxDefined(list) {
  let out = null;
  for (const v of list) if (v !== null && v !== undefined && Number.isFinite(v) && (out === null || v > out)) out = v;
  return out;
}

const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

/**
 * 判定一条资料的“生效/时效”状态。纯函数：不读配置、不取系统时间。
 *
 * 顺序严格按规格 §4.4：
 *   1) now < effectiveFrom        → not_yet_effective
 *   2) now > effectiveUntil       → stale + expired
 *   3) 无可用基准时间              → unknown
 *   4) 按 staleAfterHours 分三档   → fresh / aging / stale
 *
 * @returns {{freshness:string, expired:boolean, notYetEffective:boolean, asOf:string|null}}
 */
export function resolveValidity(item, { now } = {}) {
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const effectiveFrom = toMs(item?.effectiveFrom);
  const effectiveUntil = toMs(item?.effectiveUntil);
  const publishedAt = toMs(item?.publishedAt);
  const lastCheckedAt = toMs(item?.lastCheckedAt);

  if (effectiveFrom !== null && nowMs < effectiveFrom) {
    return { freshness: 'not_yet_effective', expired: false, notYetEffective: true, asOf: iso(effectiveFrom) };
  }
  const baseTime = maxDefined([
    publishedAt,
    lastCheckedAt,
    effectiveFrom !== null && effectiveFrom <= nowMs ? effectiveFrom : null
  ]);
  if (effectiveUntil !== null && nowMs > effectiveUntil) {
    return { freshness: 'stale', expired: true, notYetEffective: false, asOf: iso(baseTime) ?? item?.importedAt ?? null };
  }
  if (baseTime === null) {
    return { freshness: 'unknown', expired: false, notYetEffective: false, asOf: item?.importedAt ?? null };
  }
  const staleHours = Number(item?.staleAfterHours);
  if (!Number.isFinite(staleHours) || staleHours <= 0) {
    return { freshness: 'unknown', expired: false, notYetEffective: false, asOf: iso(baseTime) };
  }
  const ageHours = (nowMs - baseTime) / 3_600_000;
  let freshness = 'stale';
  if (ageHours <= 0.5 * staleHours) freshness = 'fresh';
  else if (ageHours <= staleHours) freshness = 'aging';
  return { freshness, expired: false, notYetEffective: false, asOf: iso(baseTime) };
}

/** 状态转移判定；未知状态或非法转移返回 false。 */
export function canTransition(kind, from, to) {
  const table = TRANSITIONS[kind];
  if (!table) return false;
  return (table[from] ?? []).includes(to);
}

export function assertTransition(kind, from, to) {
  if (!canTransition(kind, from, to)) {
    throw new CorpusError('INVALID_TRANSITION', `${kind}: ${from} -> ${to}`, 409);
  }
}
