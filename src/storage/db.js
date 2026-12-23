// 数据库连接与初始化：PRAGMA、WAL、生命周期、位置安全检查。
//
// 所有业务代码不得直接 `import 'node:sqlite'`，也不得自己 new 连接；
// 连接由本模块创建，SQL 只在 src/storage/** 内出现。

import fs from 'node:fs';
import path from 'node:path';
import * as adapter from './adapter.js';
import { StorageError, wrapSqliteError, classifySqliteError } from './errors.js';
import { TransactionManager } from './transaction.js';
import { noteDatabaseOpened, noteDatabaseClosed } from './counters.js';
import { SCHEMA_BASELINE, SCHEMA_BASELINE_META_KEY } from './baseline-identity.js';

/** 连接级 PRAGMA（storage-target-architecture §1.1 / sqlite-schema-design §1.1）。 */
export const PRAGMAS = Object.freeze({
  journalMode: 'WAL',
  synchronous: 'FULL',
  foreignKeys: true,
  busyTimeoutMs: 5000,
  tempStore: 'MEMORY',
  walAutocheckpoint: 1000,
  journalSizeLimit: 67108864,
  autoVacuum: 'INCREMENTAL',
  /** 库布局版本，写入 PRAGMA user_version 作为守卫（不承载领域版本）。 */
  layoutVersion: 1,
});

const CLOUD_SYNC_SEGMENT = /(^|[\\/])(onedrive|dropbox|nutstore|坚果云|googledrive|google drive|iclouddrive|icloud drive|box sync|baidunetdisk|百度网盘)([\\/]|$)/i;
const CLOUD_ENV_VARS = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial', 'Dropbox', 'Nutstore'];

/**
 * 判断数据库目录是否安全（WAL 依赖 -shm 共享内存，云同步/网络盘会损坏库）。
 *
 * 返回 kind 只是「已知证据」的结论；`unknown` 表示没有识别出风险特征，
 * 不等于已经证明安全（mapped network drive 无法用 Node 标准库识别）。
 */
export function inspectStorageLocation(directory) {
  const dir = path.resolve(String(directory ?? ''));
  const reasons = [];
  const evidence = [];

  if (/^\\\\/.test(dir) || /^\/\//.test(dir)) {
    reasons.push('unc-path');
    evidence.push(dir);
  }
  const cloudMatch = dir.match(CLOUD_SYNC_SEGMENT);
  if (cloudMatch) {
    reasons.push('cloud-sync-directory');
    evidence.push(cloudMatch[2]);
  }
  for (const name of CLOUD_ENV_VARS) {
    const root = process.env[name];
    if (root && root.trim()) {
      const normalized = path.resolve(root);
      if (dir === normalized || dir.startsWith(normalized.endsWith(path.sep) ? normalized : normalized + path.sep)) {
        reasons.push(`cloud-sync-env:${name}`);
        evidence.push(normalized);
      }
    }
  }

  const safe = reasons.length === 0;
  return {
    directory: dir,
    safe,
    kind: safe ? 'unknown-safe' : (reasons.some(r => r.startsWith('cloud-sync')) ? 'cloud-sync' : 'network'),
    reasons,
    evidence,
    confidence: safe ? 'not-detected' : 'detected',
  };
}

function fileExists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** 打开前的只读试探：能解析 schema 才算「文件可读」。 */
/**
 * 打开前的只读身份校验：旧基线库、非本项目库、未来基线库在打开写连接前拒绝，
 * 避免 PRAGMA/clean_shutdown 等初始化写入改写原文件。
 */
function preflightExistingFile(file) {
  let handle = null;
  try {
    handle = adapter.openHandle(file, { readOnly: true, timeout: 0 });
    const tableRows = handle.prepare(
      "select name from sqlite_master where type='table' and name not like 'sqlite_%'",
    ).all().map(row => String(row.name));
    const hasMigrations = tableRows.includes('schema_migrations');
    if (!hasMigrations) {
      const foreign = tableRows.filter(name => name !== 'sqlite_sequence');
      if (foreign.length > 0) {
        throw StorageError('STORAGE_SCHEMA_UNKNOWN', {
          detail: { reason: 'non-project database', tables: foreign.slice(0, 12) },
        });
      }
      return;
    }
    const applied = handle.prepare('select component, version from schema_migrations').all();
    if (applied.length === 0) return;
    let marker = null;
    if (tableRows.includes('db_meta')) {
      const row = handle.prepare('select value from db_meta where key = ?').get(SCHEMA_BASELINE_META_KEY);
      marker = row ? String(row.value) : null;
    }
    if (marker === null) {
      const maxVersion = Math.max(...applied.map(row => Number(row.version) || 0));
      if (maxVersion > 1) {
        throw StorageError('STORAGE_LEGACY_SCHEMA', {
          detail: {
            reason: 'pre-baseline database',
            components: [...new Set(applied.map(row => String(row.component)))].slice(0, 20),
            maxVersion,
            hint: '旧基线数据库拒绝自动改写；请使用全新数据目录与一次性选择性导入',
          },
        });
      }
      return;
    }
    if (marker !== SCHEMA_BASELINE) {
      throw StorageError('STORAGE_SCHEMA_TOO_NEW', {
        detail: { reason: 'unknown or newer schema baseline', baseline: marker, supported: SCHEMA_BASELINE },
      });
    }
  } catch (error) {
    if (error?.code === 'STORAGE_LEGACY_SCHEMA' || error?.code === 'STORAGE_SCHEMA_TOO_NEW' || error?.code === 'STORAGE_SCHEMA_UNKNOWN') throw error;
    throw wrapSqliteError(error, { detail: { file, phase: 'preflight' } });
  } finally {
    try { handle?.close(); } catch { /* 试探句柄 */ }
  }
}

function probeExistingFile(file) {
  let handle = null;
  try {
    handle = adapter.openHandle(file, { readOnly: true, timeout: 0 });
    handle.prepare('pragma schema_version').get();
  } catch (error) {
    throw wrapSqliteError(error, { detail: { file, phase: 'probe' } });
  } finally {
    try { handle?.close(); } catch { /* 试探句柄 */ }
  }
}

/**
 * 打开数据库。
 *
 * @param {object} options
 * @param {string} options.file 数据库文件（相对路径按 cwd 解析）
 * @param {boolean} [options.readOnly]
 * @param {boolean} [options.create=true] 文件不存在时是否允许创建
 * @param {number} [options.busyTimeoutMs]
 * @param {string} [options.dataDir] 用于位置安全判断的目录，默认取 file 所在目录
 * @param {boolean} [options.allowUnsafeLocation=false] 显式放行不安全目录（需调用方自己承担风险）
 * @param {number} [options.queueLimit=128]
 */
export function openDatabase({
  file,
  readOnly = false,
  create = true,
  busyTimeoutMs = PRAGMAS.busyTimeoutMs,
  dataDir = null,
  allowUnsafeLocation = false,
  queueLimit = 128,
} = {}) {
  if (!file || typeof file !== 'string') {
    throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'file' } });
  }
  const resolved = path.resolve(file);

  const runtime = adapter.runtimeInfo();
  if (!runtime.supported) {
    throw StorageError('STORAGE_RUNTIME_UNSUPPORTED', {
      detail: { runtime: `node ${runtime.nodeVersion}`, reason: runtime.error },
    });
  }

  const location = inspectStorageLocation(dataDir ?? path.dirname(resolved));
  if (!location.safe && !allowUnsafeLocation) {
    throw StorageError('STORAGE_UNSAFE_LOCATION', {
      detail: {
        directory: location.directory,
        kind: location.kind,
        reasons: location.reasons,
        hint: 'WAL 依赖 -shm 共享内存，云同步/网络盘会静默损坏数据库；请换本地磁盘或显式 allowUnsafeLocation',
      },
    });
  }

  const existed = fileExists(resolved);
  if (!existed) {
    if (!create) {
      throw StorageError('STORAGE_CANNOT_OPEN', { detail: { file: resolved, reason: 'file does not exist' } });
    }
    if (readOnly) {
      throw StorageError('STORAGE_CANNOT_OPEN', { detail: { file: resolved, reason: 'readOnly open requires an existing file' } });
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  } else {
    // 0 字节文件会被 SQLite 当成合法空库；若不拦，迁移会「重建」一套空 schema 覆盖原数据。
    if (fs.statSync(resolved).size === 0) {
      throw StorageError('STORAGE_CORRUPT', {
        detail: {
          file: resolved,
          reason: 'zero-byte database file',
          hint: '文件被截断或只是占位；拒绝用空 schema 覆盖，请人工确认或从备份恢复',
        },
      });
    }
    probeExistingFile(resolved);
    if (!readOnly) preflightExistingFile(resolved);
  }

  let handle;
  try {
    handle = adapter.openHandle(resolved, { readOnly, timeout: busyTimeoutMs });
  } catch (error) {
    throw wrapSqliteError(error, { detail: { file: resolved, phase: 'open' } });
  }

  const db = new AmadeusDatabase({ handle, file: resolved, readOnly, existed, location, queueLimit, busyTimeoutMs });
  noteDatabaseOpened();
  try {
    db._initialize();
  } catch (error) {
    db._dispose();
    throw error;
  }
  return db;
}

// Process-local open writable connections per database file. clean_shutdown in
// db_meta is shared by all connections/processes: only the last local writable
// connection closing cleanly marks the database clean. A second local open while
// another connection is alive must not misread the live 0 flag as a crash.
const LOCAL_CONNECTIONS = new Map();
const connectionKey = file => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
function registerConnection(file, token, instance) {
  const key = connectionKey(file);
  let map = LOCAL_CONNECTIONS.get(key);
  if (!map) { map = new Map(); LOCAL_CONNECTIONS.set(key, map); }
  map.set(token, instance);
}
function unregisterConnection(file, token) {
  const key = connectionKey(file);
  const map = LOCAL_CONNECTIONS.get(key);
  if (!map) return 0;
  map.delete(token);
  if (map.size === 0) LOCAL_CONNECTIONS.delete(key);
  return map.size;
}
function peerConnectionCount(file, token) {
  const map = LOCAL_CONNECTIONS.get(connectionKey(file));
  if (!map) return 0;
  let count = 0;
  for (const item of map.keys()) if (item !== token) count += 1;
  return count;
}
function peerInstances(file, token) {
  const map = LOCAL_CONNECTIONS.get(connectionKey(file));
  if (!map) return [];
  const peers = [];
  for (const [key, instance] of map) if (key !== token) peers.push(instance);
  return peers;
}

export class AmadeusDatabase {
  #handle;
  #file;
  #readOnly;
  #tx;
  #statements = new Map();
  #state = 'open';
  #sqliteVersion;
  #warnings = [];
  #location;
  #fresh;
  #busyTimeout = PRAGMAS.busyTimeoutMs;
  #openedUncleanly = false;
  #connectionToken = null;

  constructor({ handle, file, readOnly, existed, location, queueLimit, busyTimeoutMs }) {
    this.#handle = handle;
    this.#file = file;
    this.#readOnly = readOnly;
    this.#location = location;
    this.#fresh = !existed;
    this.#busyTimeout = busyTimeoutMs ?? PRAGMAS.busyTimeoutMs;
    this.#tx = new TransactionManager(this, { queueLimit });
    if (!readOnly) {
      this.#connectionToken = Symbol(file);
      registerConnection(file, this.#connectionToken, this);
    }
  }

  get file() { return this.#file; }
  get readOnly() { return this.#readOnly; }
  get state() { return this.#state; }
  get isOpen() { return this.#state === 'open' && adapter.isHandleOpen(this.#handle); }
  get sqliteVersion() { return this.#sqliteVersion; }
  get warnings() { return [...this.#warnings]; }
  get location() { return this.#location; }
  get fresh() { return this.#fresh; }
  get inTransaction() { return this.#tx.inTransaction; }
  get nativeTransactionActive() {
    const active = this.#handle?.isTransaction;
    return typeof active === 'boolean' ? active : null;
  }
  get queueDepth() { return this.#tx.queue.depth; }
  get openedUncleanly() { return this.#openedUncleanly; }

  /** 基础设施内部与存储层使用；业务代码不得调用。 */
  exec(sql) {
    this.#assertOpen();
    try {
      this.#handle.exec(sql);
    } catch (error) {
      throw wrapSqliteError(error, { detail: { sql: String(sql).slice(0, 200) } });
    }
  }

  /** 预编译语句（带容量上限的缓存）。 */
  prepare(sql) {
    this.#assertOpen();
    const key = String(sql);
    const cached = this.#statements.get(key);
    if (cached) return cached;
    let statement;
    try {
      statement = adapter.prepare(this.#handle, key);
    } catch (error) {
      throw wrapSqliteError(error, { detail: { sql: key.slice(0, 200) } });
    }
    if (this.#statements.size >= 200) this.#statements.clear();
    const wrapper = {
      run: (...params) => statement.run(...params),
      get: (...params) => statement.get(...params),
      all: (...params) => statement.all(...params),
      iterate: (...params) => statement.iterate(...params),
    };
    this.#statements.set(key, wrapper);
    return wrapper;
  }

  tx(fn) { return this.#tx.write(fn); }
  savepoint(name, fn) { return this.#tx.savepoint(name, fn); }
  read(fn) { return this.#tx.read(fn); }

  /**
   * 同步事务：给同步业务 API 用（S2-A Reminder）。
   * 队列忙碌时抛 STORAGE_BUSY；嵌套语义与 tx() 相同。
   */
  txSync(fn) {
    this.#assertOpen();
    return this.#tx.writeSync(fn);
  }

  /** 写队列 barrier：备份前必须等所有待写完成。 */
  drain() { return this.#tx.queue.drain(); }

  /**
   * 备份/快照写屏障：暂停本连接及同一文件上其它本地写连接的新写入，等待
   * 写队列排空；返回 release 函数。异步写等待 release，同步写立即 STORAGE_BUSY。
   */
  async pauseWrites() {
    const peers = this.#connectionToken ? peerInstances(this.#file, this.#connectionToken) : [];
    const releases = [];
    try {
      releases.push(await this.#tx.pauseWrites());
      for (const peer of peers) {
        if (peer === this || peer.#state !== 'open' || peer.#readOnly) continue;
        releases.push(await peer.#tx.pauseWrites());
      }
    } catch (error) {
      for (const release of releases.reverse()) { try { release(); } catch { /* ignore */ } }
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const release of releases.reverse()) { try { release(); } catch { /* ignore */ } }
    };
  }
  get writesPaused() { return this.#tx.writesPaused; }

  /**
   * 标记「本会话已打开」（clean_shutdown=0）。
   * 崩溃后该标记保持 0，下次打开即可判定上次未正常关闭。
   * 由 migrate() 在建出 db_meta 之后调用。
   */
  markSessionOpen() {
    this.#assertOpen();
    if (!this.#readOnly) this.#markShutdown(false);
  }

  /** 在线备份到目标文件（适配器 Promise，必须 await）。 */
  backupTo(destination) {
    this.#assertOpen();
    if (this.#readOnly) throw StorageError('STORAGE_READONLY', { detail: { operation: 'backup' } });
    if (this.#tx.inTransaction) {
      throw StorageError('STORAGE_ACTIVE_TRANSACTION', { detail: { reason: 'backup cannot start inside a transaction' } });
    }
    return adapter.backupTo(this.#handle, destination);
  }

  /** 显式 checkpoint；返回 {busy, log, checkpointed}。 */
  checkpoint(mode = 'TRUNCATE') {
    this.#assertOpen();
    if (this.#readOnly) throw StorageError('STORAGE_READONLY', { detail: { operation: 'checkpoint' } });
    const normalized = String(mode).toUpperCase();
    if (!['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(normalized)) {
      throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'checkpointMode', mode } });
    }
    try {
      return this.#handle.prepare(`pragma wal_checkpoint(${normalized})`).get();
    } catch (error) {
      throw wrapSqliteError(error, { detail: { phase: 'checkpoint', mode: normalized } });
    }
  }

  /** 数据库文件与 WAL 尺寸（不写库）。 */
  stats() {
    this.#assertOpen();
    const pageCount = Number(this.#handle.prepare('pragma page_count').get().page_count);
    const pageSize = Number(this.#handle.prepare('pragma page_size').get().page_size);
    const journalMode = String(this.#handle.prepare('pragma journal_mode').get().journal_mode);
    const safeSize = target => { try { return fs.statSync(target).size; } catch { return 0; } };
    return {
      file: this.#file,
      pageCount,
      pageSize,
      dbBytes: pageCount * pageSize,
      walBytes: safeSize(`${this.#file}-wal`),
      shmBytes: safeSize(`${this.#file}-shm`),
      journalMode,
      inTransaction: this.#tx.inTransaction,
      queueDepth: this.#tx.queue.depth,
      readOnly: this.#readOnly,
    };
  }

  /**
   * 关闭连接。仍有活动事务时默认拒绝；force 时回滚后关闭。
   */
  close({ force = false, checkpoint = true } = {}) {
    if (this.#state === 'closed') return;
    if (this.#tx.inTransaction) {
      if (!force) {
        throw StorageError('STORAGE_ACTIVE_TRANSACTION', {
          detail: { depth: this.#tx.depth, hint: 'commit/rollback the transaction or close({force:true})' },
        });
      }
      try { this.exec('ROLLBACK'); } catch { /* 已自动回滚 */ }
    }
    if (checkpoint && !this.#readOnly) {
      try { this.checkpoint('TRUNCATE'); } catch { /* 关闭路径上的 checkpoint 失败不阻断关闭 */ }
    }
    if (!this.#readOnly && this.#connectionToken) {
      const remaining = unregisterConnection(this.#file, this.#connectionToken);
      this.#connectionToken = null;
      // Only the last write connection closing cleanly marks the database clean.
      this.#markShutdown(remaining === 0 ? true : false);
    }
    this.#statements.clear();
    try {
      adapter.closeHandle(this.#handle);
    } catch (error) {
      throw wrapSqliteError(error, { detail: { phase: 'close' } });
    }
    this.#state = 'closed';
    noteDatabaseClosed();
  }

  _initialize() {
    const handle = this.#handle;
    this.#sqliteVersion = adapter.sqliteVersion(handle);
    if (this.#readOnly) {
      try { handle.prepare('pragma busy_timeout').get(); } catch { /* 只读句柄无副作用 */ }
      return;
    }

    const setPragma = (sql, phase) => {
      try {
        handle.prepare(sql).get();
      } catch (error) {
        throw wrapSqliteError(error, { detail: { phase, pragma: sql } });
      }
    };

    const freshLayout = this.#isFreshLayout();
    if (freshLayout) {
      // auto_vacuum 必须在任何 CREATE TABLE 之前设置，否则只能重建库。
      setPragma('pragma auto_vacuum=INCREMENTAL', 'auto_vacuum');
      try {
        handle.exec('vacuum');
      } catch (error) {
        throw wrapSqliteError(error, { detail: { phase: 'auto_vacuum_vacuum' } });
      }
      const mode = Number(handle.prepare('pragma auto_vacuum').get().auto_vacuum);
      if (mode !== 2) {
        this.#warnings.push(`auto_vacuum not INCREMENTAL (got ${mode}); 后续只能重建库才能修改`);
      }
      setPragma('pragma user_version=' + PRAGMAS.layoutVersion, 'user_version');
    }

    setPragma('pragma temp_store=MEMORY', 'temp_store');
    setPragma('pragma busy_timeout=' + Number(this.#busyTimeout), 'busy_timeout');
    setPragma('pragma foreign_keys=ON', 'foreign_keys');
    setPragma('pragma journal_mode=' + PRAGMAS.journalMode, 'journal_mode');
    setPragma('pragma synchronous=' + PRAGMAS.synchronous, 'synchronous');
    setPragma('pragma wal_autocheckpoint=' + PRAGMAS.walAutocheckpoint, 'wal_autocheckpoint');
    setPragma('pragma journal_size_limit=' + PRAGMAS.journalSizeLimit, 'journal_size_limit');

    const foreignKeys = Number(handle.prepare('pragma foreign_keys').get().foreign_keys);
    if (foreignKeys !== 1) throw StorageError('STORAGE_CANNOT_OPEN', { detail: { reason: 'foreign_keys not enabled' } });
    const journalMode = String(handle.prepare('pragma journal_mode').get().journal_mode).toLowerCase();
    if (journalMode !== 'wal') {
      this.#warnings.push(`journal_mode is ${journalMode}, expected wal`);
    }

    const peers = this.#connectionToken ? peerConnectionCount(this.#file, this.#connectionToken) : 0;
    // Another live local connection explains clean_shutdown=0; only a flag left
    // at 0 with no peers alive is evidence of an unclean previous shutdown.
    this.#openedUncleanly = peers > 0 ? false : this.#readShutdownFlag() === false;
    // 不在这里写 db_meta：写入必须等到迁移/模式校验通过（旧库拒绝路径保持只读）。
  }

  #isFreshLayout() {
    try {
      const tables = Number(this.#handle.prepare(
        "select count(*) as c from sqlite_master where type='table' and name not like 'sqlite_%'",
      ).get().c);
      if (tables > 0) return false;
      const userVersion = Number(this.#handle.prepare('pragma user_version').get().user_version);
      return userVersion === 0;
    } catch (error) {
      throw wrapSqliteError(error, { detail: { phase: 'fresh_layout_probe' } });
    }
  }

  /** db_meta 可能还不存在（迁移前），读取失败按「上次未正常关闭」之外的保守值处理。 */
  #readShutdownFlag() {
    try {
      const row = this.#handle.prepare("select value from db_meta where key='clean_shutdown'").get();
      if (!row) return true; // 没有记录：视为首次打开，不算 unclean
      return String(row.value) === '1';
    } catch {
      return true;
    }
  }

  #markShutdown(clean) {
    try {
      this.#handle.prepare(
        "insert into db_meta(key, value) values('clean_shutdown', ?) on conflict(key) do update set value=excluded.value",
      ).run(clean ? '1' : '0');
    } catch {
      // 迁移前 db_meta 不存在；首次迁移后由 migrations 初始化，属预期
    }
  }

  #assertOpen() {
    if (this.#state !== 'open' || !adapter.isHandleOpen(this.#handle)) {
      throw StorageError('STORAGE_CLOSED', { detail: { file: this.#file } });
    }
  }

  _dispose() {
    if (this.#connectionToken) {
      unregisterConnection(this.#file, this.#connectionToken);
      this.#connectionToken = null;
    }
    try { adapter.closeHandle(this.#handle); } catch { /* 初始化失败路径 */ }
    this.#state = 'closed';
    noteDatabaseClosed();
  }
}

/** 供测试与诊断使用的分类入口（不打开数据库）。 */
export { classifySqliteError };
