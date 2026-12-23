// 统一数据身份（S6-B / B1）。
//
// 目标：不修改任何业务主键，为每个可追溯对象给出稳定、可解析、可比较的 UID：
//
//   <domain>:<objectType>:<objectId>[#<revision>]
//
// 规则：
// - domain 与 objectType 只允许小写字母、数字、`_`、`-`（避免解析歧义）；
// - objectId 保留业务原值（群聊键、消息 local id、任务 id 都直接复用），
//   因此可以含 `:`、`/`、`@` 等字符；解析时只从左边切两刀；
// - revision 可选，用 `#` 分隔；业务没有 revision 时不写空后缀；
// - 无法给出稳定业务 id 的历史数据用**内容指纹**身份（kind=fingerprint），
//   并显式标注识别精度，而不是伪造一个业务 id。
//
// UID 不是数据库主键：对象表另有 (domain, object_type, object_id, revision) 唯一约束，
// UID 只是跨领域查询与边连接的稳定表达。

import { createHash } from 'node:crypto';
import { canonicalJson } from '../../kernel/canonical-json.js';

export const IDENTITY_KIND = Object.freeze({
  NATIVE: 'native',           // 业务主键稳定（session_id / task_id / chatKey#localId）
  COMPOSITE: 'composite',     // 由多个业务键组合（chatKey + localId）
  FINGERPRINT: 'fingerprint', // 没有稳定 id：内容指纹，精度受内容规范化影响
  LEGACY: 'legacy',           // 旧格式导入行，保留来源路径/文件指纹
  UNRESOLVED: 'unresolved',   // 解析失败：明确标记，不猜测（B4 Derived Evidence）
});

export const OBJECT_STATE = Object.freeze({
  ACTIVE: 'active',
  ARCHIVED: 'archived',
  DELETED: 'deleted',
  MISSING: 'missing',
  UNRESOLVED: 'unresolved',
});

const SEGMENT = /^[a-z0-9][a-z0-9_-]*$/;
const UID_PREFIX = /^([a-z0-9][a-z0-9_-]*):([a-z0-9][a-z0-9_-]*):(.+)$/;
const MAX_ID = 1024;

function text(value, field) {
  if (value === null || value === undefined) return '';
  const out = String(value);
  if (out.length > MAX_ID) {
    throw Object.assign(new Error(`identity field too long: ${field}`), { code: 'LINEAGE_IDENTITY_INVALID', field });
  }
  return out;
}

function segment(value, field) {
  const out = text(value, field);
  if (!SEGMENT.test(out)) {
    throw Object.assign(new Error(`identity segment invalid: ${field}=${out}`), { code: 'LINEAGE_IDENTITY_INVALID', field });
  }
  return out;
}

/** 规范化 revision：空值统一为空串（对象唯一约束需要 not null）。 */
export function normalizeRevision(revision) {
  if (revision === null || revision === undefined || revision === '') return '';
  return text(revision, 'revision');
}

/**
 * 构造 UID。
 * @param {{domain:string, objectType:string, objectId:string|number, revision?:string|number|null}} input
 */
export function objectUid({ domain, objectType, objectId, revision = null } = {}) {
  const d = segment(domain, 'domain');
  const t = segment(objectType, 'objectType');
  const id = text(objectId, 'objectId');
  if (!id) throw Object.assign(new Error('identity objectId required'), { code: 'LINEAGE_IDENTITY_INVALID', field: 'objectId' });
  const rev = normalizeRevision(revision);
  return `${d}:${t}:${id}${rev ? `#${rev}` : ''}`;
}

/** 解析 UID；非法输入返回 null（调用方必须显式处理，不能当作“找不到”）。 */
export function parseUid(uid) {
  const textUid = text(uid, 'uid');
  const match = UID_PREFIX.exec(textUid);
  if (!match) return null;
  const rest = match[3];
  const hash = rest.lastIndexOf('#');
  const objectId = hash > 0 ? rest.slice(0, hash) : rest;
  const revision = hash > 0 ? rest.slice(hash + 1) : '';
  if (!objectId) return null;
  return {
    uid: textUid,
    domain: match[1],
    objectType: match[2],
    objectId,
    revision,
    base: `${match[1]}:${match[2]}:${objectId}`,
  };
}

/** 去掉 revision 的基身份（用于“所有版本”查询）。 */
export function baseUid(uid) {
  const parsed = typeof uid === 'string' ? parseUid(uid) : uid;
  return parsed?.base ?? null;
}

/** 显式校验：合法返回解析结果，非法返回 null（调用方必须处理，不能当“无记录”）。 */
export function validateUid(uid) {
  return parseUid(uid);
}

/** 稳定内容指纹：string seed 保持 raw UTF-8；对象 seed 规范化为严格 JSON 后跨进程一致。 */
export function contentFingerprint(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex');
}

/**
 * 指纹身份：用于没有稳定业务 id 的旧数据。
 * @param {{domain:string, objectType:string, seed:unknown, kind?:string}} input
 */
export function fingerprintUid({ domain, objectType, seed, kind = IDENTITY_KIND.FINGERPRINT } = {}) {
  const d = segment(domain, 'domain');
  const t = segment(objectType, 'objectType');
  const hash = contentFingerprint(seed);
  return { uid: `${d}:${t}:sha256:${hash}`, contentHash: hash, identityKind: kind };
}

/** 显式不可解析身份：保留原始定位串，状态 unresolved，绝不连到正常对象。 */
export function unresolvedUid({ domain = 'evidence', objectType = 'reference', locator } = {}) {
  const safe = text(locator ?? 'unknown', 'locator').slice(0, 512);
  const hash = contentFingerprint(safe).slice(0, 24);
  return { uid: `evidence:reference:unresolved:${hash}`, identityKind: IDENTITY_KIND.UNRESOLVED, locator: safe };
}

/**
 * 业务便利构造：会话消息、会话、任务、提醒等常用身份。
 * 这里只给稳定组合，不做任何业务推断。
 */
export const identity = Object.freeze({
  session: sessionId => objectUid({ domain: 'session', objectType: 'session', objectId: sessionId }),
  run: (sessionId, runId) => objectUid({ domain: 'session', objectType: 'run', objectId: `${sessionId}:${runId || ''}` }),
  chat: chatKey => objectUid({ domain: 'chat', objectType: 'chat', objectId: chatKey }),
  message: (chatKey, localId) => objectUid({ domain: 'chat', objectType: 'message', objectId: `${chatKey}#${localId}` }),
  promptSnapshot: (snapshotId, revision = null) => objectUid({ domain: 'prompt', objectType: 'snapshot', objectId: snapshotId, revision }),
  configRevision: revision => objectUid({ domain: 'config', objectType: 'revision', objectId: revision }),
  task: taskId => objectUid({ domain: 'tasks', objectType: 'task', objectId: taskId }),
  reminder: reminderId => objectUid({ domain: 'reminder', objectType: 'reminder', objectId: reminderId }),
  deliveryAttempt: attemptId => objectUid({ domain: 'reminder', objectType: 'delivery_attempt', objectId: attemptId }),
  member: (chatKey, memberKey) => objectUid({ domain: 'memory', objectType: 'member', objectId: `${chatKey}:${memberKey}` }),
  impression: (chatKey, memberKey, digest, seq = null) => objectUid({
    domain: 'memory', objectType: 'impression', objectId: `${chatKey}:${memberKey}:${digest}`, revision: seq,
  }),
  cognitionDocument: (domain, itemId) => objectUid({ domain: 'cognition', objectType: 'document', objectId: `${domain}:${itemId}` }),
  artifact: artifactId => objectUid({ domain: 'artifact', objectType: 'artifact', objectId: artifactId }),
  trace: traceId => objectUid({ domain: 'observability', objectType: 'trace', objectId: traceId }),
  usage: usageId => objectUid({ domain: 'observability', objectType: 'usage', objectId: usageId }),
  modelRequest: requestId => objectUid({ domain: 'observability', objectType: 'model_request', objectId: requestId }),
  toolCall: callId => objectUid({ domain: 'observability', objectType: 'tool_call', objectId: callId }),
});

/**
 * 从 UID 拆出对象表需要的列；非法 UID 返回 null。
 * 注意：object_uid 与 base 分离，revision 进单独列。
 */
export function uidColumns(uid) {
  const parsed = parseUid(uid);
  if (!parsed) return null;
  return {
    objectUid: parsed.uid,
    baseUid: parsed.base,
    domain: parsed.domain,
    objectType: parsed.objectType,
    objectId: parsed.objectId,
    revision: parsed.revision,
  };
}
