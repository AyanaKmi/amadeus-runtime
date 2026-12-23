// 数据操作审计（S6-B / B2）。
//
// 设计要点：
// - **事件是事实，不是日志文案**：每行有 operation/phase/result、对象身份、执行上下文
//   （session/task/run/request/trace/batch）、业务目的、目标存储与证据位置；
// - **事务一致性**：`recordEvent(db, ...)` 可在外层事务内调用（自动降级为 SAVEPOINT），
//   仓储层用 `recordEventInTx` 在同一事务里写业务行 + 审计行；
// - **幂等**：`dedupeKey` 唯一，重复上报（重启补写、批量重放）不会膨胀；
// - **故障不静默**：写失败计数并落 `storage_events`，`health()` 暴露 degraded；
//   关键操作可传 `strict: true` 让失败直接抛给调用方；
// - **安全**：detail 只保留身份/引用/摘要/状态，键名命中敏感词直接丢弃，
//   长字符串截断；正文仍通过既有受控读取入口获取。

import { createHash, randomUUID } from 'node:crypto';
import {
  IDENTITY_KIND, OBJECT_STATE, objectUid, parseUid, uidColumns, normalizeRevision,
} from './identity.js';
import {
  LINEAGE_AUDIT_SECRET_KEY_SOURCE, LINEAGE_AUDIT_SECRET_KEY_FLAGS, LINEAGE_AUDIT_REDACTED_VALUE,
} from '../../../shared/redaction.js';

export const OPERATIONS = Object.freeze([
  'INGEST', 'STORE', 'READ', 'USE', 'UPDATE', 'DERIVE', 'LINK', 'UNLINK',
  'OUTPUT', 'ARCHIVE', 'RESTORE', 'MIGRATE', 'DELETE', 'REJECT', 'FAIL',
  'SCAN', 'SCHEDULE', 'CONFIRM', 'RECONCILE', 'ALERT', 'CONTROL',
]);
export const PHASES = Object.freeze(['intent', 'attempt', 'commit', 'confirm', 'fail', 'unknown', 'reconciled']);
export const RESULTS = Object.freeze(['ok', 'failed', 'rejected', 'unknown', 'partial']);

const OPERATION_SET = new Set(OPERATIONS);
const PHASE_SET = new Set(PHASES);
const RESULT_SET = new Set(RESULTS);
const ROLE_SET = new Set(['source', 'target', 'context']);
const SECRET_KEY = new RegExp(LINEAGE_AUDIT_SECRET_KEY_SOURCE, LINEAGE_AUDIT_SECRET_KEY_FLAGS);
const MAX_DETAIL_BYTES = 8192;

const failureState = { count: 0, lastAt: 0, lastCode: null, lastMessage: null };

function fail(detail, code = 'LINEAGE_INVALID_EVENT') {
  return Object.assign(new Error(`${code}: ${JSON.stringify(detail)}`), { code, detail });
}

function textOrNull(value, max = 1024) {
  if (value === null || value === undefined) return null;
  const out = String(value);
  return out.length > max ? out.slice(0, max) : out;
}

/** 事件详情脱敏：丢弃敏感键、截断字符串、限制深度。 */
export function sanitizeDetail(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (depth > 4) return '[depth-limit]';
  if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map(item => sanitizeDetail(item, depth + 1));
  if (typeof value !== 'object') return textOrNull(value, 200);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) { out[key] = LINEAGE_AUDIT_REDACTED_VALUE; continue; }
    out[key] = sanitizeDetail(item, depth + 1);
  }
  return out;
}

function detailJson(detail) {
  if (detail === null || detail === undefined) return null;
  const json = JSON.stringify(sanitizeDetail(detail));
  if (json.length <= MAX_DETAIL_BYTES) return json;
  return JSON.stringify({ truncated: true, hint: 'detail exceeded audit size limit; use controlled evidence reader', bytes: json.length });
}

/** 事件 ID：时间有序 + 随机后缀，跨进程不冲突。 */
export function makeEventId(now = Date.now()) {
  return `ae_${now.toString(36)}_${randomUUID().slice(0, 12)}`;
}

function normalizeObjects(objects, primary) {
  const list = [];
  const seen = new Set();
  const push = (uid, role, extra = {}) => {
    const columns = uidColumns(uid);
    if (!columns) throw fail({ uid, reason: 'unparseable-uid' });
    if (!ROLE_SET.has(role)) throw fail({ role });
    const key = `${role}|${uid}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ ...columns, role, state: extra.state ?? null, identityKind: extra.identityKind ?? null, metadata: extra.metadata ?? null });
  };
  for (const item of Array.isArray(objects) ? objects : []) {
    if (!item) continue;
    if (typeof item === 'string') { push(item, 'context'); continue; }
    push(item.uid ?? item.objectUid, item.role ?? 'context', item);
  }
  if (primary && !list.some(item => item.objectUid === primary.uid)) {
    push(primary.uid, 'target', primary);
  }
  return list;
}

/**
 * 规范化事件输入。返回可直接写入的行集合。
 * 必填：operation + 一个主对象（objectUid 或 domain/objectType/objectId）。
 */
export function normalizeEvent(input = {}, { now = Date.now() } = {}) {
  const operation = String(input.operation ?? '').toUpperCase();
  if (!OPERATION_SET.has(operation)) throw fail({ field: 'operation', value: input.operation });
  const phase = String(input.phase ?? 'commit').toLowerCase();
  if (!PHASE_SET.has(phase)) throw fail({ field: 'phase', value: input.phase });
  const result = String(input.result ?? (phase === 'fail' ? 'failed' : 'ok')).toLowerCase();
  if (!RESULT_SET.has(result)) throw fail({ field: 'result', value: input.result });

  let primaryUid = input.objectUid ?? input.uid ?? null;
  if (!primaryUid) {
    if (!input.domain || !input.objectType || input.objectId === undefined || input.objectId === null || input.objectId === '') {
      throw fail({ field: 'object', reason: 'objectUid or domain/objectType/objectId required' });
    }
    primaryUid = objectUid({
      domain: input.domain,
      objectType: input.objectType,
      objectId: input.objectId,
      revision: input.revision ?? input.objectRevision ?? null,
    });
  }
  const primary = uidColumns(primaryUid);
  if (!primary) throw fail({ field: 'objectUid', value: primaryUid });
  primary.uid = primary.objectUid;

  const stateForOperation = operation === 'DELETE' ? OBJECT_STATE.DELETED
    : operation === 'ARCHIVE' ? OBJECT_STATE.ARCHIVED
      : operation === 'RESTORE' ? OBJECT_STATE.ACTIVE
        : operation === 'FAIL' || operation === 'REJECT' ? null
          : OBJECT_STATE.ACTIVE;
  const objects = normalizeObjects(input.objects, {
    uid: primary.uid,
    state: stateForOperation,
    identityKind: input.identityKind,
    metadata: input.metadata,
  });
  // 主对象必须是 target：没有对象清单时它已经是 target；显式清单里缺失时补上。
  if (!objects.some(item => item.objectUid === primary.uid)) {
    objects.push({ ...primary, role: 'target', state: stateForOperation, identityKind: input.identityKind ?? null, metadata: input.metadata ?? null });
  }

  const at = Number(input.at ?? now);
  const eventId = input.eventId ? String(input.eventId) : makeEventId(at);
  return {
    eventId,
    at,
    createdAt: Number(input.createdAt ?? now),
    operation,
    phase,
    primary,
    objects,
    actor: textOrNull(input.actor, 120),
    sessionId: textOrNull(input.sessionId ?? input.session_id, 200),
    taskId: textOrNull(input.taskId ?? input.task_id, 200),
    runId: textOrNull(input.runId ?? input.run_id, 200),
    requestId: textOrNull(input.requestId ?? input.request_id, 200),
    traceId: textOrNull(input.traceId ?? input.trace_id, 200),
    batchId: textOrNull(input.batchId ?? input.batch_id, 200),
    purpose: textOrNull(input.purpose, 300),
    target: textOrNull(input.target, 300),
    result,
    errorCode: textOrNull(input.errorCode ?? input.error_code, 120),
    contentHash: textOrNull(input.contentHash ?? input.content_hash, 128),
    bytesDelta: Number.isFinite(Number(input.bytesDelta)) ? Number(input.bytesDelta) : null,
    evidence: textOrNull(input.evidence, 300),
    detailJson: detailJson(input.detail),
    dedupeKey: textOrNull(input.dedupeKey ?? input.dedupe_key, 400),
    forceState: input.forceState === true,
  };
}

function eventIdForDedupe(db, dedupeKey) {
  if (!dedupeKey) return null;
  const row = db.prepare('select event_id from audit_events where dedupe_key = ?').get(dedupeKey);
  return row ? row.event_id : null;
}

/**
 * 写对象登记（在事件事务内调用）。
 *
 * `confirm=false` 表示“只是被引用，尚未由业务写入确认”：对象不存在时登记为
 * unresolved，已存在时保持原状态。这样悬空引用不会被观测层洗成 active。
 */
export function upsertObject(db, {
  uid, identityKind = null, contentHash = null, state = OBJECT_STATE.ACTIVE,
  metadata = null, at = Date.now(), forceState = false, confirm = true,
} = {}) {
  const columns = uidColumns(uid);
  if (!columns) throw fail({ field: 'uid', value: uid });
  const existing = db.prepare('select state, identity_kind from lineage_objects where object_uid = ?').get(columns.objectUid);
  let nextState;
  let kind;
  if (!existing) {
    nextState = confirm ? state : OBJECT_STATE.UNRESOLVED;
    kind = identityKind ?? (confirm ? IDENTITY_KIND.NATIVE : IDENTITY_KIND.UNRESOLVED);
  } else if (forceState) {
    nextState = state;
    kind = identityKind ?? existing.identity_kind;
  } else if (!confirm) {
    nextState = existing.state;
    kind = existing.identity_kind;
  } else {
    nextState = ['deleted', 'archived'].includes(existing.state) && state === 'active' ? existing.state : state;
    // 显式给出 native/composite/fingerprint 时可以升级 unresolved 引用；
    // 未显式给出时，被主对象事件确认即视为业务身份（native）。
    kind = identityKind
      ?? (existing.identity_kind === IDENTITY_KIND.UNRESOLVED ? IDENTITY_KIND.NATIVE : existing.identity_kind);
  }
  db.prepare(`
    insert into lineage_objects(object_uid, domain, object_type, object_id, revision, identity_kind,
      content_hash, first_seen_at, last_seen_at, state, metadata_json)
    values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(object_uid) do update set
      last_seen_at = excluded.last_seen_at,
      content_hash = coalesce(excluded.content_hash, lineage_objects.content_hash),
      identity_kind = excluded.identity_kind,
      state = excluded.state,
      metadata_json = coalesce(excluded.metadata_json, lineage_objects.metadata_json)
  `).run(
    columns.objectUid, columns.domain, columns.objectType, columns.objectId, columns.revision,
    kind, contentHash, at, at, nextState, metadata ? JSON.stringify(sanitizeDetail(metadata)) : null,
  );
  return { uid: columns.objectUid, state: nextState };
}

function edgeId(sourceUid, targetUid, operation, eventId) {
  return `le_${createHash('sha256').update(`${sourceUid}|${targetUid}|${operation}|${eventId}`).digest('hex').slice(0, 32)}`;
}

/**
 * 事务内插入（调用方保证同一事务）。返回 {eventId, inserted, deduped, edges}。
 * 不抛业务异常以外的东西：约束冲突按 dedupe 处理。
 */
export function insertEvent(db, event) {
  const insert = db.prepare(`
    insert into audit_events(event_id, at, created_at, operation, phase, domain, object_type, object_id,
      object_revision, object_uid, actor, session_id, task_id, run_id, request_id, trace_id, batch_id,
      purpose, target, result, error_code, content_hash, bytes_delta, evidence, detail_json, dedupe_key)
    values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const existingId = eventIdForDedupe(db, event.dedupeKey);
  if (existingId) return { eventId: existingId, inserted: false, deduped: true, edges: 0 };

  try {
    insert.run(
      event.eventId, event.at, event.createdAt, event.operation, event.phase,
      event.primary.domain, event.primary.objectType, event.primary.objectId, event.primary.revision,
      event.primary.uid, event.actor, event.sessionId, event.taskId, event.runId, event.requestId,
      event.traceId, event.batchId, event.purpose, event.target, event.result, event.errorCode,
      event.contentHash, event.bytesDelta, event.evidence, event.detailJson, event.dedupeKey,
    );
  } catch (error) {
    if (event.dedupeKey && /unique/i.test(String(error?.message ?? ''))) {
      const raced = eventIdForDedupe(db, event.dedupeKey);
      if (raced) return { eventId: raced, inserted: false, deduped: true, edges: 0 };
    }
    throw error;
  }

  const objStmt = db.prepare('insert or ignore into audit_event_objects(event_id, role, object_uid) values(?, ?, ?)');
  let edges = 0;
  const sources = [];
  const targets = [];
  for (const object of event.objects) {
    objStmt.run(event.eventId, object.role, object.objectUid);
    const state = object.state
      ?? (event.operation === 'DELETE' ? OBJECT_STATE.DELETED
        : event.operation === 'ARCHIVE' ? OBJECT_STATE.ARCHIVED
          : event.operation === 'RESTORE' ? OBJECT_STATE.ACTIVE
            : OBJECT_STATE.ACTIVE);
    upsertObject(db, {
      uid: object.objectUid,
      identityKind: object.identityKind,
      contentHash: object.objectUid === event.primary.uid ? event.contentHash : null,
      state,
      metadata: object.metadata,
      at: event.at,
      forceState: event.forceState || event.operation === 'RESTORE',
      confirm: object.objectUid === event.primary.uid,
    });
    if (object.role === 'source') sources.push(object.objectUid);
    if (object.role === 'target') targets.push(object.objectUid);
  }

  const edgeStmt = db.prepare(`
    insert or ignore into lineage_edges(edge_id, source_uid, target_uid, operation, event_id, created_at, state)
    values(?, ?, ?, ?, ?, ?, 'active')
  `);
  if (event.operation === 'UNLINK') {
    const unlink = db.prepare("update lineage_edges set state='unlinked' where source_uid=? and target_uid=? and state='active'");
    for (const source of sources) for (const target of targets) unlink.run(source, target);
  } else {
    for (const source of sources) {
      for (const target of targets) {
        if (source === target) continue;
        edgeStmt.run(edgeId(source, target, event.operation, event.eventId), source, target, event.operation, event.eventId, event.at);
        edges += 1;
      }
    }
  }

  // FAIL/REJECT 不清除关系，只把这次失败作为事件保留；对象状态不变。
  return { eventId: event.eventId, inserted: true, deduped: false, edges };
}

function noteFailure(db, error, event, strict) {
  failureState.count += 1;
  failureState.lastAt = Date.now();
  failureState.lastCode = error?.code ?? 'AUDIT_WRITE_FAILED';
  failureState.lastMessage = String(error?.message ?? error).slice(0, 500);
  try {
    db.prepare('insert into storage_events(at, level, kind, code, target, detail_json) values(?, ?, ?, ?, ?, ?)')
      .run(failureState.lastAt, 'error', 'lineage-audit', failureState.lastCode,
        event?.operation ?? null,
        JSON.stringify({ message: failureState.lastMessage, eventId: event?.eventId ?? null }));
  } catch { /* 观测表也可能不可用：内存计数仍可见 */ }
  if (strict) throw error;
  return false;
}

/**
 * 写一条审计事件（自带事务；可在已有事务内嵌套为 SAVEPOINT）。
 * 返回 {recorded, eventId, deduped, edges}。
 */
export function recordEvent(db, input, { now = Date.now(), strict = false } = {}) {
  let event;
  try {
    event = normalizeEvent(input, { now });
  } catch (error) {
    noteFailure(db, error, null, strict);
    return { recorded: false, error: error.code ?? 'LINEAGE_INVALID_EVENT', message: error.message };
  }
  try {
    const result = db.txSync(() => insertEvent(db, event));
    return { recorded: true, ...result };
  } catch (error) {
    noteFailure(db, error, event, strict);
    return { recorded: false, eventId: event.eventId, error: error.code ?? 'AUDIT_WRITE_FAILED' };
  }
}

/** 仓储层专用别名：语义上强调调用方已经处于业务事务内。 */
export function recordEventInTx(db, input, options = {}) {
  return recordEvent(db, input, options);
}

/** 异步路径用：排队执行，不阻塞业务事件循环。 */
export async function recordEventAsync(db, input, { now = Date.now(), strict = false } = {}) {
  let event;
  try {
    event = normalizeEvent(input, { now });
  } catch (error) {
    noteFailure(db, error, null, strict);
    return { recorded: false, error: error.code ?? 'LINEAGE_INVALID_EVENT' };
  }
  try {
    const result = await db.tx(() => insertEvent(db, event));
    return { recorded: true, ...result };
  } catch (error) {
    noteFailure(db, error, event, strict);
    return { recorded: false, eventId: event.eventId, error: error.code ?? 'AUDIT_WRITE_FAILED' };
  }
}

export function auditFailureState() {
  return { ...failureState };
}

export function resetAuditFailureState() {
  failureState.count = 0;
  failureState.lastAt = 0;
  failureState.lastCode = null;
  failureState.lastMessage = null;
}

function rowToEvent(row) {
  return {
    eventId: row.event_id,
    at: Number(row.at),
    createdAt: Number(row.created_at),
    operation: row.operation,
    phase: row.phase,
    domain: row.domain,
    objectType: row.object_type,
    objectId: row.object_id,
    revision: row.object_revision,
    objectUid: row.object_uid,
    actor: row.actor,
    sessionId: row.session_id,
    taskId: row.task_id,
    runId: row.run_id,
    requestId: row.request_id,
    traceId: row.trace_id,
    batchId: row.batch_id,
    purpose: row.purpose,
    target: row.target,
    result: row.result,
    errorCode: row.error_code,
    contentHash: row.content_hash,
    bytesDelta: row.bytes_delta == null ? null : Number(row.bytes_delta),
    evidence: row.evidence,
    detail: safeJson(row.detail_json),
    dedupeKey: row.dedupe_key,
  };
}

function safeJson(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * 事件查询（分页）：所有过滤条件都是可选的，默认最新在前。
 * objectUid 同时匹配事件主对象与事件关联对象（source/context）。
 */
export function readEvents(db, {
  domain = null, operation = null, result = null, phase = null,
  objectUid = null, sessionId = null, taskId = null, traceId = null, requestId = null, batchId = null,
  since = null, until = null, purposeLike = null, targetLike = null,
  limit = 50, offset = 0, order = 'desc',
} = {}) {
  const clauses = [];
  const params = [];
  if (domain) {
    // 观测台矩阵按“业务族”下钻时允许传逗号分隔的域名；单域名行为不变。
    const domains = String(domain).split(',').map(item => item.trim()).filter(Boolean);
    if (domains.length === 1) { clauses.push('e.domain = ?'); params.push(domains[0]); }
    else if (domains.length > 1) { clauses.push(`e.domain in (${domains.map(() => '?').join(',')})`); params.push(...domains); }
  }
  if (operation) { clauses.push('e.operation = ?'); params.push(String(operation).toUpperCase()); }
  if (result) { clauses.push('e.result = ?'); params.push(String(result)); }
  if (phase) { clauses.push('e.phase = ?'); params.push(String(phase)); }
  if (sessionId) { clauses.push('e.session_id = ?'); params.push(String(sessionId)); }
  if (taskId) { clauses.push('e.task_id = ?'); params.push(String(taskId)); }
  if (traceId) { clauses.push('e.trace_id = ?'); params.push(String(traceId)); }
  if (requestId) { clauses.push('e.request_id = ?'); params.push(String(requestId)); }
  if (batchId) { clauses.push('e.batch_id = ?'); params.push(String(batchId)); }
  if (since !== null) { clauses.push('e.at >= ?'); params.push(Number(since)); }
  if (until !== null) { clauses.push('e.at <= ?'); params.push(Number(until)); }
  if (purposeLike) { clauses.push('e.purpose like ?'); params.push(`%${String(purposeLike)}%`); }
  if (targetLike) { clauses.push('e.target like ?'); params.push(`%${String(targetLike)}%`); }
  if (objectUid) {
    const parsed = parseUid(objectUid);
    if (!parsed) return { events: [], total: 0, limit: 0, offset: 0, invalidObjectUid: String(objectUid) };
    clauses.push(`e.event_id in (select event_id from audit_events where object_uid = ? union select event_id from audit_event_objects where object_uid = ?)`);
    params.push(parsed.uid, parsed.uid);
  }
  const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
  const orderSql = order === 'asc' ? 'asc' : 'desc';
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const total = Number(db.prepare(`select count(*) as c from audit_events e ${where}`).get(...params).c);
  const rows = db.prepare(`select e.* from audit_events e ${where} order by e.at ${orderSql}, e.event_id ${orderSql} limit ? offset ?`)
    .all(...params, safeLimit, safeOffset);
  return { events: rows.map(rowToEvent), total, limit: safeLimit, offset: safeOffset };
}

export function eventDetail(db, eventId) {
  const row = db.prepare('select * from audit_events where event_id = ?').get(String(eventId));
  if (!row) return null;
  const objects = db.prepare(`
    select o.role, o.object_uid as uid, g.domain, g.object_type as objectType, g.object_id as objectId,
           g.state, g.identity_kind as identityKind
    from audit_event_objects o left join lineage_objects g on g.object_uid = o.object_uid
    where o.event_id = ? order by o.role, o.object_uid
  `).all(String(eventId)).map(item => ({
    role: item.role, uid: item.uid, domain: item.domain, objectType: item.objectType,
    objectId: item.objectId, objectState: item.state, identityKind: item.identityKind,
  }));
  const edges = db.prepare('select edge_id, source_uid, target_uid, operation, state from lineage_edges where event_id = ? order by edge_id')
    .all(String(eventId)).map(edge => ({ edgeId: edge.edge_id, source: edge.source_uid, target: edge.target_uid, operation: edge.operation, state: edge.state }));
  return { ...rowToEvent(row), objects, edges };
}

/** 某对象（含其作为 source/context 的事件）的完整时间轴；不带 revision 时覆盖所有版本。 */
export function objectTimeline(db, uid, { limit = 200, offset = 0, operations = null, since = null, until = null } = {}) {
  const parsed = parseUid(uid);
  if (!parsed) return { object: null, events: [], total: 0, invalidObjectUid: String(uid) };
  const versioned = Boolean(parsed.revision);
  const object = versioned
    ? db.prepare('select * from lineage_objects where object_uid = ?').get(parsed.uid)
    : db.prepare('select * from lineage_objects where object_uid = ? or object_uid like ? order by last_seen_at desc limit 1')
      .get(parsed.base, `${parsed.base}#%`);
  const clauses = versioned
    ? [`e.event_id in (select event_id from audit_events where object_uid = ? union select event_id from audit_event_objects where object_uid = ?)`]
    : [`e.event_id in (select event_id from audit_events where object_uid = ? or object_uid like ? union select event_id from audit_event_objects where object_uid = ? or object_uid like ?)`];
  const params = versioned ? [parsed.uid, parsed.uid] : [parsed.base, `${parsed.base}#%`, parsed.base, `${parsed.base}#%`];
  if (Array.isArray(operations) && operations.length) {
    clauses.push(`e.operation in (${operations.map(() => '?').join(',')})`);
    params.push(...operations.map(item => String(item).toUpperCase()));
  }
  if (since !== null) { clauses.push('e.at >= ?'); params.push(Number(since)); }
  if (until !== null) { clauses.push('e.at <= ?'); params.push(Number(until)); }
  const where = `where ${clauses.join(' and ')}`;
  const total = Number(db.prepare(`select count(*) as c from audit_events e ${where}`).get(...params).c);
  const rows = db.prepare(`select e.* from audit_events e ${where} order by e.at asc, e.event_id asc limit ? offset ?`)
    .all(...params, Math.max(1, Math.min(1000, Number(limit) || 200)), Math.max(0, Number(offset) || 0));
  return {
    object: object ? objectRow(object) : null,
    versioned,
    events: rows.map(rowToEvent),
    total,
    limit: Math.max(1, Math.min(1000, Number(limit) || 200)),
    offset: Math.max(0, Number(offset) || 0),
  };
}

export function objectRow(row) {
  return {
    uid: row.object_uid,
    domain: row.domain,
    objectType: row.object_type,
    objectId: row.object_id,
    revision: row.revision,
    identityKind: row.identity_kind,
    contentHash: row.content_hash,
    firstSeenAt: Number(row.first_seen_at),
    lastSeenAt: Number(row.last_seen_at),
    state: row.state,
    metadata: safeJson(row.metadata_json),
  };
}

export function getObject(db, uid) {
  const parsed = typeof uid === 'string' ? parseUid(uid) : null;
  if (!parsed) return null;
  const row = db.prepare('select * from lineage_objects where object_uid = ?').get(parsed.uid);
  return row ? objectRow(row) : null;
}

/** 审计与谱系容量/健康摘要（PUT 到 /api/storage/lineage 的 stats）。 */
export function auditStats(db, { since = null, until = null } = {}) {
  const one = (sql, ...params) => {
    try { return db.prepare(sql).get(...params) ?? {}; } catch { return {}; }
  };
  // 事件量按可选时间窗统计；对象/边是当前存量，不随时间窗变化。
  const rangeClauses = [];
  const rangeParams = [];
  if (since !== null && since !== undefined) { rangeClauses.push('at >= ?'); rangeParams.push(Number(since)); }
  if (until !== null && until !== undefined) { rangeClauses.push('at <= ?'); rangeParams.push(Number(until)); }
  const where = rangeClauses.length ? `where ${rangeClauses.join(' and ')}` : '';
  const events = Number(one(`select count(*) as c from audit_events ${where}`, ...rangeParams).c ?? 0);
  const objects = Number(one('select count(*) as c from lineage_objects').c ?? 0);
  const edges = Number(one('select count(*) as c from lineage_edges').c ?? 0);
  const activeEdges = Number(one("select count(*) as c from lineage_edges where state='active'").c ?? 0);
  const artifacts = Number(one('select count(*) as c from artifacts').c ?? 0);
  const refs = Number(one('select count(*) as c from artifact_references').c ?? 0);
  const byOperation = db.prepare(`select operation, count(*) as c from audit_events ${where} group by operation order by c desc`).all(...rangeParams)
    .map(row => ({ operation: row.operation, count: Number(row.c) }));
  const byDomain = db.prepare(`select domain, count(*) as c from audit_events ${where} group by domain order by c desc`).all(...rangeParams)
    .map(row => ({ domain: row.domain, count: Number(row.c) }));
  const byDomainOperation = db.prepare(`select domain, operation, count(*) as c from audit_events ${where} group by domain, operation order by c desc`).all(...rangeParams)
    .map(row => ({ domain: row.domain, operation: row.operation, count: Number(row.c) }));
  const byPurpose = db.prepare(`select purpose, count(*) as c from audit_events ${where} group by purpose order by c desc limit 60`).all(...rangeParams)
    .map(row => ({ purpose: row.purpose, count: Number(row.c) }));
  const byResult = db.prepare(`select result, count(*) as c from audit_events ${where} group by result`).all(...rangeParams)
    .map(row => ({ result: row.result, count: Number(row.c) }));
  const states = db.prepare('select state, count(*) as c from lineage_objects group by state').all()
    .map(row => ({ state: row.state, count: Number(row.c) }));
  const range = one('select min(at) as first, max(at) as last from audit_events');
  const windowRange = one(`select min(at) as first, max(at) as last from audit_events ${where}`, ...rangeParams);
  return {
    events, objects, edges, activeEdges, artifacts, references: refs,
    byOperation, byDomain, byDomainOperation, byPurpose, byResult, objectStates: states,
    firstEventAt: range.first == null ? null : Number(range.first),
    lastEventAt: range.last == null ? null : Number(range.last),
    windowFirstAt: windowRange.first == null ? null : Number(windowRange.first),
    windowLastAt: windowRange.last == null ? null : Number(windowRange.last),
    since: since === null || since === undefined ? null : Number(since),
    until: until === null || until === undefined ? null : Number(until),
    failure: auditFailureState(),
  };
}

/**
 * 一致性检查：
 * - 每条事件必须有主对象登记行；
 * - 事件对象表不得指向不存在的事件；
 * - 边的两端必须存在（否则显式计入 missingTargets，而不是静默忽略）。
 */
export function verifyAudit(db, { limit = 20 } = {}) {
  const missingObjects = db.prepare(`
    select e.event_id, e.object_uid from audit_events e
    left join lineage_objects o on o.object_uid = e.object_uid
    where o.object_uid is null limit ?
  `).all(Number(limit)).map(row => ({ eventId: row.event_id, uid: row.object_uid }));
  const orphanEventObjects = db.prepare(`
    select o.event_id, o.object_uid from audit_event_objects o
    left join audit_events e on e.event_id = o.event_id
    where e.event_id is null limit ?
  `).all(Number(limit)).map(row => ({ eventId: row.event_id, uid: row.object_uid }));
  const missingEdgeEnds = db.prepare(`
    select edge_id, source_uid, target_uid from lineage_edges
    where source_uid not in (select object_uid from lineage_objects)
       or target_uid not in (select object_uid from lineage_objects)
    limit ?
  `).all(Number(limit)).map(row => ({ edgeId: row.edge_id, source: row.source_uid, target: row.target_uid }));
  return {
    ok: missingObjects.length === 0 && orphanEventObjects.length === 0,
    missingObjects,
    orphanEventObjects,
    missingEdgeEnds,
    checkedAt: Date.now(),
  };
}

/** 事件保留清理用：按天选出候选（生命周期服务调用，不在这里删）。 */
export function auditRetentionCandidates(db, { normalDays = 180, criticalDays = 365, now = Date.now() } = {}) {
  const criticalCutoff = now - Number(criticalDays) * 86400000;
  const normalCutoff = now - Number(normalDays) * 86400000;
  const criticalOps = ['DELETE', 'MIGRATE', 'ARCHIVE', 'RESTORE', 'CONTROL', 'SCHEDULE'];
  const normal = Number(db.prepare(`
    select count(*) as c from audit_events
    where at < ? and operation not in (${criticalOps.map(() => '?').join(',')})
  `).get(normalCutoff, ...criticalOps).c);
  const critical = Number(db.prepare(`
    select count(*) as c from audit_events
    where at < ? and operation in (${criticalOps.map(() => '?').join(',')})
  `).get(criticalCutoff, ...criticalOps).c);
  return { normal, critical, normalCutoff, criticalCutoff, keepDays: { normal: normalDays, critical: criticalDays } };
}

export { normalizeRevision, parseUid, uidColumns };
