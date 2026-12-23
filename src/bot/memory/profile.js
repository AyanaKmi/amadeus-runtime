// 印象 profile 的纯数据层：stable / recent / candidates 的归一化、派生与过期。
// 不访问 SQLite、不调用模型；prompt 和 updater 共用同一口径。
import { normalizeProvenance, provenanceFields, provenanceKey } from '../context-scope/core/provenance.js';

export const PROFILE_CONTENT_LIMIT = 120;
export const PROFILE_STABLE_LIMIT = 5;
export const PROFILE_RECENT_LIMIT = 3;
export const PROFILE_CANDIDATE_LIMIT = 5;
export const PROFILE_RECENT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const PROFILE_STABLE_REVIEW_MS = 90 * 24 * 60 * 60 * 1000;

const normKey = content => String(content ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** 条目级来源域字段：统一沿用 ContextScope 纯契约（异常历史数据保守标 cross）。 */
export function profileScopeFields(record) {
  return provenanceFields(record);
}

/** 来源分组键：同内容不同域的条目不能合并成一条。 */
export function profileScopeKey(record) {
  return provenanceKey(record);
}

/** 单域写通道的规范 lane 键；null/undefined 为 legacy，非法 scopeId 直接拒绝。 */
export function profileScopeLane(scopeId = null) {
  if (scopeId === null || scopeId === undefined) return 'legacy';
  return `scope:${normalizeProvenance({ scopeId }).scopeId}`;
}

/** 单域写通道条目的规范来源字段；null/undefined 为 legacy（不写标签）。 */
export function profileScopeLaneFields(scopeId = null) {
  if (scopeId === null || scopeId === undefined) return {};
  return provenanceFields(normalizeProvenance({ scopeId }));
}

/** 把条目强制归入指定单域 lane，剥离模型/历史遗留的不一致来源字段。 */
export function withProfileScopeLane(entry, scopeId = null) {
  const out = { ...(entry && typeof entry === 'object' ? entry : {}) };
  delete out.scopeId;
  delete out.scopeIds;
  delete out.crossScope;
  return { ...out, ...profileScopeLaneFields(scopeId) };
}

/**
 * 单条 entry 归一化。content 是唯一必填字段；其余字段只用于展示/审计。
 * @param {object|string} input
 * @param {{now?:number, kind?:'stable'|'recent'|'candidate', source?:string, pinned?:boolean}} [options]
 */
export function normalizeProfileEntry(input, { now = Date.now(), kind = 'stable', source = 'derived', pinned = false } = {}) {
  const raw = typeof input === 'string' ? { content: input } : (input ?? {});
  const content = String(raw.content ?? '').replace(/\s+/g, ' ').trim().slice(0, PROFILE_CONTENT_LIMIT);
  if (!content) return null;
  const evidence = (Array.isArray(raw.evidence) ? raw.evidence : [])
    .map(item => ({ mid: String(item?.mid ?? ''), at: Number(item?.at) || 0 }))
    .filter(item => item.mid)
    .slice(0, 3);
  return {
    content,
    kind,
    createdAt: Number(raw.createdAt) || now,
    lastConfirmedAt: Number(raw.lastConfirmedAt) || now,
    expiresAt: raw.expiresAt == null ? null : (Number(raw.expiresAt) || null),
    source: String(raw.source || source),
    evidence,
    confidence: Math.max(0, Math.min(1, Number(raw.confidence ?? 0.8))),
    pinned: Boolean(raw.pinned ?? pinned),
    needsReview: Boolean(raw.needsReview),
    ...profileScopeFields(raw),
  };
}

/** 归一化一组 entry：去重、截断、保持顺序。 */
export function normalizeProfileList(list, { now = Date.now(), kind = 'stable', source = 'derived', max = PROFILE_STABLE_LIMIT } = {}) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const entry = normalizeProfileEntry(item, { now, kind, source });
    if (!entry) continue;
    const key = `${normKey(entry.content)}\u0000${profileScopeKey(entry)}`;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= max) break;
  }
  return out;
}

/** 旧扁平印象 → 临时 profile（全部 stable，recent 空），不写库。 */
export function deriveProfileFromMember(member, { now = Date.now() } = {}) {
  const impressions = Array.isArray(member?.impressions) ? member.impressions : [];
  const stable = normalizeProfileList(
    impressions.map(item => ({ content: item?.content ?? item, createdAt: item?.createdAt, ...profileScopeFields(item) })),
    { now, kind: 'stable', source: 'derived', max: PROFILE_STABLE_LIMIT }
  );
  return { stable, recent: [], candidates: [] };
}

/** recent 过期：显式 expiresAt 优先，否则按 createdAt + ttl。 */
export function activeRecent(entries, { now = Date.now(), ttlMs = PROFILE_RECENT_TTL_MS } = {}) {
  return (Array.isArray(entries) ? entries : []).filter(entry => {
    if (entry?.expiresAt != null) return Number(entry.expiresAt) > now;
    return now - (Number(entry?.createdAt) || 0) <= ttlMs;
  });
}

/** stable 待复核：超过 90 天没有 lastConfirmedAt。 */
export function staleStable(entries, { now = Date.now(), reviewMs = PROFILE_STABLE_REVIEW_MS } = {}) {
  return (Array.isArray(entries) ? entries : []).filter(entry => {
    if (entry?.pinned) return false;
    return now - (Number(entry?.lastConfirmedAt || entry?.createdAt) || 0) > reviewMs;
  });
}

export function ageLabel(entry, now = Date.now()) {
  const at = Number(entry?.createdAt) || 0;
  const delta = Math.max(0, now - at);
  const minutes = Math.floor(delta / 60000);
  if (minutes < 60) return minutes <= 1 ? '刚刚' : `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

/** 只用于 prompt 的文本行；正文不在这里改写。 */
export function profileLines(entries, { now = Date.now(), withAge = false } = {}) {
  return (Array.isArray(entries) ? entries : [])
    .map(entry => `- ${entry.content}${withAge ? `（${ageLabel(entry, now)}）` : ''}`);
}

/** 从模型输出里取 JSON；容忍 ```json 包裹和前后解释。 */
export function parseProfileJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const body = fenced ? fenced[1].trim() : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(body.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 校验 recent 更新的模型输出：只接受窗口内有证据的条目。
 * @returns {{recent: object[], candidates: object[]}}
 */
export function validateRecentOutput(parsed, { now = Date.now(), evidenceMids = new Set(), maxRecent = PROFILE_RECENT_LIMIT, maxCandidates = PROFILE_CANDIDATE_LIMIT } = {}) {
  const pick = (list, kind, max) => normalizeProfileList(
    (Array.isArray(list) ? list : [])
      .filter(item => {
        const mid = String(item?.evidenceMid ?? item?.evidence?.mid ?? '').replace(/^#/, '').trim();
        return mid && evidenceMids.has(mid);
      })
      .map(item => {
        const mid = String(item.evidenceMid ?? item.evidence?.mid ?? '').replace(/^#/, '').trim();
        return {
          content: item?.content,
          createdAt: now,
          lastConfirmedAt: now,
          evidence: [{ mid, at: now }],
          confidence: item?.confidence,
        };
      }),
    { now, kind, source: 'refresh', max }
  );
  return {
    recent: pick(parsed?.recent, 'recent', maxRecent),
    candidates: pick(parsed?.stableCandidates, 'candidate', maxCandidates),
  };
}

/**
 * 校验 stable 整理的模型输出：只能来自现有 stable/candidates，不能新增。
 * @returns {object[]|null}
 */
export function validateStableOutput(parsed, { now = Date.now(), known = new Set(), max = PROFILE_STABLE_LIMIT } = {}) {
  const rows = Array.isArray(parsed?.stable) ? parsed.stable : null;
  if (!rows) return null;
  const filtered = rows
    .filter(item => known.has(normKey(typeof item === 'string' ? item : item?.content)))
    // 模型输出只提供正文，不能夹带 scopeId/scopeIds/crossScope 等权威来源字段。
    .map(item => ({ content: typeof item === 'string' ? item : item?.content }));
  return normalizeProfileList(filtered, { now, kind: 'stable', source: 'consolidate', max });
}

export { normKey };
