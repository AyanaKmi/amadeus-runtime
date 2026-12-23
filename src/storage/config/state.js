// SQLite 配置状态：与 ProductionConfigState 同一对外契约（S3b-C）。
//
// 对外方法（HTTP / privacy / managed-config / 测试都只认这些）：
//   read() / state() / transact(change, opts) / inspectPersisted(inspect) /
//   getProductionVersion() / compareProductionVersion(expected) / reload() /
//   replaceRuntime()
//
// 与 JSON 版的差异只在持久化边界：
// - 提交在 SQLite 事务里完成（CAS revision + production_version，追加 Revision 行，
//   更新 Current），成功后立即更新内存；失败时内存与 Current 都不变。
// - 不再有 config.json 的临时文件/rename/锁文件；写锁由 `#busy` + BEGIN IMMEDIATE 承担。
// - 检测到“外部进程已写入新 Revision” → CONFIG_DISK_CONFLICT，绝不覆盖。
// - notify 在提交与内存更新之后执行；失败只标记 receipt.notification='FAILED'，
//   不回滚已提交配置（场景 B）。
import { randomUUID } from 'node:crypto';
import { resolveOwnerId, sameOwner } from '../../identity/owner-policy.js';
import { isDeepStrictEqual } from 'node:util';
import { ConfigWriteError, markTrustedProductionState } from './contract.js';
import { isStorageError } from '../errors.js';
import { redactConfigForRevision, collectSecretPaths, newSecretSalt } from './secrets.js';
import { configFingerprint, isConfigVersion } from './version.js';
import { readConfigScalar } from './scalar.js';

const fingerprint = configFingerprint;
const validVersion = isConfigVersion;
const emptyReceipt = () => ({ persistence: 'NO', memory: 'NOT_COMMITTED', notification: 'NOT_REQUESTED', revision: null, productionVersion: null });

function mapStorageFailure(error) {
  if (error?.code === 'CONFLICT') {
    const reason = error.detail?.reason;
    if (reason === 'revision-mismatch') return 'CONFIG_REVISION_CONFLICT';
    if (reason === 'production-version-mismatch') return 'CONFIG_PRODUCTION_VERSION_CONFLICT';
    if (reason === 'config-exists') return 'CONFIG_EXISTS';
    return 'CONFIG_WRITE_CONFLICT';
  }
  if (error?.code === 'NOT_FOUND') return 'CONFIG_STORAGE_EMPTY';
  if (error?.code === 'STORAGE_BUSY' || error?.code === 'STORAGE_QUEUE_FULL') return 'CONFIG_WRITE_BUSY';
  return 'CONFIG_PERSISTENCE_FAILED';
}

export class SqliteConfigState {
  #repository; #decode; #encode; #now; #validate;
  #current; #revision; #productionVersion; #salt; #origin = 'SQLITE'; #busy = false;
  // 数据库里“我上次看到/提交”的 Revision。replaceRuntime 不改它，因此外部编辑
  // 与进程内注入可以区分：注入不算外部编辑，库被别人改写才算。
  #persistedRevision = null;
  #ownerBindingEpoch = randomUUID();
  #expressionProfilesEpoch = randomUUID();
  // 外部写入检测节流：read() 是热路径，按时间窗口抽查库里的 revision。
  #lastRevisionCheckAt = 0;

  constructor({ repository, decode, encode, now = Date.now, validate = null }) {
    this.#repository = repository;
    this.#decode = decode;
    this.#encode = encode;
    this.#now = now;
    if (validate !== null && typeof validate !== 'function') throw new TypeError('validate must be a function');
    this.#validate = validate;
    // S6-A：SQLite 配置后端同样是受信任的生产状态。managed-config 的发布/激活链路
    // 只依赖 read()+inspectPersisted()；不登记品牌会让全套聊天模型调用在
    // storage.config=sqlite 时以 MANAGED_CHAT_UNAVAILABLE 失败。
    markTrustedProductionState(this);
  }

  get backend() { return 'sqlite'; }
  get repository() { return this.#repository; }
  get dbFile() { return this.#repository.dbFile; }

  #readRow(transaction) {
    try { return this.#repository.readCurrentRow(transaction); }
    catch (error) {
      throw new ConfigWriteError('CONFIG_STORAGE_UNAVAILABLE', emptyReceipt());
    }
  }

  #ensure() {
    if (this.#current !== undefined) return;
    const row = this.#readRow();
    if (!row) throw new ConfigWriteError('CONFIG_STORAGE_EMPTY', emptyReceipt());
    let next;
    try { next = this.#decode(row.raw); } catch { throw new ConfigWriteError('CONFIG_INVALID_FILE', emptyReceipt()); }
    this.#current = structuredClone(next);
    this.#revision = row.revision;
    this.#persistedRevision = row.revision;
    this.#productionVersion = row.productionVersion;
    this.#salt = row.secretSalt;
    this.#origin = 'SQLITE';
  }

  read() {
    this.#ensure();
    this.#reloadIfStale();
    return structuredClone(this.#current);
  }

  /** 只读标量投影：与 read() 相同的 ensure/外部 reload 语义，不做整份快照克隆。 */
  readScalar(path, fallback) {
    this.#ensure();
    this.#reloadIfStale();
    return readConfigScalar(this.#current, path, fallback);
  }

  state() {
    this.#ensure();
    return { revision: this.#revision, origin: this.#origin, versionScope: 'PERSISTED_REVISION',
      runtime: 'NOT_CONFIRMED', backend: 'sqlite', productionVersion: this.#productionVersion };
  }

  /** 显式进程内替换：不落库、不复用持久 Revision；仅测试/运行时注入用。 */
  replaceRuntime(next) {
    if (this.#busy) throw new ConfigWriteError('CONFIG_WRITE_BUSY', emptyReceipt(), 409);
    this.#ensure();
    this.#current = structuredClone(next);
    this.#revision = randomUUID();
    this.#origin = 'RUNTIME_OVERRIDE';
    this.#breakOwnerBinding();
  }

  #breakOwnerBinding() {
    this.#ownerBindingEpoch = randomUUID();
    this.#expressionProfilesEpoch = randomUUID();
  }

  /**
   * 外部进程写入后，内存快照必须跟上：否则 managed-config 的「持久快照 vs 内存」
   * 比较会永久判成冲突（LEGACY_RUNTIME_CONFIG_CONFLICT），把每一轮聊天都拒掉。
   * 节流到 1s；读取失败时保留缓存（不能因为一次库抖动让 getConfig 抛错）。
   * 运行时注入（replaceRuntime）不参与：它本来就不该被库覆盖。
   */
  #reloadIfStale() {
    if (this.#busy || this.#origin === 'RUNTIME_OVERRIDE') return;
    const now = this.#now();
    if (now - this.#lastRevisionCheckAt < 1000) return;
    this.#lastRevisionCheckAt = now;
    let row;
    try { row = this.#readRow(); } catch { return; }
    if (!row || row.revision === this.#persistedRevision) return;
    let next;
    try { next = this.#decode(row.raw); } catch { return; }
    // An external revision can hide A → B → A between observations.
    this.#breakOwnerBinding();
    this.#current = structuredClone(next);
    this.#revision = row.revision;
    this.#persistedRevision = row.revision;
    this.#productionVersion = row.productionVersion;
    this.#salt = row.secretSalt;
    this.#origin = 'EXTERNAL_RELOAD';
  }

  #checkExpected(expectedRevision, receipt, expectedProductionVersion) {
    if (expectedRevision !== undefined && expectedRevision !== this.#revision) {
      throw new ConfigWriteError('CONFIG_REVISION_CONFLICT', receipt, 409);
    }
    if (expectedProductionVersion !== undefined
      && (!validVersion(expectedProductionVersion) || this.#productionVersion !== expectedProductionVersion)) {
      throw new ConfigWriteError('CONFIG_PRODUCTION_VERSION_CONFLICT', receipt, 409);
    }
  }

  #runGuard(guard, receipt) {
    if (guard === undefined) return;
    if (typeof guard !== 'function') throw new ConfigWriteError('CONFIG_GUARD_INVALID', receipt);
    const snapshot = structuredClone(this.#current);
    let answer;
    try { answer = guard(snapshot); }
    catch (error) {
      if (error instanceof ConfigWriteError) throw error;
      throw new ConfigWriteError(error?.code || 'CONFIG_GUARD_REJECTED', receipt, error?.status || 409);
    }
    if (answer && typeof answer.then === 'function') {
      answer.catch?.(() => {});
      throw new ConfigWriteError('CONFIG_GUARD_MUST_BE_SYNCHRONOUS', receipt);
    }
  }

  #nextRevision() {
    return randomUUID();
  }

  #commit(change, expectedRevision, receipt, expectedProductionVersion, guard, force = false, persistProjection = null) {
    this.#checkExpected(expectedRevision, receipt, expectedProductionVersion);
    this.#runGuard(guard, receipt);
    let next, projected, text;
    try {
      next = structuredClone(change(structuredClone(this.#current)));
      if (!next || typeof next !== 'object' || Array.isArray(next)) throw Error();
      if (this.#validate) this.#validate(structuredClone(next));
      projected = persistProjection ? persistProjection(structuredClone(next)) : next;
      if (!projected || typeof projected !== 'object' || Array.isArray(projected)) throw Error();
      text = this.#encode(projected);
      if (typeof text !== 'string' || Buffer.byteLength(text) > 16 * 1048576) throw Error();
      if (!isDeepStrictEqual(projected, JSON.parse(text))) throw Error('non-json-config-value');
    } catch (error) {
      if (error instanceof ConfigWriteError) throw error;
      throw new ConfigWriteError('CONFIG_VALIDATION_FAILED', receipt, 400);
    }
    const revision = this.#nextRevision();
    const productionVersion = fingerprint(text);
    // 内容未变化：不追加无意义 Revision（启动时的 token 同步、重复保存都会走到这里）。
    // 仍执行过 CAS 与 guard，并照常返回当前配置；notify 也照常触发。
    // 只有“内存 revision 就是持久 revision”时才短路，避免掩盖外部写入。
    if (!force && isDeepStrictEqual(next, this.#current) && this.#persistedRevision === this.#revision) {
      receipt.persistence = 'YES';
      receipt.memory = 'COMMITTED';
      receipt.revision = this.#revision;
      receipt.productionVersion = this.#productionVersion;
      receipt.unchanged = true;
      return structuredClone(next);
    }
    if (!this.#salt) this.#salt = newSecretSalt();
    const { redacted, secrets } = redactConfigForRevision(projected, this.#salt);
    const runtimeOverride = this.#origin === 'RUNTIME_OVERRIDE';
    // 运行时覆盖不参与持久 Revision CAS（与 JSON 后端的会话级 revision 语义一致），
    // 但仍要求“库里还是我上次看到的那一版”，否则是外部编辑。
    const casRevision = runtimeOverride ? undefined : expectedRevision;
    const persisted = this.#persistedRevision;
    let committed;
    try {
      // 同步事务：transact() 必须保持同步契约（HTTP / managed-config 都不 await 它）。
      committed = this.#repository.commitSync({
        config: projected, productionVersion, revision, salt: this.#salt, redacted, secrets,
        secretPaths: collectSecretPaths(projected), expectedRevision: casRevision,
        expectedProductionVersion: runtimeOverride ? undefined : expectedProductionVersion,
        origin: runtimeOverride ? 'RUNTIME_OVERRIDE' : 'SQLITE',
        source: runtimeOverride ? 'runtime-override' : 'update',
        now: this.#now(),
        beforeWrite: (storedRevision) => {
          if (storedRevision !== persisted) throw new ConfigWriteError('CONFIG_DISK_CONFLICT', receipt, 409);
          this.#runGuard(guard, receipt);
        },
      });
    } catch (error) {
      if (error instanceof ConfigWriteError) throw error;
      throw new ConfigWriteError(mapStorageFailure(error), receipt, isStorageError(error) && error.status === 409 ? 409 : 503);
    }
    // 事务已提交：后续内存更新失败只报告，不假装回滚。
    receipt.persistence = 'YES';
    receipt.productionVersion = productionVersion;
    try {
      if (runtimeOverride || resolveOwnerId(next.ownerId) !== resolveOwnerId(this.#current.ownerId)) {
        this.#ownerBindingEpoch = randomUUID();
      }
      if (runtimeOverride || next.profiles?.enabled !== this.#current.profiles?.enabled) {
        this.#expressionProfilesEpoch = randomUUID();
      }
      this.#current = next; this.#revision = committed.revision; this.#productionVersion = productionVersion;
      this.#persistedRevision = committed.revision;
      this.#origin = 'SQLITE';
      receipt.memory = 'COMMITTED'; receipt.revision = committed.revision;
    } catch { throw new ConfigWriteError('CONFIG_MEMORY_COMMIT_FAILED', receipt); }
    return next;
  }

  transact(change, { expectedRevision, expectedProductionVersion, guard, notify, force = false, persistProjection = null } = {}) {
    const receipt = emptyReceipt();
    if (this.#busy) throw new ConfigWriteError('CONFIG_WRITE_BUSY', receipt, 409);
    this.#ensure();
    this.#busy = true;
    let value;
    try {
      value = this.#commit(change, expectedRevision, receipt, expectedProductionVersion, guard, force, persistProjection);
    } finally { this.#busy = false; }
    if (notify) {
      try {
        const result = notify(structuredClone(value));
        if (result && typeof result.then === 'function') {
          result.catch?.(() => {});
          throw Error('async-notification-not-supported');
        }
        receipt.notification = 'DELIVERED';
      } catch { receipt.notification = 'FAILED'; throw new ConfigWriteError('CONFIG_NOTIFICATION_FAILED', receipt); }
    }
    return { config: value, receipt };
  }

  inspectPersisted(inspect) {
    if (typeof inspect !== 'function') throw new ConfigWriteError('CONFIG_GUARD_INVALID', emptyReceipt());
    const row = this.#readRow();
    if (!row) return inspect(null, { status: 'INDETERMINATE', version: null, reason: 'CONFIG_STORAGE_EMPTY' });
    let snapshot;
    try { snapshot = structuredClone(this.#decode(row.raw)); } catch { throw new ConfigWriteError('CONFIG_INVALID_FILE', emptyReceipt()); }
    const answer = inspect(snapshot, { status: 'KNOWN', version: row.productionVersion, scheme: 'CONTENT_SHA256_V1',
      semantics: 'CONTENT_IDENTITY_NOT_MONOTONIC_HISTORY', runtime: 'NOT_CONFIRMED', revision: row.revision });
    if (answer && typeof answer.then === 'function') {
      answer.catch?.(() => {});
      throw new ConfigWriteError('CONFIG_INSPECTION_MUST_BE_SYNCHRONOUS', emptyReceipt());
    }
    return answer;
  }

  inspectOwnerBinding(inspect, { profileWrite = null } = {}) {
    this.#ensure();
    const db = this.#repository.db;
    const unavailable = () => new ConfigWriteError('OWNER_BINDING_UNAVAILABLE', emptyReceipt());
    const underWriteLock = transaction => {
      const row = this.#readRow(transaction);
      let current;
      try { current = row && this.#decode(row.raw); } catch { throw unavailable(); }
      const owner = resolveOwnerId(current?.ownerId);
      if (this.#origin === 'RUNTIME_OVERRIDE' || !owner
        || row?.revision !== this.#revision || row?.productionVersion !== this.#productionVersion
        || !sameOwner(current?.ownerId, this.#current?.ownerId)
        || current.server?.token !== this.#current.server?.token
        || current.profiles?.enabled !== this.#current.profiles?.enabled) throw unavailable();
      const answer = inspect({ owner, epoch: this.#ownerBindingEpoch,
        profilesEnabled: current.profiles?.enabled, profilesEpoch: this.#expressionProfilesEpoch });
      if (answer && typeof answer.then === 'function') {
        answer.catch?.(() => {});
        throw new ConfigWriteError('CONFIG_INSPECTION_MUST_BE_SYNCHRONOUS', emptyReceipt());
      }
      return answer;
    };
    if (profileWrite) {
      // The Profiles transaction must hold the writer lock on the same database.
      if (profileWrite.file !== db.file || !profileWrite.inTransaction
        || profileWrite.nativeTransactionActive !== true || profileWrite.readOnly) throw unavailable();
      return underWriteLock(profileWrite);
    }
    if (this.#busy || db.inTransaction || db.nativeTransactionActive !== false) throw unavailable();
    try { return db.txSync(() => underWriteLock(db)); }
    catch (error) {
      if (error?.code === 'STORAGE_BUSY' || error?.code === 'STORAGE_QUEUE_FULL') {
        throw new ConfigWriteError('CONFIG_WRITE_BUSY', emptyReceipt());
      }
      throw error;
    }
  }

  getProductionVersion() {
    try { return this.inspectPersisted((_snapshot, version) => version); }
    catch (error) {
      return { status: 'INDETERMINATE', version: null,
        reason: error instanceof ConfigWriteError ? error.code : 'CONFIG_VERSION_UNAVAILABLE' };
    }
  }

  compareProductionVersion(expected) {
    try {
      return this.inspectPersisted((_snapshot, current) => {
        if (current.status !== 'KNOWN') return { status: 'INDETERMINATE', reason: current.reason, currentVersion: null };
        if (!validVersion(expected)) return { status: 'INDETERMINATE', reason: 'EXPECTED_CONTENT_VERSION_MISSING_OR_INVALID', currentVersion: current.version };
        return { status: expected === current.version ? 'MATCH' : 'CONFLICT',
          reason: expected === current.version ? 'LOCKED_CONTENT_VERSION_MATCH' : 'PRODUCTION_CONTENT_CHANGED',
          currentVersion: current.version };
      });
    } catch (error) {
      return { status: 'INDETERMINATE', currentVersion: null,
        reason: error instanceof ConfigWriteError ? error.code : 'CONFIG_VERSION_UNAVAILABLE' };
    }
  }

  /** 从数据库重新读取当前配置（外部写入后刷新运行时）。 */
  reload() {
    const receipt = emptyReceipt();
    if (this.#busy) throw new ConfigWriteError('CONFIG_WRITE_BUSY', receipt, 409);
    const row = this.#readRow();
    if (!row) throw new ConfigWriteError('CONFIG_STORAGE_EMPTY', receipt);
    let next;
    try { next = this.#decode(row.raw); } catch { throw new ConfigWriteError('CONFIG_INVALID_FILE', receipt); }
    if (row.revision !== this.#persistedRevision || this.#origin === 'RUNTIME_OVERRIDE') this.#breakOwnerBinding();
    this.#current = structuredClone(next);
    this.#revision = row.revision;
    this.#persistedRevision = row.revision;
    this.#productionVersion = row.productionVersion;
    this.#salt = row.secretSalt;
    this.#origin = 'SQLITE';
    return this.read();
  }

  // ── 诊断 / 迁移工具（不改变状态） ─────────────────────────────────
  headSummary() { return this.#repository.headSummary(); }
  listRevisions(options) { return this.#repository.listRevisions(options); }
  getRevision(revId) { return this.#repository.getRevision(revId); }
  integrityReport() { return this.#repository.integrityReport(); }
}
