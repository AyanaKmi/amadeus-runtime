// ChatRepository：Chat / Message 的唯一权威读写入口（S3b-B）。
//
// 约定：
// - 只有本文件出现 chats / chat_messages 的 SQL；ChatStore 与消费者只调这里；
// - 消息身份 = (chat_key, local_id)；`mid` 可空、不唯一（真实数据存在缺失与重复）；
// - 新消息写入与 next_local_id 递增在**同一个事务**里（BEGIN IMMEDIATE）；
// - 迁移插入用 `on conflict(chat_key, local_id) do nothing`：幂等且绝不覆盖
//   迁移后已被更新的消息；
// - 所有写操作「先落库、后改内存」：数据库失败时内存保持旧状态并抛错。

import { StorageError, wrapSqliteError } from '../errors.js';
import { chatKindOf, MESSAGE_COLUMN_KEYS, CHAT_SCHEMA_VERSION } from './schema.js';
import { auditInTx, currentDataContext } from '../lineage/runtime.js';
import { auditBatchDelete } from '../lineage/ops-audit.js';

export const MESSAGE_PAYLOAD_VERSION = 1;

const MESSAGE_INSERT_COLUMNS = `
  chat_key, local_id, mid, ts, sender_id, sender_name, text, self, read, recalled,
  is_poke, at_me_state, at_names_json, origin, context_eligible, direct_text,
  reply_json, media_json, extra_json, payload_version
`;

function boolOrNull(value) {
  if (value === undefined || value === null) return null;
  return value ? 1 : 0;
}

function jsonOrNull(value) {
  if (value === undefined) return null;
  if (value === null) return JSON.stringify(null);
  return JSON.stringify(value);
}

function parseJson(text, fallback = null) {
  if (text === null || text === undefined) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function requireKey(chatKey) {
  const key = String(chatKey ?? '').trim();
  if (!key) throw StorageError('INVALID', { detail: { field: 'chatKey' } });
  return key;
}

function requireLocalId(localId) {
  const id = Number(localId);
  if (!Number.isSafeInteger(id) || id <= 0) throw StorageError('INVALID', { detail: { field: 'localId', localId } });
  return id;
}

/** JSON 条目 → 行参数（列顺序与 MESSAGE_INSERT_COLUMNS 一致）。 */
export function messageRowValues(chatKey, entry) {
  const id = requireLocalId(entry?.id);
  const extra = {};
  for (const [key, value] of Object.entries(entry ?? {})) {
    if (MESSAGE_COLUMN_KEYS.includes(key)) continue;
    extra[key] = value;
  }
  return [
    chatKey,
    id,
    // 保留 mid 的原始类型（QQ 消息 id 可能是数字、字符串或负数）；null 保持 NULL。
    entry?.mid === undefined || entry?.mid === null || typeof entry.mid === 'object' ? null : entry.mid,
    Number(entry?.ts) || 0,
    String(entry?.senderId ?? ''),
    String(entry?.senderName ?? ''),
    String(entry?.text ?? ''),
    entry?.self ? 1 : 0,
    entry?.read ? 1 : 0,
    boolOrNull(entry?.recalled),
    boolOrNull(entry?.isPoke),
    entry?.atMe === undefined ? null : (entry.atMe === null ? 'null' : (entry.atMe ? 'true' : 'false')),
    Array.isArray(entry?.atNames) ? JSON.stringify(entry.atNames) : null,
    entry?.origin === undefined || entry?.origin === null ? null : String(entry.origin),
    boolOrNull(entry?.contextEligible),
    typeof entry?.directText === 'string' ? entry.directText : null,
    jsonOrNull(entry?.reply),
    jsonOrNull(entry?.media),
    Object.keys(extra).length ? JSON.stringify(extra) : null,
    MESSAGE_PAYLOAD_VERSION,
  ];
}

function readRuleFromRow(row) {
  return {
    ruleId: row.rule_id,
    chatKey: row.chat_key,
    kind: row.kind,
    payload: parseJson(row.payload_json, {}) ?? {},
    label: row.label == null ? null : String(row.label),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at),
    status: row.status,
    revision: Number(row.revision) || 1,
  };
}

/** 行 → ChatStore 条目（顺序与字段形态与 JSON 版本一致；可选字段缺省即不出现）。 */
export function messageFromRow(row) {
  const entry = {
    id: Number(row.local_id),
    mid: row.mid === null || row.mid === undefined ? null : row.mid,
  };
  if (row.direct_text !== null && row.direct_text !== undefined) entry.directText = String(row.direct_text);
  entry.ts = Number(row.ts);
  entry.senderId = row.sender_id;
  entry.senderName = row.sender_name;
  entry.text = row.text;
  entry.self = Number(row.self) === 1;
  entry.read = Number(row.read) === 1;
  entry.reply = parseJson(row.reply_json, null);
  entry.media = parseJson(row.media_json, []);
  if (row.is_poke !== null && row.is_poke !== undefined) entry.isPoke = Number(row.is_poke) === 1;
  if (row.at_me_state !== null && row.at_me_state !== undefined) {
    entry.atMe = row.at_me_state === 'null' ? null : row.at_me_state === 'true';
  }
  if (row.at_names_json !== null && row.at_names_json !== undefined) {
    const names = parseJson(row.at_names_json, []);
    entry.atNames = Array.isArray(names) ? names : [];
  }
  if (row.origin !== null && row.origin !== undefined) entry.origin = row.origin;
  if (row.context_eligible !== null && row.context_eligible !== undefined) entry.contextEligible = Number(row.context_eligible) === 1;
  if (row.recalled !== null && row.recalled !== undefined && Number(row.recalled) === 1) entry.recalled = true;
  const extra = parseJson(row.extra_json, null);
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [key, value] of Object.entries(extra)) {
      if (!(key in entry)) entry[key] = value;
    }
  }
  return entry;
}

export class ChatRepository {
  #db;
  #dataDir;

  constructor(db, { dataDir = null } = {}) {
    if (!db) throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'db' } });
    this.#db = db;
    this.#dataDir = dataDir;
    this.writeFailures = 0;
    this.lastError = null;
  }

  get backend() { return 'sqlite'; }
  get db() { return this.#db; }
  get dbFile() { return this.#db.file; }
  get dataDir() { return this.#dataDir; }

  #fail(error, phase) {
    this.writeFailures += 1;
    this.lastError = { phase, at: Date.now(), message: String(error?.message ?? error), code: error?.code ?? null };
    throw wrapSqliteError(error, { detail: { repository: 'chat', phase } });
  }

  // ── Chat 状态 ──────────────────────────────────────────────────────

  /** 新建 chat 行（幂等）。返回 {created}。 */
  ensureChat(chatKey, { now = Date.now() } = {}) {
    const key = requireKey(chatKey);
    const result = this.#db.prepare(`
      insert into chats(chat_key, kind, next_local_id, created_at, updated_at)
      values(?, ?, 1, ?, ?) on conflict(chat_key) do nothing
    `).run(key, chatKindOf(key), now, now);
    return { created: Number(result.changes) > 0 };
  }

  listChatKeys() {
    return this.#db.prepare('select chat_key from chats order by chat_key').all().map(row => row.chat_key);
  }

  /** 只读发现当前存在未读（非 self）消息的会话，不加载消息正文。 */
  listUnreadChatKeys() {
    return this.#db.prepare(`
      select c.chat_key as chat_key from chats c
      where exists (
        select 1 from chat_messages m
        where m.chat_key = c.chat_key and m.read = 0 and m.self = 0
      )
      order by c.chat_key
    `).all().map(row => row.chat_key);
  }

  hasChat(chatKey) {
    return Boolean(this.#db.prepare('select 1 as x from chats where chat_key=?').get(requireKey(chatKey)));
  }

  getChatState(chatKey) {
    const row = this.#db.prepare('select * from chats where chat_key=?').get(requireKey(chatKey));
    if (!row) return null;
    return {
      chatKey: row.chat_key,
      kind: row.kind,
      nextLocalId: Number(row.next_local_id),
      lastHumanId: row.last_human_id === null ? null : Number(row.last_human_id),
      lastHumanAt: row.last_human_at === null ? null : Number(row.last_human_at),
      deletionWatermark: Number(row.deletion_watermark) || 0,
      deletedLocalIds: parseJson(row.deleted_local_ids_json, []) ?? [],
      updatedAt: Number(row.updated_at),
    };
  }

  /** 完整加载（ChatStore 的缓存来源）。不存在返回 null（等价于"没有这个 chat 文件"）。 */
  loadChat(chatKey) {
    const key = requireKey(chatKey);
    let state;
    try {
      state = this.getChatState(key);
    } catch (error) {
      this.#fail(error, 'loadChat');
    }
    if (!state) return null;
    const rows = this.#db.prepare('select * from chat_messages where chat_key=? order by local_id asc').all(key);
    const chat = { chatKey: key, nextLocalId: state.nextLocalId, messages: rows.map(messageFromRow) };
    if (state.lastHumanId !== null && state.lastHumanAt !== null) {
      chat.lastHumanActivity = { id: state.lastHumanId, at: state.lastHumanAt };
    }
    if (state.deletionWatermark) chat.deletionWatermark = state.deletionWatermark;
    if (state.deletedLocalIds.length) chat.deletedLocalIds = state.deletedLocalIds;
    return chat;
  }

  countMessages(chatKey) {
    return Number(this.#db.prepare('select count(*) as c from chat_messages where chat_key=?').get(requireKey(chatKey)).c);
  }

  maxLocalId(chatKey) {
    return Number(this.#db.prepare('select coalesce(max(local_id),0) as m from chat_messages where chat_key=?').get(requireKey(chatKey)).m);
  }

  // S6-B：审计写入与业务行同一事务。未启用谱系时 auditInTx 是 no-op。
  #audit(event) {
    try {
      return auditInTx(this.#db, event);
    } catch {
      // 审计模块自身异常不应破坏消息写入；degraded 计数由 runtime 记录。
      return { recorded: false };
    }
  }

  // ── 写入（消息级） ────────────────────────────────────────────────

  /**
   * 追加一条消息：分配 local_id → INSERT → UPDATE next_local_id（同一事务）。
   * @returns {{id:number, nextLocalId:number, at:number|null, trimmed:number[]}}
   */
  appendMessage(chatKey, entry, { keepMax = 0, humanActivity = false, now = Date.now(), afterInsert = null, afterTrim = null } = {}) {
    const key = requireKey(chatKey);
    try {
      return this.#db.txSync(() => {
        this.ensureChat(key, { now });
        const row = this.#db.prepare('select next_local_id from chats where chat_key=?').get(key);
        const id = Number(row.next_local_id);
        if (!Number.isSafeInteger(id) || id < 1) {
          throw StorageError('CONFLICT', { detail: { chatKey: key, reason: 'invalid next_local_id', nextLocalId: row.next_local_id } });
        }
        const values = messageRowValues(key, { ...entry, id });
        this.#db.prepare(`insert into chat_messages (${MESSAGE_INSERT_COLUMNS}) values (${Array.from({ length: 20 }, () => '?').join(', ')})`).run(...values);
        const human = humanActivity && !entry?.isPoke;
        this.#db.prepare(`update chats set next_local_id=?, updated_at=?,
          last_human_id=coalesce(?, last_human_id), last_human_at=coalesce(?, last_human_at) where chat_key=?`)
          .run(id + 1, now, human ? id : null, human ? now : null, key);
        // 域标签与正文同一事务：回调失败时整条消息回滚（PROMPT-SCOPES §6.1）。
        if (typeof afterInsert === 'function') afterInsert({ chatKey: key, localId: id, at: now });
        const trimmed = this.#trimToKeepMax(key, keepMax, now);
        if (trimmed.length && typeof afterTrim === 'function') afterTrim({ chatKey: key, localIds: trimmed });
        const sessionId = entry?.self ? (currentDataContext().sessionId ?? null) : null;
        this.#audit({
          operation: entry?.self ? 'OUTPUT' : 'INGEST',
          domain: 'chat',
          objectType: 'message',
          objectId: `${key}#${id}`,
          objects: [
            { uid: `chat:chat:${key}`, role: 'context' },
            ...(sessionId ? [{ uid: `session:session:${sessionId}`, role: 'source' }] : []),
            { uid: `chat:message:${key}#${id}`, role: 'target' },
          ],
          purpose: entry?.self ? 'bot-message-append' : 'chat-message-ingest',
          target: 'sqlite:chat_messages',
          result: 'ok',
          bytesDelta: String(entry?.text ?? '').length,
          evidence: `sqlite:chat_messages/${key}#${id}`,
          ...(sessionId ? { sessionId } : {}),
          detail: {
            chatKey: key, mid: entry?.mid ?? null, self: Boolean(entry?.self), poke: Boolean(entry?.isPoke),
            chars: String(entry?.text ?? '').length, media: Array.isArray(entry?.media) ? entry.media.length : 0,
            read: Boolean(entry?.read), trimmed: trimmed.length,
            ...(entry?.self ? { origin: entry.origin ?? 'conversation' } : {}),
          },
          dedupeKey: `chat:message:${key}:${id}:${entry?.self ? 'self' : 'incoming'}`,
          at: now,
        });
        return { id, nextLocalId: id + 1, at: human ? now : null, trimmed };
      });
    } catch (error) {
      this.#fail(error, 'appendMessage');
    }
  }

  /**(chatKey, state, { now = Date.now(), sourcePath = null, sourceHash = null, overwrite = false } = {}) {
    const key = requireKey(chatKey);
    const kind = chatKindOf(key);
    const watermark = Math.max(0, Number(state?.deletionWatermark) || 0);
    const deleted = Array.isArray(state?.deletedLocalIds) ? state.deletedLocalIds : [];
    const lastHuman = state?.lastHumanActivity ?? null;
    if (overwrite) {
      this.#db.prepare(`update chats set kind=?, next_local_id=max(next_local_id, ?), last_human_id=coalesce(?, last_human_id),
        last_human_at=coalesce(?, last_human_at), deletion_watermark=max(deletion_watermark, ?), deleted_local_ids_json=?,
        updated_at=?, source_path=coalesce(?, source_path), source_hash=coalesce(?, source_hash), imported_at=? where chat_key=?`)
        .run(kind, Math.max(1, Number(state?.nextLocalId) || 1), lastHuman?.id ?? null, lastHuman?.at ?? null,
          watermark, deleted.length ? JSON.stringify(deleted) : null, now, sourcePath, sourceHash, now, key);
      return { merged: true };
    }
    this.#db.prepare(`insert into chats(chat_key, kind, next_local_id, last_human_id, last_human_at,
        deletion_watermark, deleted_local_ids_json, created_at, updated_at, source_path, source_hash, imported_at)
      values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(chat_key) do nothing`)
      .run(key, kind, Math.max(1, Number(state?.nextLocalId) || 1), lastHuman?.id ?? null, lastHuman?.at ?? null,
        watermark, deleted.length ? JSON.stringify(deleted) : null, now, now, sourcePath, sourceHash, now);
    return { merged: false };
  }

  /** 保证 next_local_id ≥ minNext（迁移后不分配冲突 id；只升不降）。 */
  syncNextLocalId(chatKey, minNext, { now = Date.now() } = {}) {
    const key = requireKey(chatKey);
    const next = Math.max(1, Number(minNext) || 1);
    const result = this.#db.prepare('update chats set next_local_id=max(next_local_id, ?), updated_at=? where chat_key=?')
      .run(next, now, key);
    return { updated: Number(result.changes) > 0 };
  }

  /** 标记未读 → 已读（他人消息）。返回实际更新条数。 */
  markAllUnreadRead(chatKey) {
    const result = this.#db.prepare('update chat_messages set read=1 where chat_key=? and self=0 and read=0').run(requireKey(chatKey));
    return Number(result.changes) || 0;
  }

  markReadByIds(chatKey, ids) {    const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
    if (!list.length) return 0;
    let updated = 0;
    this.#db.txSync(() => {
      const stmt = this.#db.prepare('update chat_messages set read=1 where chat_key=? and local_id=? and read=0');
      for (const id of list) updated += Number(stmt.run(requireKey(chatKey), id).changes) || 0;
    });
    return updated;
  }

  markUnreadByIds(chatKey, ids) {
    const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
    if (!list.length) return 0;
    let updated = 0;
    this.#db.txSync(() => {
      const stmt = this.#db.prepare('update chat_messages set read=0 where chat_key=? and local_id=? and self=0 and read=1');
      for (const id of list) updated += Number(stmt.run(requireKey(chatKey), id).changes) || 0;
    });
    return updated;
  }

  /** 撤回：按 local_id 精确定位（同一 mid 可能对应多条历史消息）。 */
  recallById(chatKey, localId) {
    const key = requireKey(chatKey);
    const id = requireLocalId(localId);
    return this.#db.txSync(() => {
      const result = this.#db.prepare('update chat_messages set recalled=1, read=1 where chat_key=? and local_id=?').run(key, id);
      if (Number(result.changes)) {
        this.#audit({
          operation: 'UPDATE', domain: 'chat', objectType: 'message', objectId: `${key}#${id}`,
          objects: [{ uid: `chat:message:${key}#${id}`, role: 'target' }],
          purpose: 'chat-message-recalled', target: 'sqlite:chat_messages', result: 'ok',
          detail: { chatKey: key, recalled: true }, dedupeKey: `chat:recall:${key}:${id}`,
        });
      }
      return { updated: Number(result.changes) || 0 };
    });
  }

  /** 更新正文/媒体（read_forward 展开用）：只改指定列，不重写整条消息。 */
  updateMessageContent(chatKey, localId, { text = null, media = null } = {}) {
    const key = requireKey(chatKey);
    const id = requireLocalId(localId);
    const sets = [];
    const params = [];
    if (text !== null) { sets.push('text=?'); params.push(String(text)); }
    if (media !== null) { sets.push('media_json=?'); params.push(JSON.stringify(media)); }
    if (!sets.length) return { updated: 0 };
    params.push(key, id);
    return this.#db.txSync(() => {
      const result = this.#db.prepare(`update chat_messages set ${sets.join(', ')} where chat_key=? and local_id=?`).run(...params);
      if (Number(result.changes)) {
        this.#audit({
          operation: 'UPDATE', domain: 'chat', objectType: 'message', objectId: `${key}#${id}`,
          objects: [{ uid: `chat:message:${key}#${id}`, role: 'target' }],
          purpose: 'chat-message-content-update', target: 'sqlite:chat_messages', result: 'ok',
          bytesDelta: text !== null ? String(text).length : null,
          detail: { chatKey: key, textChanged: text !== null, mediaChanged: media !== null },
          dedupeKey: `chat:update:${key}:${id}:${text !== null ? String(text).length : 'm'}:${media ? media.length : 0}`,
        });
      }
      return { updated: Number(result.changes) || 0 };
    });
  }

  /**
   * 删除消息并同步删除账本状态（同一事务）。
   * @param {{watermark:number, deletedLocalIds:number[]}} state 由 ChatStore 计算（唯一实现）
   */
  deleteMessages(chatKey, ids, { state = null, now = Date.now() } = {}) {
    const key = requireKey(chatKey);
    const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
    try {
      return this.#db.txSync(() => {
        let deleted = 0;
        const stmt = this.#db.prepare('delete from chat_messages where chat_key=? and local_id=?');
        for (const id of list) deleted += Number(stmt.run(key, id).changes) || 0;
        if (state) {
          this.#db.prepare(`update chats set deletion_watermark=?, deleted_local_ids_json=?, updated_at=? where chat_key=?`)
            .run(Math.max(0, Number(state.watermark) || 0), Array.isArray(state.deletedLocalIds) && state.deletedLocalIds.length ? JSON.stringify(state.deletedLocalIds) : null, now, key);
        }
        for (const id of list) {
          this.#audit({
            operation: 'DELETE', domain: 'chat', objectType: 'message', objectId: `${key}#${id}`,
            objects: [{ uid: `chat:message:${key}#${id}`, role: 'target' }],
            purpose: 'chat-message-delete', target: 'sqlite:chat_messages', result: 'ok',
            evidence: `sqlite:chat_messages/${key}#${id}`, detail: { chatKey: key, localId: id, watermark: state?.watermark ?? null },
            dedupeKey: `chat:delete:${key}:${id}`, at: now,
          });
        }
        return { deleted };
      });
    } catch (error) {
      this.#fail(error, 'deleteMessages');
    }
  }

  clearMessages(chatKey, { state = null, now = Date.now() } = {}) {
    const key = requireKey(chatKey);
    try {
      return this.#db.txSync(() => {
        const result = this.#db.prepare('delete from chat_messages where chat_key=?').run(key);
        if (state) {
          this.#db.prepare(`update chats set deletion_watermark=?, deleted_local_ids_json=?, updated_at=? where chat_key=?`)
            .run(Math.max(0, Number(state.watermark) || 0), Array.isArray(state.deletedLocalIds) && state.deletedLocalIds.length ? JSON.stringify(state.deletedLocalIds) : null, now, key);
        }
        const deletedCount = Number(result.changes) || 0;
        if (deletedCount) {
          // 整会话清空按“聊天级批量删除”记录一次；逐条墓碑不适合上万条消息。
          this.#audit({
            operation: 'DELETE', domain: 'chat', objectType: 'chat', objectId: key,
            objects: [{ uid: `chat:chat:${key}`, role: 'target' }],
            purpose: 'chat-messages-clear-all', target: 'sqlite:chat_messages', result: 'ok',
            detail: { chatKey: key, deleted: deletedCount, watermark: state?.watermark ?? null },
            dedupeKey: `chat:clear:${key}:${now}`, at: now,
          });
        }
        return { deleted: deletedCount };
      });
    } catch (error) {
      this.#fail(error, 'clearMessages');
    }
  }

  /** 条数上限裁剪（maxPerChat）：删除最旧的超出部分，不记入删除账本（与 JSON #trim 一致）。 */
  #trimToKeepMax(chatKey, keepMax, now) {
    const max = Math.max(0, Number(keepMax) || 0);
    if (!max) return [];
    const total = this.countMessages(chatKey);
    if (total <= max) return [];
    const rows = this.#db.prepare('select local_id from chat_messages where chat_key=? order by local_id asc limit ?')
      .all(chatKey, total - max);
    const ids = rows.map(row => Number(row.local_id));
    const stmt = this.#db.prepare('delete from chat_messages where chat_key=? and local_id=?');
    for (const id of ids) stmt.run(chatKey, id);
    this.#db.prepare('update chats set updated_at=? where chat_key=?').run(now, chatKey);
    // S6-C 预备：批量裁剪按「一次批次一条 DELETE 事件」记录（计数 + 采样），不逐行。
    auditBatchDelete(this.#db, {
      domain: 'chat', table: 'chat_messages', count: ids.length,
      batchId: `chat-trim:${chatKey}:${now}`, sampledIds: ids.slice(0, 20).map(id => `${chatKey}#${id}`),
      criteria: { kind: 'trim-to-keep-max', chatKey, keepMax: max, before: total },
      reason: 'chat-messages-trim',
    });
    return ids;
  }

  /** 维护任务台账（复用 S1 maintenance_runs，不新增表）。 */
  startMaintenanceRun({ id, task = 'chat-import', startedAt = Date.now(), cursor = null }) {
    this.#db.txSync(() => {
      this.#db.prepare(`insert into maintenance_runs(id, task, status, started_at, cursor_json, dry_run)
        values(?, ?, 'running', ?, ?, 0)`).run(String(id), String(task), startedAt, cursor == null ? null : JSON.stringify(cursor));
    });
    return id;
  }

  finishMaintenanceRun(id, { status = 'ok', finishedAt = Date.now(), scanned = null, changed = null, cursor = null, errorCode = null } = {}) {
    const result = this.#db.prepare(`update maintenance_runs set status=?, finished_at=?, error_code=?,
      scanned=coalesce(?, scanned), changed=coalesce(?, changed), cursor_json=coalesce(?, cursor_json) where id=?`)
      .run(String(status), finishedAt, errorCode == null ? null : String(errorCode),
        scanned ?? null, changed ?? null, cursor == null ? null : JSON.stringify(cursor), String(id));
    return { updated: Number(result.changes) > 0 };
  }

  listMaintenanceRuns({ task = 'chat-import', limit = 20 } = {}) {
    return this.#db.prepare('select * from maintenance_runs where task=? order by started_at desc limit ?')
      .all(String(task), Math.max(1, Number(limit) || 20))
      .map(row => ({
        id: row.id,
        task: row.task,
        status: row.status,
        startedAt: Number(row.started_at),
        finishedAt: row.finished_at == null ? null : Number(row.finished_at),
        scanned: Number(row.scanned),
        changed: Number(row.changed),
        cursor: parseJson(row.cursor_json, null),
        errorCode: row.error_code,
      }));
  }

  /**
   * 发送账本：只累加**已确认发出**的消息，不提供修改/删除入口。
   * 只做计量，不做拦截；预算收紧时以此为依据（见 proposals/NOTIFICATION-BUDGET.md）。
   */
  recordOutbound({ chatKey, day, source = 'conversation', messages = 1, chars = 0, at = Date.now() }) {
    const key = requireKey(chatKey);
    const dayKey = String(day ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) throw StorageError('INVALID', { detail: { field: 'day' } });
    const count = Math.max(0, Math.trunc(Number(messages) || 0));
    const charCount = Math.max(0, Math.trunc(Number(chars) || 0));
    if (!count && !charCount) return this.readOutbound({ chatKey: key, day: dayKey });
    this.#db.prepare(`
      insert into outbound_ledger (chat_key, day, source, messages, chars, updated_at)
      values (?, ?, ?, ?, ?, ?)
      on conflict(chat_key, day, source) do update set
        messages = messages + excluded.messages,
        chars = chars + excluded.chars,
        updated_at = excluded.updated_at
    `).run(key, dayKey, String(source || 'conversation').slice(0, 80), count, charCount, Number(at) || Date.now());
    return this.readOutbound({ chatKey: key, day: dayKey });
  }

  /** 读某聊天某天的发送账本（按来源拆分 + 合计）。 */
  readOutbound({ chatKey, day }) {
    const key = requireKey(chatKey);
    const dayKey = String(day ?? '');
    const rows = this.#db.prepare('select source, messages, chars, updated_at from outbound_ledger where chat_key=? and day=? order by source')
      .all(key, dayKey);
    const totals = rows.reduce((acc, row) => ({
      messages: acc.messages + Number(row.messages),
      chars: acc.chars + Number(row.chars),
    }), { messages: 0, chars: 0 });
    return {
      chatKey: key,
      day: dayKey,
      sources: rows.map(row => ({
        source: row.source,
        messages: Number(row.messages),
        chars: Number(row.chars),
        updatedAt: Number(row.updated_at),
      })),
      totals,
    };
  }

  schemaVersion() { return CHAT_SCHEMA_VERSION; }

  // ── 读取规则（私聊上下文管理） ─────────────────────────────────────
  //
  // 规则只描述“不读哪些消息”，不保存正文。消费者（orchestrator）在每次
  // Run 开始时读取 active 规则并合并到本轮 readScope；删除/恢复只改状态。

  insertReadRule({ ruleId, chatKey, kind, payload, label = null, createdBy = '', createdAt = Date.now(), expiresAt = null }) {
    const key = requireKey(chatKey);
    const id = String(ruleId ?? '').trim();
    if (!id) throw StorageError('INVALID', { detail: { field: 'ruleId' } });
    if (!['floor', 'range', 'next'].includes(kind)) throw StorageError('INVALID', { detail: { field: 'kind', kind } });
    const now = Number(createdAt) || Date.now();
    this.#db.prepare(`
      insert into chat_read_rules(rule_id, chat_key, kind, payload_json, label, created_by, created_at, expires_at, status, revision, updated_at)
      values(?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?)
    `).run(id, key, kind, JSON.stringify(payload ?? {}), label == null ? null : String(label).slice(0, 80),
      String(createdBy ?? '').slice(0, 64), now, expiresAt == null ? null : Number(expiresAt), now);
    return this.getReadRule(key, id);
  }

  getReadRule(chatKey, ruleId) {
    const row = this.#db.prepare('select * from chat_read_rules where chat_key=? and rule_id=?')
      .get(requireKey(chatKey), String(ruleId));
    return row ? readRuleFromRow(row) : null;
  }

  listReadRules(chatKey, { status = 'active', now = null } = {}) {
    const key = requireKey(chatKey);
    const rows = status == null
      ? this.#db.prepare('select * from chat_read_rules where chat_key=? order by created_at asc').all(key)
      : this.#db.prepare('select * from chat_read_rules where chat_key=? and status=? order by created_at asc').all(key, String(status));
    // expiresAt 只用于展示窗口；持续规则一直应用，直到用户 /不看 恢复。
    return rows.map(readRuleFromRow);
  }

  updateReadRuleStatus(chatKey, ruleId, status, { now = Date.now() } = {}) {
    const key = requireKey(chatKey);
    if (!['active', 'consumed', 'cancelled', 'expired'].includes(status)) throw StorageError('INVALID', { detail: { field: 'status', status } });
    this.#db.prepare('update chat_read_rules set status=?, updated_at=? where chat_key=? and rule_id=?')
      .run(status, Number(now) || Date.now(), key, String(ruleId));
    return this.getReadRule(key, ruleId);
  }

  clearReadRules(chatKey, { status = 'active', now = Date.now() } = {}) {
    const key = requireKey(chatKey);
    const result = this.#db.prepare('update chat_read_rules set status=?, updated_at=? where chat_key=? and status=?')
      .run('cancelled', Number(now) || Date.now(), key, String(status));
    return { cancelled: Number(result.changes) || 0 };
  }

  deleteReadRules(chatKey) {
    const result = this.#db.prepare('delete from chat_read_rules where chat_key=?').run(requireKey(chatKey));
    return { deleted: Number(result.changes) || 0 };
  }

  stats() {
    const chats = Number(this.#db.prepare('select count(*) as c from chats').get().c);
    const messages = Number(this.#db.prepare('select count(*) as c from chat_messages').get().c);
    const bytes = Number(this.#db.prepare(`select coalesce(sum(length(text) + coalesce(length(media_json),0)
      + coalesce(length(reply_json),0) + coalesce(length(extra_json),0)),0) as b from chat_messages`).get().b);
    return { chats, messages, payloadBytes: bytes };
  }
}
