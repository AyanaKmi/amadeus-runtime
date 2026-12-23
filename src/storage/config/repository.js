// ConfigRepository：config_current / config_revisions 的唯一 SQL 入口（S3b-C）。
//
// 事务边界（C3）：
//   BEGIN IMMEDIATE
//     SELECT config_current（含 revision / seq / production_version）
//     CAS：revision 与 production_version 都必须匹配
//     INSERT config_revisions（seq = current.seq + 1, parent = current.revision）
//     UPDATE config_current ... WHERE config_id='default' AND revision=?
//   COMMIT
//
// 任何一步失败都回滚：Current 不会指向未提交的 Revision，也不会出现
// “Revision 写了但 Current 没动”或反之。已提交的 Revision 行只追加、不更新。

import { createHash } from 'node:crypto';
import { StorageError, wrapSqliteError, isStorageError } from '../errors.js';
import { CONFIG_ID, CONFIG_SCHEMA_VERSION, SECRET_POLICY } from './schema.js';
import { auditInTx } from '../lineage/runtime.js';

function digestOf(redacted, secrets) {
  // 只用脱敏内容 + 敏感摘要算追溯指纹；不含明文。
  return createHash('sha256').update(JSON.stringify({ redacted: redacted ?? {}, secrets: secrets ?? {} })).digest('hex');
}

function parseJson(text) {
  if (text === null || text === undefined) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function rowToCurrent(row) {
  if (!row) return null;
  return {
    configId: row.config_id,
    revision: row.revision,
    seq: Number(row.seq),
    parentRevision: row.parent_revision ?? null,
    productionVersion: row.production_version,
    schemaVersion: Number(row.schema_version),
    config: parseJson(row.effective_json),
    raw: row.effective_json,
    secretSalt: row.secret_salt,
    secretPaths: parseJson(row.secret_paths_json),
    payloadBytes: Number(row.payload_bytes),
    origin: row.origin,
    source: row.source,
    updatedAt: Number(row.updated_at),
  };
}

function rowToRevision(row) {
  return {
    revId: row.rev_id,
    seq: Number(row.seq),
    parentRevId: row.parent_rev_id ?? null,
    productionVersion: row.production_version,
    schemaVersion: Number(row.schema_version),
    config: parseJson(row.effective_json),
    secrets: parseJson(row.secrets_json),
    secretPolicy: row.secret_policy,
    digest: row.digest,
    origin: row.origin,
    source: row.source,
    createdAt: Number(row.created_at),
  };
}

function configError(code, detail = {}) {
  return StorageError(code, { detail });
}

export class ConfigRepository {
  #db;

  /**
   * @param {import('../db.js').AmadeusDatabase} db
   */
  constructor(db) {
    if (!db) throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'db' } });
    this.#db = db;
    this.writeFailures = 0;
    this.lastError = null;
  }

  get backend() { return 'sqlite'; }
  get dbFile() { return this.#db.file; }
  get db() { return this.#db; }
  schemaVersion() { return CONFIG_SCHEMA_VERSION; }

  #fail(error, phase) {
    if (isStorageError(error)) throw error;      // 业务/契约错误：不记为存储写失败
    const wrapped = wrapSqliteError(error, { detail: { repository: 'config', phase } });
    this.writeFailures += 1;
    this.lastError = { phase, at: Date.now(), message: String(wrapped?.message ?? wrapped), code: wrapped?.code ?? null };
    throw wrapped;
  }

  // ── 读取（同步；单连接单语句） ─────────────────────────────────────

  readCurrentRow(transaction = this.#db) {
    try { return rowToCurrent(transaction.prepare('select * from config_current where config_id = ?').get(CONFIG_ID)); }
    catch (error) { this.#fail(error, 'readCurrent'); }
  }

  getCurrent() { return this.readCurrentRow(); }

  hasCurrent() { return Boolean(this.readCurrentRow()); }

  countRevisions() {
    return Number(this.#db.prepare('select count(*) as c from config_revisions').get().c) || 0;
  }

  getRevision(revId) {
    const row = this.#db.prepare('select * from config_revisions where rev_id = ?').get(String(revId));
    return row ? rowToRevision(row) : null;
  }

  getRevisionBySeq(seq) {
    const row = this.#db.prepare('select * from config_revisions where seq = ?').get(Number(seq));
    return row ? rowToRevision(row) : null;
  }

  listRevisions({ limit = 20, beforeSeq = null } = {}) {
    const size = Math.max(1, Math.min(200, Number(limit) || 20));
    const rows = beforeSeq == null
      ? this.#db.prepare('select * from config_revisions order by seq desc limit ?').all(size)
      : this.#db.prepare('select * from config_revisions where seq < ? order by seq desc limit ?').all(Number(beforeSeq), size);
    return rows.map(rowToRevision);
  }

  /** 最近一次提交的内容版本与 revision（诊断/对账用，不返回配置正文）。 */
  headSummary() {
    const row = this.#db.prepare(
      'select revision, seq, production_version, updated_at, origin, source from config_current where config_id = ?',
    ).get(CONFIG_ID);
    if (!row) return null;
    return { revision: row.revision, seq: Number(row.seq), productionVersion: row.production_version,
      updatedAt: Number(row.updated_at), origin: row.origin, source: row.source, revisions: this.countRevisions() };
  }

  // ── 写入 ──────────────────────────────────────────────────────────

  /**
   * 首次建立权威（显式导入或默认值 bootstrap）。已存在 → CONFIG_EXISTS，不覆盖。
   */
  async bootstrap(payload) {
    try { return await this.#db.tx(() => this.#bootstrapInTx(payload)); }
    catch (error) { throw this.#fail(error, 'bootstrap'); }
  }

  /** 同步首次建立权威（应用启动时的全新数据目录安全默认配置）。 */
  bootstrapSync(payload) {
    try { return this.#db.txSync(() => this.#bootstrapInTx(payload)); }
    catch (error) { throw this.#fail(error, 'bootstrapSync'); }
  }

  #bootstrapInTx({ config, productionVersion, revision, salt, redacted, secrets, secretPaths, origin = 'IMPORT', source = 'bootstrap-import', now = Date.now() }) {
    const existing = this.#db.prepare('select revision from config_current where config_id = ?').get(CONFIG_ID);
    if (existing) throw configError('CONFLICT', { reason: 'config-exists', revision: existing.revision });
    const payload = JSON.stringify(config);
    this.#db.prepare(
      `insert into config_current(config_id, revision, seq, parent_revision, production_version, schema_version,
         effective_json, secret_salt, secret_paths_json, payload_bytes, origin, source, updated_at)
       values(?, ?, 1, null, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(CONFIG_ID, revision, productionVersion, CONFIG_SCHEMA_VERSION, payload, salt,
      JSON.stringify(secretPaths ?? []), Buffer.byteLength(payload, 'utf8'), origin, source, now);
    this.#db.prepare(
      `insert into config_revisions(rev_id, seq, parent_rev_id, production_version, schema_version,
         effective_json, secrets_json, secret_policy, digest, origin, source, created_at)
       values(?, 1, null, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(revision, productionVersion, CONFIG_SCHEMA_VERSION, JSON.stringify(redacted ?? {}),
      JSON.stringify(secrets ?? {}), SECRET_POLICY, digestOf(redacted, secrets), origin, source, now);
    auditInTx(this.#db, {
      operation: 'MIGRATE', domain: 'config', objectType: 'revision', objectId: String(revision),
      objects: [{ uid: `config:revision:${revision}`, role: 'target' }],
      purpose: 'config-bootstrap', target: 'sqlite:config_current', result: 'ok',
      contentHash: digestOf(redacted, secrets), evidence: `sqlite:config_revisions/${revision}`,
      detail: { productionVersion, origin, source, secretPaths: (secretPaths ?? []).length, redacted: true },
      dedupeKey: `config:bootstrap:${revision}`, at: now,
    });
    return { revision, seq: 1, productionVersion, created: true };
  }

  /**
   * 原子提交：CAS + 追加 Revision + 更新 Current。
   * @returns {Promise<{revision:string, seq:number, productionVersion:string}>}
   */
  async commit(payload) {
    try {
      return await this.#db.tx(() => this.#commitInTx(payload));
    } catch (error) { throw this.#fail(error, 'commit'); }
  }

  /**
   * 同步提交：配置状态机（ProductionConfigState.transact）必须保持同步契约。
   * 单连接 + 独立写队列，txSync 只在有异步写排队时抛 STORAGE_BUSY（显式失败）。
   */
  commitSync(payload) {
    try {
      return this.#db.txSync(() => this.#commitInTx(payload));
    } catch (error) { throw this.#fail(error, 'commitSync'); }
  }

  #commitInTx({
    config, productionVersion, revision, salt, redacted, secrets, secretPaths,
    expectedRevision = undefined, expectedProductionVersion = undefined,
    origin = 'SQLITE', source = 'update', now = Date.now(), beforeWrite = null,
  }) {
    const row = this.#db.prepare('select * from config_current where config_id = ?').get(CONFIG_ID);
    if (!row) throw configError('NOT_FOUND', { reason: 'config-current-missing' });
    if (expectedRevision !== undefined && expectedRevision !== row.revision) {
      throw configError('CONFLICT', { reason: 'revision-mismatch', stored: row.revision, expected: expectedRevision });
    }
    if (expectedProductionVersion !== undefined && expectedProductionVersion !== row.production_version) {
      throw configError('CONFLICT', { reason: 'production-version-mismatch', stored: row.production_version, expected: expectedProductionVersion });
    }
    // 守卫在事务内、写入之前运行：它看到的正是即将被替换的当前行。
    if (typeof beforeWrite === 'function') beforeWrite(row.revision);
    const seq = Number(row.seq) + 1;
    const payload = JSON.stringify(config);
    this.#db.prepare(
      `insert into config_revisions(rev_id, seq, parent_rev_id, production_version, schema_version,
         effective_json, secrets_json, secret_policy, digest, origin, source, created_at)
       values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(revision, seq, row.revision, productionVersion, CONFIG_SCHEMA_VERSION, JSON.stringify(redacted ?? {}),
      JSON.stringify(secrets ?? {}), SECRET_POLICY, digestOf(redacted, secrets), origin, source, now);
    const changes = Number(this.#db.prepare(
      `update config_current set revision = ?, seq = ?, parent_revision = ?, production_version = ?,
         schema_version = ?, effective_json = ?, secret_salt = ?, secret_paths_json = ?, payload_bytes = ?,
         origin = ?, source = ?, updated_at = ?
       where config_id = ? and revision = ?`,
    ).run(revision, seq, row.revision, productionVersion, CONFIG_SCHEMA_VERSION, payload, salt,
      JSON.stringify(secretPaths ?? []), Buffer.byteLength(payload, 'utf8'), origin, source, now,
      CONFIG_ID, row.revision).changes) || 0;
    if (!changes) throw configError('CONFLICT', { reason: 'revision-mismatch', stored: row.revision });
    auditInTx(this.#db, {
      operation: 'UPDATE', domain: 'config', objectType: 'revision', objectId: String(revision),
      objects: [
        { uid: `config:revision:${row.revision}`, role: 'source' },
        { uid: `config:revision:${revision}`, role: 'target' },
      ],
      purpose: 'config-revision-commit', target: 'sqlite:config_current', result: 'ok',
      contentHash: digestOf(redacted, secrets), evidence: `sqlite:config_revisions/${revision}`,
      bytesDelta: Buffer.byteLength(payload, 'utf8') - Number(row.payload_bytes ?? 0) || null,
      detail: {
        seq, parentRevision: row.revision, productionVersion, origin, source,
        payloadBytes: Buffer.byteLength(payload, 'utf8'), secrets: Object.keys(secrets ?? {}).length, redacted: true,
      },
      dedupeKey: `config:commit:${revision}`, at: now,
    });
    return { revision, seq, productionVersion, parentRevision: row.revision };
  }

  /** 数据完整性检查：Current 必须指向存在的 Revision，seq/revision 必须自洽。 */
  integrityReport() {
    const current = this.#db.prepare('select revision, seq from config_current where config_id = ?').get(CONFIG_ID);
    const head = this.#db.prepare('select rev_id, seq from config_revisions order by seq desc limit 1').get();
    const count = this.countRevisions();
    const problems = [];
    if (current && !this.#db.prepare('select 1 as ok from config_revisions where rev_id = ?').get(current.revision)) {
      problems.push({ code: 'current-points-to-missing-revision', revision: current.revision });
    }
    if (current && head && Number(head.seq) < Number(current.seq)) problems.push({ code: 'revision-seq-behind-current' });
    if (current && Number(current.seq) !== count) problems.push({ code: 'seq-count-mismatch', seq: Number(current.seq), count });
    if (head && current && head.rev_id !== current.revision) problems.push({ code: 'head-not-current', head: head.rev_id, current: current.revision });
    return { ok: problems.length === 0, problems, revisions: count, currentSeq: current ? Number(current.seq) : null };
  }

}

