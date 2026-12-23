// SQLite 文档后端：把「整文档单事务」的存储单元搬到 cognition_documents。
//
// 对外契约刻意与 GrowthFileStore / ProfileStore 的最小持久化面一致：
//   load()                      → 解析后的状态（不存在时返回 fallback()）
//   save(state, {commitGuard})  → 单事务写入 + 历史 + 索引；commitGuard 在提交前执行
//   revision()                  → 当前持久 revision
//
// 保留的语义：
// - 返回的 state 与文件后端逐字段一致（不归一化、不删字段）——evidence stamp 是内容
//   派生的 sha256，任何改写都会让历史 manifest 失效；
// - 容量上限由调用方（业务 store）判断，这里只做「不超过 maxBytes」的硬闸；
// - commitGuard 在事务内、提交前调用：抛错即整体回滚，等价于文件后端的
//   「rename 前校验」。

import { StorageError } from '../errors.js';

export class SqliteDocumentStore {
  #repository;
  #domain;
  #fallback;
  #validate;
  #maxBytes;
  #writer;
  #revisionOf;
  #cachedRevision = null;

  /**
   * @param {object} args
   * @param {import('./repository.js').CognitionRepository} args.repository
   * @param {string} args.domain
   * @param {() => object} args.fallback 文档不存在时返回的初始状态
   * @param {(state: object) => void} [args.validate] 结构性校验（非法即抛错，不落库）
   * @param {number} [args.maxBytes]
   * @param {string} [args.writer]
   */
  constructor({ repository, domain, fallback, validate = null, maxBytes = 16 * 1048576, writer = null }) {
    this.#repository = repository;
    this.#domain = String(domain);
    this.#fallback = fallback;
    this.#validate = validate;
    this.#maxBytes = maxBytes;
    this.#writer = writer;
  }

  get backend() { return 'sqlite'; }
  get domain() { return this.#domain; }
  get dbFile() { return this.#repository.dbFile; }
  get repository() { return this.#repository; }
  get supportsCommittedRead() { return this.#repository.supportsCommittedRead; }

  revision() {
    if (this.#cachedRevision !== null) return this.#cachedRevision;
    const summary = this.#repository.documentSummary(this.#domain);
    this.#cachedRevision = summary ? summary.revision : 0;
    return this.#cachedRevision;
  }

  /** 读取状态（深拷贝；调用方可以自由修改）。 */
  load() {
    const document = this.#repository.getDocument(this.#domain);
    if (!document) {
      const initial = this.#fallback();
      this.#cachedRevision = extractRevision(initial) || 0;
      return initial;
    }
    this.#cachedRevision = document.revision;
    const state = document.state;
    this.#validate?.(state);
    return state;
  }

  /** 是否存在持久文档（用于「首次导入」与 verify）。 */
  exists() {
    return Boolean(this.#repository.documentSummary(this.#domain));
  }

  readPersisted({ insideWrite = false } = {}) {
    return this.#repository.getDocument(this.#domain, { committedOnly: !insideWrite })?.state ?? null;
  }

  /**
   * 写入状态。expectedRevision 默认取「上次 load 看到的版本」，
   * 由文档内的 revision 字段与新状态比较得出：新状态的 revision 必须等于 old+1
   *（growth/profiles 都是单调 +1）。
   */
  save(state, { commitGuard = null, reason = 'update' } = {}) {
    let text;
    try { text = JSON.stringify(state); } catch (error) {
      throw StorageError('INVALID', { detail: { field: 'state', reason: String(error?.message ?? error) } });
    }
    const bytes = Buffer.byteLength(text);
    if (bytes > this.#maxBytes) {
      throw StorageError('CAPACITY', { detail: { domain: this.#domain, bytes, maxBytes: this.#maxBytes } });
    }
    const nextRevision = extractRevision(state);
    const current = this.revision();
    const result = this.#repository.putDocument({
      domain: this.#domain,
      state,
      // 首次写入没有 expectedRevision：交给仓储的「文档不存在」分支。
      expectedRevision: current > 0 ? current : undefined,
      reason,
      writer: this.#writer,
      beforeCommit: commitGuard ? transaction => commitGuard(() => {}, transaction) : null,
    });
    this.#cachedRevision = result.revision;
    return result;
  }

  /** 显式替换（导入工具用）：允许指定 expectedRevision（null 表示不校验）。 */
  importDocument(state, { expectedRevision = null, reason = 'import', writer = 'cli' } = {}) {
    const result = this.#repository.putDocument({
      domain: this.#domain, state,
      expectedRevision: expectedRevision === null ? undefined : expectedRevision,
      reason, writer,
    });
    this.#cachedRevision = result.revision;
    return result;
  }
}

/** growth 用 revision，profiles 用 version —— 与 schema.js 保持同一约定。 */
export function extractRevision(state) {
  const raw = state?.revision ?? state?.version;
  return Number(raw);
}
