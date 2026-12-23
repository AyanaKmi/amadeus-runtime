// 事务管理：单连接 + 串行写队列 + SAVEPOINT 嵌套。
//
// 三条硬规则（docs/design/config-state.md §1.1）：
// 1. 写事务一律 BEGIN IMMEDIATE，避免 DEFERRED 升级时立即 SQLITE_BUSY；
// 2. 事务回调必须是同步函数，await 外部 IO 不得发生在事务内；
// 3. 内层失败只回滚到自己的 SAVEPOINT，不能拖垮外层事务。
//
// 返回值语义（重要）：
// - 顶层调用返回 Promise（由写队列调度）；
// - 已处于事务内时同步执行并直接返回结果/同步抛错 —— 否则事务回调里会出现 await，
//   而 await 正是「异步逃出事务」的入口。

import { StorageError, wrapSqliteError } from './errors.js';

const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function isThenable(value) {
  return Boolean(value) && typeof value.then === 'function';
}

/**
 * 写队列：单连接下把并发写串行化，深度上限默认 128。
 * 超限立即拒绝（对应 503 UNAVAILABLE），不无限堆积。
 */
export class WriteQueue {
  #limit;
  #depth = 0;
  #tail = Promise.resolve();
  #closed = false;

  constructor({ limit = 128 } = {}) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'queueLimit', limit } });
    }
    this.#limit = limit;
  }

  get limit() { return this.#limit; }
  get depth() { return this.#depth; }
  get idle() { return this.#depth === 0; }

  run(task) {
    if (this.#closed) return Promise.reject(StorageError('STORAGE_CLOSED'));
    if (this.#depth >= this.#limit) {
      return Promise.reject(StorageError('STORAGE_QUEUE_FULL', {
        detail: { depth: this.#depth, limit: this.#limit, retryable: true },
      }));
    }
    this.#depth += 1;
    const started = this.#tail.then(() => task());
    this.#tail = started.then(
      () => { this.#depth -= 1; },
      () => { this.#depth -= 1; },
    );
    return started;
  }

  /** 等待队列排空（备份/关闭前的 barrier）。 */
  async drain() {
    await this.#tail;
  }

  close() {
    this.#closed = true;
    return this.drain();
  }
}

/**
 * 事务管理器：由数据库实例持有，不对外暴露连接。
 * 所有写操作经 `write()`，嵌套调用自动降级为 SAVEPOINT。
 */
export class TransactionManager {
  #db;
  #queue;
  #depth = 0;
  #savepointSeq = 0;
  #paused = false;
  #pauseGate = null;
  #releaseGate = null;

  constructor(db, { queueLimit = 128 } = {}) {
    this.#db = db;
    this.#queue = new WriteQueue({ limit: queueLimit });
  }

  get queue() { return this.#queue; }
  get depth() { return this.#depth; }
  get inTransaction() { return this.#depth > 0; }
  get writesPaused() { return this.#paused; }

  /**
   * Backup/snapshot write barrier: stop new writes, wait for queued writes to
   * finish, and return a release function. New async transactions wait until
   * release; synchronous transactions fail fast with STORAGE_BUSY.
   */
  async pauseWrites() {
    if (this.#paused) {
      throw StorageError('STORAGE_BUSY', { detail: { reason: 'writes already paused' } });
    }
    this.#paused = true;
    this.#pauseGate = new Promise(resolve => { this.#releaseGate = resolve; });
    try {
      await this.#queue.drain();
    } catch { /* drain only waits; existing task errors belong to their callers */ }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#paused = false;
      const release = this.#releaseGate;
      this.#pauseGate = null;
      this.#releaseGate = null;
      try { release?.(); } catch { /* no waiter */ }
    };
  }

  #waitForGate(run) {
    if (!this.#paused) return run();
    return this.#pauseGate.then(() => {
      if (this.#paused) return this.#waitForGate(run);
      return run();
    });
  }

  /**
   * 执行一个写事务（同步回调）。
   * 顶层：队列串行 + BEGIN IMMEDIATE，返回 Promise；
   * 嵌套：SAVEPOINT，同步返回结果。
   */
  write(fn, { mode = 'IMMEDIATE' } = {}) {
    if (typeof fn !== 'function') {
      throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'fn' } });
    }
    if (this.#depth > 0) return this.#nested(fn);
    return this.#waitForGate(() => this.#queue.run(() => this.#top(fn, mode)));
  }

  /**
   * 同步写事务：供已经同步的业务 API 使用（如 Reminder 工具调用）。
   *
   * 约束：仅在写队列空闲时可用 —— 队列里已有异步写时抛 STORAGE_BUSY，
   * 避免同步事务插进异步事务中间。事务内嵌套仍走 SAVEPOINT。
   */
  writeSync(fn) {
    if (typeof fn !== 'function') {
      throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'fn' } });
    }
    if (this.#depth > 0) return this.#nested(fn);
    if (this.#paused) {
      throw StorageError('STORAGE_BUSY', {
        detail: { reason: 'writes paused for backup', paused: true },
      });
    }
    if (this.#queue.depth > 0) {
      throw StorageError('STORAGE_BUSY', {
        detail: { reason: 'async write queue is busy; synchronous transaction refused', depth: this.#queue.depth },
      });
    }
    return this.#top(fn, 'IMMEDIATE');
  }

  /**
   * 命名 SAVEPOINT（必须在事务内；同步返回结果）。
   */
  savepoint(name, fn) {
    if (!SAVEPOINT_NAME.test(String(name ?? ''))) {
      throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'savepoint', name } });
    }
    if (this.#depth === 0) {
      throw StorageError('STORAGE_ACTIVE_TRANSACTION', {
        detail: { reason: 'savepoint requires an active transaction', name },
      });
    }
    this.#db.exec(`SAVEPOINT "${name}"`);
    const depthBefore = this.#depth;
    this.#depth = depthBefore + 1;
    try {
      const result = fn();
      this.#assertSync(result);
      this.#db.exec(`RELEASE "${name}"`);
      this.#depth = depthBefore;
      return result;
    } catch (error) {
      this.#depth = depthBefore;
      this.#rollbackTo(name);
      throw wrapSqliteError(error);
    }
  }

  /**
   * 只读执行：与写互斥（同一连接串行），但不开写锁。
   * 顶层返回 Promise；事务内同步返回结果。
   */
  read(fn) {
    if (typeof fn !== 'function') throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'fn' } });
    if (this.#depth > 0) {
      const result = fn();
      this.#assertSync(result);
      return result;
    }
    return this.#queue.run(() => {
      const result = fn();
      this.#assertSync(result);
      return result;
    });
  }

  /** 关闭前检查：仍有未结束事务时拒绝。 */
  assertNoActiveTransaction() {
    if (this.#depth > 0) {
      throw StorageError('STORAGE_ACTIVE_TRANSACTION', { detail: { depth: this.#depth } });
    }
  }

  async close() {
    await this.#queue.close();
  }

  #assertSync(result) {
    if (isThenable(result)) {
      // 事务回调返回 Promise：先让其自生自灭，避免未处理拒绝掩盖原始错误。
      Promise.resolve(result).catch(() => {});
      throw StorageError('STORAGE_ASYNC_CALLBACK', {
        detail: { reason: 'transaction callbacks must be synchronous', depth: this.#depth },
      });
    }
  }

  #top(fn, mode) {
    const begin = mode === 'DEFERRED' ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE';
    try {
      this.#db.exec(begin);
    } catch (error) {
      throw wrapSqliteError(error, { detail: { phase: 'begin', mode } });
    }
    this.#depth = 1;
    try {
      const result = fn();
      if (isThenable(result)) {
        Promise.resolve(result).catch(() => {});
        this.#depth = 0;
        this.#safeRollback();
        throw StorageError('STORAGE_ASYNC_CALLBACK', {
          detail: { reason: 'transaction callbacks must be synchronous' },
        });
      }
      this.#commit();
      return result;
    } catch (error) {
      if (this.#depth > 0) {
        this.#depth = 0;
        this.#safeRollback();
      }
      throw wrapSqliteError(error);
    }
  }

  #nested(fn) {
    const name = `sp_${++this.#savepointSeq}`;
    this.#db.exec(`SAVEPOINT "${name}"`);
    const depthBefore = this.#depth;
    this.#depth = depthBefore + 1;
    try {
      const result = fn();
      if (isThenable(result)) {
        Promise.resolve(result).catch(() => {});
        this.#depth = depthBefore;
        this.#rollbackTo(name);
        throw StorageError('STORAGE_ASYNC_CALLBACK', {
          detail: { reason: 'transaction callbacks must be synchronous' },
        });
      }
      this.#db.exec(`RELEASE "${name}"`);
      this.#depth = depthBefore;
      return result;
    } catch (error) {
      if (this.#depth > depthBefore) {
        this.#depth = depthBefore;
        this.#rollbackTo(name);
      }
      throw wrapSqliteError(error);
    }
  }

  #commit() {
    try {
      this.#db.exec('COMMIT');
      this.#depth = 0;
    } catch (error) {
      this.#depth = 0;
      this.#safeRollback();
      throw wrapSqliteError(error, { detail: { phase: 'commit' } });
    }
  }

  #safeRollback() {
    try { this.#db.exec('ROLLBACK'); } catch { /* 事务可能已被 SQLite 自动回滚 */ }
  }

  #rollbackTo(name) {
    try { this.#db.exec(`ROLLBACK TO "${name}"`); } catch { /* 事务失效时无可回滚 */ }
    try { this.#db.exec(`RELEASE "${name}"`); } catch { /* 同上 */ }
  }
}
