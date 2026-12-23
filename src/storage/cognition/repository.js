// 认知文档仓储（S4）：权威 JSON 文档 + 有界历史 + 可重建索引投影。
//
// 全部方法同步（node:sqlite + txSync），因为上游的 GrowthFileStore /
// ProfileStore 都是同步事务语义：把它们换成异步会在业务链路上引入
// 「await 之后才落盘」的窗口，而 Owner 提交权威正是靠同步提交点成立的。

import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { StorageError } from '../errors.js';
import { COGNITION_COLLECTIONS, COGNITION_HISTORY_LIMIT } from './schema.js';
import { auditDocumentWrite } from '../lineage/ops-audit.js';

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

/** 历史行 gzip 阈值：太小的文档不值得压缩（CPU 换不到空间）。 */
export const HISTORY_COMPRESS_MIN_BYTES = 32 * 1024;

function encodeHistory(text) {
  if (Buffer.byteLength(text, 'utf8') < HISTORY_COMPRESS_MIN_BYTES) return { json: text, gzip: null };
  return { json: null, gzip: zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 6 }) };
}

function decodeHistory(row) {
  if (row.state_gzip) return JSON.parse(zlib.gunzipSync(row.state_gzip).toString('utf8'));
  return JSON.parse(row.state_json);
}

/** 写后各集合条目数（逐操作审计的 detail，不复制正文）。 */
function collectionCounts(domain, state) {
  const out = {};
  for (const collection of COGNITION_COLLECTIONS[domain] ?? []) {
    const value = state?.[collection];
    if (Array.isArray(value)) out[collection] = value.length;
    else if (value && typeof value === 'object') out[collection] = Object.keys(value).length;
  }
  return out;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 集合字段既可能是数组，也可能是「key → 记录」的对象映射（profiles/spaces）。 */
function collectionItems(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.entries(value).map(([key, item]) => (
    item && typeof item === 'object' ? { __key: key, ...item } : null
  )).filter(Boolean);
  return [];
}

/**
 * Shared index projection for a domain state (used by putDocument rebuild,
 * explicit rebuildDocumentIndex and lifecycle maintenance). Keeping this as
 * the single projection guarantees lifecycle rebuild matches the repository.
 */
export function cognitionIndexRows(domain, state) {
  const rows = [];
  for (const collection of COGNITION_COLLECTIONS[domain] ?? []) {
    for (const item of collectionItems(state?.[collection])) {
      const row = indexRow(domain, collection, item);
      if (row) rows.push(row);
    }
  }
  return rows;
}

/** 从集合条目里取索引字段：字段名在不同集合里有历史差异，按优先级退让。 */
function indexRow(domain, collection, item) {
  if (!item || typeof item !== 'object') return null;
  const id = item.id ?? item.userId ?? item.user_id ?? item.key ?? item.__key ?? item.jobId ?? item.sourceId;
  if (id === undefined || id === null || String(id).trim() === '') return null;
  const chatKey = item.chatKey ?? item.chat_key ?? item.sourceChatKey ?? null;
  const subjectId = item.subjectId ?? item.userId ?? item.subjectUserId ?? item.targetUserId ?? null;
  const createdAt = num(item.createdAt ?? item.created_at ?? item.at ?? item.firstSeenAt ?? item.startedAt);
  const updatedAt = num(item.updatedAt ?? item.updated_at ?? item.at ?? createdAt);
  const version = num(item.version ?? item.revision);
  const status = item.status ?? item.state ?? (item.deleted || item.withdrawn ? 'deleted' : null);
  const refs = {
    chatKey,
    subjectId,
    evidenceIds: Array.isArray(item.evidenceIds) ? item.evidenceIds.slice(0, 64) : undefined,
    counterEvidenceIds: Array.isArray(item.counterEvidenceIds) ? item.counterEvidenceIds.slice(0, 64) : undefined,
    sourceIds: Array.isArray(item.sourceIds) ? item.sourceIds.slice(0, 64) : undefined,
    localIds: Array.isArray(item.localIds) ? item.localIds.slice(0, 64) : undefined,
    localId: item.localId ?? undefined,
    ref: item.ref ?? undefined,
    manifestEntries: Array.isArray(item.manifest?.entries)
      ? item.manifest.entries.slice(0, 64).map(entry => ({ type: entry.type, id: entry.id, chatKey: entry.chatKey }))
      : undefined,
    locator: typeof item.locator === 'string' ? item.locator : undefined,
    supersedesId: item.supersedesId ?? undefined,
    replacementId: item.replacementId ?? undefined,
    episodeIds: Array.isArray(item.episodeIds) ? item.episodeIds.slice(0, 64) : undefined,
    insightIds: Array.isArray(item.insightIds) ? item.insightIds.slice(0, 64) : undefined,
  };
  return {
    domain,
    collection,
    itemId: String(id),
    chatKey: chatKey === null ? null : String(chatKey),
    subjectId: subjectId === null ? null : String(subjectId),
    status: status === null ? null : String(status),
    version,
    createdAt,
    updatedAt,
    refs,
  };
}

export class CognitionRepository {
  #db;
  #historyLimit;
  #now;
  constructor(db, { historyLimit = COGNITION_HISTORY_LIMIT, now = () => Date.now() } = {}) {
    this.#db = db;
    this.#historyLimit = historyLimit;
    this.#now = now;
  }

  get db() { return this.#db; }
  get dbFile() { return this.#db.file; }
  get backend() { return 'sqlite'; }
  get supportsCommittedRead() { return this.#db.nativeTransactionActive !== null; }

  /** 读取文档；不存在返回 null（由调用方决定是否等同空状态）。 */
  getDocument(domain, { committedOnly = false } = {}) {
    if (committedOnly && this.#db.nativeTransactionActive !== false) {
      throw StorageError('UNAVAILABLE', { detail: { reason: 'committed-state-unproven' } });
    }
    const row = this.#db.prepare('select domain, revision, bytes, sha256, state_json, created_at, updated_at, writer from cognition_documents where domain = ?')
      .get(String(domain));
    if (!row) return null;
    return {
      domain: row.domain,
      revision: Number(row.revision),
      bytes: Number(row.bytes),
      sha256: row.sha256,
      state: JSON.parse(row.state_json),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      writer: row.writer,
    };
  }

  /** 只读摘要（状态接口/CLI 用，不解析正文）。 */
  documentSummary(domain) {
    const row = this.#db.prepare('select domain, revision, bytes, sha256, created_at, updated_at, writer from cognition_documents where domain = ?')
      .get(String(domain));
    if (!row) return null;
    const history = this.#db.prepare('select count(*) as c from cognition_document_revisions where domain = ?').get(String(domain));
    return {
      domain: row.domain, revision: Number(row.revision), bytes: Number(row.bytes), sha256: row.sha256,
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), writer: row.writer,
      historyRevisions: Number(history.c),
    };
  }

  /** 所有文档摘要。 */
  listDocuments() {
    return this.#db.prepare('select domain from cognition_documents order by domain').all()
      .map(row => this.documentSummary(row.domain));
  }

  /**
   * 写入文档（单事务）。
   *
   * @param {object} args
   * @param {string} args.domain
   * @param {object} args.state 权威状态（会被整体序列化）
   * @param {number} [args.expectedRevision] 调用方上次读到的 revision；不传表示「首次写入」
   * @param {boolean} [args.requireExisting] 要求文档已存在（导入/写入分离用）
   * @param {string} [args.reason]
   * @param {string} [args.writer]
   * @param {(transaction: import('../db.js').AmadeusDatabase) => void} [args.beforeCommit] 事务内、提交前的权威校验点
   * @param {boolean} [args.rebuildIndex=true]
   */
  putDocument({
    domain, state, expectedRevision = undefined, requireExisting = false, reason = 'update',
    writer = null, beforeCommit = null, rebuildIndex = true,
  }) {
    const key = String(domain);
    if (!key) throw StorageError('INVALID', { detail: { field: 'domain' } });
    let text;
    try { text = JSON.stringify(state); } catch (error) {
      throw StorageError('INVALID', { detail: { field: 'state', reason: String(error?.message ?? error) } });
    }
    if (typeof text !== 'string' || text.length < 2) throw StorageError('INVALID', { detail: { field: 'state' } });
    const revision = extractRevision(state);
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw StorageError('INVALID', { detail: { field: 'state.revision', revision } });
    }
    const digest = sha256(text);
    const bytes = Buffer.byteLength(text);

    return this.#db.txSync(() => {
      const current = this.#db.prepare('select revision, sha256 from cognition_documents where domain = ?').get(key);
      if (expectedRevision !== undefined && expectedRevision !== null) {
        if (!current) {
          throw StorageError('CONFLICT', { detail: { reason: 'document-missing', domain: key, expected: expectedRevision } });
        }
        if (Number(current.revision) !== Number(expectedRevision)) {
          throw StorageError('CONFLICT', {
            detail: { reason: 'revision-mismatch', domain: key, stored: Number(current.revision), expected: Number(expectedRevision) },
          });
        }
      }
      if (requireExisting && !current) {
        throw StorageError('NOT_FOUND', { detail: { reason: 'document-missing', domain: key } });
      }
      // 内容未变化：不追加历史（与配置 Revision 的短路语义一致）。
      if (current && current.sha256 === digest) {
        return { domain: key, revision: Number(current.revision), changed: false, indexRows: 0 };
      }
      if (current && revision < Number(current.revision)) {
        throw StorageError('CONFLICT', {
          detail: { reason: 'revision-regression', domain: key, stored: Number(current.revision), next: revision },
        });
      }
      beforeCommit?.(this.#db);
      const now = this.#now();
      this.#db.prepare(`
        insert into cognition_documents(domain, revision, bytes, sha256, state_json, created_at, updated_at, writer)
        values(?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(domain) do update set
          revision = excluded.revision, bytes = excluded.bytes, sha256 = excluded.sha256,
          state_json = excluded.state_json, updated_at = excluded.updated_at, writer = excluded.writer
      `).run(key, revision, bytes, digest, text, current ? now : now, now, writer);
      const encoded = encodeHistory(text);
      this.#db.prepare(
        'insert or replace into cognition_document_revisions(domain, revision, sha256, bytes, created_at, reason, state_json, state_gzip) values(?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(key, revision, digest, bytes, now, String(reason ?? 'update'), encoded.json, encoded.gzip);
      // 有界历史：只删最旧的，永不删当前。
      this.#db.prepare(`
        delete from cognition_document_revisions
        where domain = ? and revision not in (
          select revision from cognition_document_revisions where domain = ? order by revision desc limit ?
        )
      `).run(key, key, Math.max(1, this.#historyLimit));
      const indexRows = rebuildIndex ? this.#rebuildIndex(key, state) : 0;
      // S6-C 预备：每次文档提交 = 一条审计事件（带版本边），不再只有 lifecycle/备份覆盖。
      auditDocumentWrite(this.#db, {
        domain: key, revision, previousRevision: current ? Number(current.revision) : null,
        writer, reason, sha256: digest, bytes, indexRows,
        collections: collectionCounts(key, state),
        actor: writer ? `writer:${writer}` : 'cognition',
      });
      return { domain: key, revision, changed: true, bytes,
        persistedPayloadBytes: bytes + (encoded.gzip?.length ?? Buffer.byteLength(encoded.json ?? '')),
        sha256: digest, indexRows, at: now };
    });
  }

  /** 历史版本列表（不含正文，避免一次拉出几 MB）。 */
  listRevisions(domain, { limit = 20 } = {}) {
    return this.#db.prepare('select domain, revision, sha256, bytes, created_at, reason from cognition_document_revisions where domain = ? order by revision desc limit ?')
      .all(String(domain), Math.max(1, Math.min(200, Number(limit) || 20)))
      .map(row => ({ domain: row.domain, revision: Number(row.revision), sha256: row.sha256, bytes: Number(row.bytes), createdAt: Number(row.created_at), reason: row.reason }));
  }

  getRevision(domain, revision) {
    const row = this.#db.prepare('select * from cognition_document_revisions where domain = ? and revision = ?')
      .get(String(domain), Number(revision));
    if (!row) return null;
    return {
      domain: row.domain, revision: Number(row.revision), sha256: row.sha256, bytes: Number(row.bytes),
      createdAt: Number(row.created_at), reason: row.reason, state: decodeHistory(row),
      compressed: Boolean(row.state_gzip),
    };
  }

  /**
   * 把旧的明文历史行批量转成 gzip（v2 迁移只加列，不搬数据）。
   * 幂等：只处理 `state_json is not null and state_gzip is null` 的行。
   */
  compressHistory({ batchSize = 20, limit = null, now = () => Date.now() } = {}) {
    const maxRows = limit === null ? null : Math.max(0, Number(limit));
    const batch = Math.max(1, Math.min(200, Number(batchSize) || 20));
    let scanned = 0, compressed = 0, bytesBefore = 0, bytesAfter = 0, remaining = null;
    const statement = this.#db.prepare(`
      select rowid as rid, domain, revision, length(state_json) as raw_bytes, state_json
      from cognition_document_revisions
      where state_json is not null and state_gzip is null
      order by domain asc, revision asc
      limit ?
    `);
    const update = this.#db.prepare('update cognition_document_revisions set state_json = null, state_gzip = ? where rowid = ?');
    for (;;) {
      const take = maxRows === null ? batch : Math.min(batch, maxRows - scanned);
      if (take <= 0) break;
      const rows = statement.all(take);
      if (!rows.length) break;
      this.#db.txSync(() => {
        for (const row of rows) {
          const buffer = Buffer.from(String(row.state_json), 'utf8');
          const gzip = zlib.gzipSync(buffer, { level: 6 });
          update.run(gzip, row.rid);
          scanned += 1;
          bytesBefore += buffer.length;
          bytesAfter += gzip.length;
          if (buffer.length >= HISTORY_COMPRESS_MIN_BYTES) compressed += 1;
        }
      });
      if (rows.length < take) break;
    }
    remaining = Number(this.#db.prepare(`
      select count(*) as c from cognition_document_revisions where state_json is not null and state_gzip is null
    `).get().c);
    return {
      scanned, compressed, bytesBefore, bytesAfter,
      savedBytes: bytesBefore - bytesAfter,
      ratio: bytesAfter > 0 ? Number((bytesBefore / bytesAfter).toFixed(2)) : null,
      remainingPlainRows: remaining,
      at: now(),
    };
  }

  /** 历史行存储统计（容量证据/诊断）。 */
  historyStats() {
    const row = this.#db.prepare(`
      select count(*) as total,
             sum(case when state_gzip is not null then 1 else 0 end) as gz,
             sum(coalesce(length(state_gzip), 0)) as gz_bytes,
             sum(coalesce(length(state_json), 0)) as plain_bytes,
             sum(case when state_json is not null then 1 else 0 end) as plain
      from cognition_document_revisions
    `).get();
    return {
      total: Number(row.total ?? 0),
      compressed: Number(row.gz ?? 0),
      plain: Number(row.plain ?? 0),
      gzipBytes: Number(row.gz_bytes ?? 0),
      plainBytes: Number(row.plain_bytes ?? 0),
    };
  }

  /**
   * 按保留上限裁剪历史行（只删最旧，永不删当前文档）。
   *
   * 与 putDocument 内的自动裁剪同一语义；供容量维护 CLI 使用，
   * 不必为了触发一次裁剪先写一整版文档。返回裁剪前后统计与实际释放字节。
   */
  pruneHistory({ keep = this.#historyLimit, domains = null } = {}) {
    const limit = Math.max(1, Math.min(1000, Number(keep) || this.#historyLimit));
    const names = Array.isArray(domains) && domains.length
      ? domains.map(String)
      : this.#db.prepare('select distinct domain from cognition_document_revisions order by domain').all()
        .map(row => String(row.domain));
    const before = this.historyStats();
    const perDomain = [];
    let deleted = 0;
    let freedBytes = 0;
    this.#db.txSync(() => {
      for (const domain of names) {
        const doomed = this.#db.prepare(`
          select count(*) as rows,
                 coalesce(sum(coalesce(length(state_gzip), length(state_json))), 0) as bytes
          from cognition_document_revisions
          where domain = ? and revision not in (
            select revision from cognition_document_revisions where domain = ? order by revision desc limit ?
          )
        `).get(domain, domain, limit);
        const rows = Number(doomed?.rows ?? 0);
        const bytes = Number(doomed?.bytes ?? 0);
        if (rows > 0) {
          this.#db.prepare(`
            delete from cognition_document_revisions
            where domain = ? and revision not in (
              select revision from cognition_document_revisions where domain = ? order by revision desc limit ?
            )
          `).run(domain, domain, limit);
        }
        deleted += rows;
        freedBytes += bytes;
        perDomain.push({ domain, deleted: rows, freedBytes: bytes });
      }
    });
    return { keep: limit, before, after: this.historyStats(), deleted, freedBytes, domains: perDomain };
  }

  /** 从文档重建索引（事务内）。返回写入的索引行数。 */
  #rebuildIndex(domain, state) {
    this.#db.prepare('delete from cognition_index where domain = ?').run(domain);
    let rows = 0;
    const statement = this.#db.prepare(`
      insert or replace into cognition_index(domain, collection, item_id, chat_key, subject_id, status, version, created_at, updated_at, refs_json)
      values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of cognitionIndexRows(domain, state)) {
      statement.run(row.domain, row.collection, row.itemId, row.chatKey, row.subjectId, row.status, row.version,
        row.createdAt, row.updatedAt, JSON.stringify(row.refs));
      rows += 1;
    }
    return rows;
  }

  /** 独立重建（CLI / S5 维护用）；不需要先写文档。 */
  rebuildDocumentIndex(domain, state = undefined) {
    const key = String(domain);
    const source = state ?? this.getDocument(key)?.state;
    if (!source) throw StorageError('NOT_FOUND', { detail: { reason: 'document-missing', domain: key } });
    return this.#db.txSync(() => {
      const rows = this.#rebuildIndex(key, source);
      const revision = this.getDocument(key)?.revision ?? null;
      auditDocumentWrite(this.#db, {
        domain: key, revision, previousRevision: revision, reason: 'index-rebuild',
        indexRows: rows, collections: collectionCounts(key, source),
      });
      return rows;
    });
  }

  /** 索引查询（UI/生命周期用；不是权威）。 */
  queryIndex({ domain = null, collection = null, chatKey = null, status = null, since = null, limit = 200 } = {}) {
    const clauses = [];
    const params = [];
    if (domain) { clauses.push('domain = ?'); params.push(String(domain)); }
    if (collection) { clauses.push('collection = ?'); params.push(String(collection)); }
    if (chatKey) { clauses.push('chat_key = ?'); params.push(String(chatKey)); }
    if (status) { clauses.push('status = ?'); params.push(String(status)); }
    if (since !== null) { clauses.push('updated_at >= ?'); params.push(Number(since)); }
    const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
    return this.#db.prepare(`select domain, collection, item_id, chat_key, subject_id, status, version, created_at, updated_at, refs_json from cognition_index ${where} order by updated_at desc limit ?`)
      .all(...params, Math.max(1, Math.min(5000, Number(limit) || 200)))
      .map(row => ({
        domain: row.domain, collection: row.collection, itemId: row.item_id, chatKey: row.chat_key,
        subjectId: row.subject_id, status: row.status, version: Number.isFinite(Number(row.version)) ? Number(row.version) : null,
        createdAt: row.created_at === null ? null : Number(row.created_at),
        updatedAt: row.updated_at === null ? null : Number(row.updated_at),
        refs: row.refs_json ? JSON.parse(row.refs_json) : null,
      }));
  }

  /** 索引统计：每个集合多少行、多少有 chatKey、多少条目带引用。 */
  indexStats() {
    const rows = this.#db.prepare('select domain, collection, count(*) as c from cognition_index group by domain, collection order by domain, collection').all();
    const out = {};
    for (const row of rows) {
      out[row.domain] = out[row.domain] ?? { collections: {}, total: 0 };
      out[row.domain].collections[row.collection] = Number(row.c);
      out[row.domain].total += Number(row.c);
    }
    return out;
  }

  /** 索引行数（诊断用）。 */
  indexCount(domain = null) {
    const row = domain
      ? this.#db.prepare('select count(*) as c from cognition_index where domain = ?').get(String(domain))
      : this.#db.prepare('select count(*) as c from cognition_index').get();
    return Number(row.c);
  }

  /** 索引是否与文档一致（重建后应完全相等；用于「可重建性校验」）。 */
  indexMatchesDocument(domain) {
    const document = this.getDocument(domain);
    if (!document) return { matches: false, reason: 'document-missing' };
    const expected = new Map();
    for (const collection of COGNITION_COLLECTIONS[domain] ?? []) {
      const items = collectionItems(document.state?.[collection]);
      for (const item of items) {
        const row = indexRow(domain, collection, item);
        if (row) expected.set(`${collection}\u0000${row.itemId}`, row);
      }
    }
    const actual = new Map();
    for (const row of this.queryIndex({ domain, limit: 5000 })) {
      actual.set(`${row.collection}\u0000${row.itemId}`, row);
    }
    const missing = [...expected.keys()].filter(key => !actual.has(key));
    const extra = [...actual.keys()].filter(key => !expected.has(key));
    return { matches: missing.length === 0 && extra.length === 0, expected: expected.size, actual: actual.size, missing: missing.slice(0, 20), extra: extra.slice(0, 20) };
  }

  /** 文档内部计数（对账用：不依赖索引）。 */
  stateCounts(domain) {
    const document = this.getDocument(domain);
    if (!document) return null;
    const counts = {};
    for (const [key, value] of Object.entries(document.state ?? {})) {
      if (Array.isArray(value)) counts[key] = value.length;
    }
    return { revision: document.revision, bytes: document.bytes, counts };
  }

  deleteDocument(domain, { reason = 'delete', expectedRevision = undefined } = {}) {
    const key = String(domain);
    return this.#db.txSync(() => {
      const current = this.#db.prepare('select revision from cognition_documents where domain = ?').get(key);
      if (!current) return { deleted: false };
      if (expectedRevision !== undefined && Number(current.revision) !== Number(expectedRevision)) {
        throw StorageError('CONFLICT', { detail: { reason: 'revision-mismatch', domain: key, stored: Number(current.revision), expected: Number(expectedRevision) } });
      }
      const now = this.#now();
      this.#db.prepare('delete from cognition_documents where domain = ?').run(key);
      this.#db.prepare('delete from cognition_index where domain = ?').run(key);
      this.#db.prepare(
        'insert or replace into cognition_document_revisions(domain, revision, sha256, bytes, created_at, reason, state_json) values(?, ?, ?, ?, ?, ?, ?)',
      ).run(key, Number(current.revision), 'deleted', 0, now, String(reason), '{}');
      auditDocumentWrite(this.#db, {
        domain: key, revision: Number(current.revision), previousRevision: Number(current.revision),
        reason, deleted: true, collections: {},
      });
      return { deleted: true, revision: Number(current.revision) };
    });
  }

  /** 审计：索引引用的目标是否需要（S5 用；这里只提供基础分组）。 */
  referenceGroups(domain) {
    const rows = this.queryIndex({ domain, limit: 5000 });
    const groups = new Map();
    for (const row of rows) {
      if (!row.refs) continue;
      for (const [kind, value] of Object.entries(row.refs)) {
        if (value === undefined || value === null) continue;
        const list = Array.isArray(value) ? value : [value];
        for (const item of list) {
          const target = typeof item === 'object' ? item.id : item;
          if (target === undefined || target === null) continue;
          const key = `${kind}\u0000${String(target)}`;
          if (!groups.has(key)) groups.set(key, { kind, target: String(target), sources: [] });
          groups.get(key).sources.push({ domain: row.domain, collection: row.collection, itemId: row.itemId });
        }
      }
    }
    return [...groups.values()];
  }
}

/** growth 用 `revision`，profiles 用 `version`；两者都映射到文档 revision。 */
export function extractRevision(state) {
  const raw = state?.revision ?? state?.version;
  return Number(raw);
}
