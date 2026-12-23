// 一致性备份与恢复。
//
// 关键事实（docs/design/config-state.md §5.1）：
// - backup() 是 Promise，不 await 会得到 0 字节文件且「看起来成功」；
// - 直接拷 .db 在 WAL 下不安全（-wal 未合并），禁止；
// - 备份必须校验（integrity_check + schema_migrations + 行数），否则等于没有备份；
// - 恢复不得静默覆盖已有库：默认拒绝，覆盖需显式 overwrite 且旧库先改名留档。

import fs from 'node:fs';
import path from 'node:path';
import { openHandle, exec as execHandle, prepare as prepareHandle, closeHandle } from './adapter.js';
import { openDatabase } from './db.js';
import { integrityCheck, tableCounts } from './integrity.js';
import { readSchemaVersion } from './migrations.js';
import { StorageError, wrapSqliteError } from './errors.js';
import { noteBackup, noteRestore } from './counters.js';
import { recordMetrics, recordStorageEvent, STORAGE_METRICS } from './observability.js';
import {
  BACKUP_ARCHIVE_SCHEMA_VERSION, ASSET_TYPES, ASSET_INTEGRITY, STORAGE_BACKUP_PROTOCOL,
  singleDbManifestFile,
  sha256File as hashFile, sha256Directory, inspectSqliteSnapshot, verifySnapshotManifest,
} from './backup-manifest.js';
import { writeDurableFileSync } from './fs-atomic.js';

const MANIFEST_FORMAT = 1;
const RESTORE_INTENT_FORMAT = 1;
const DATA_RESTORE_INTENT_FORMAT = 1;

function sha256File(file) {
  return hashFile(file).sha256;
}

function safeRemove(file) {
  if (!file) return null;
  try {
    fs.rmSync(file, { force: true });
    return null;
  } catch (error) {
    return { file, error: String(error?.message ?? error) };
  }
}

function isoStamp(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.(\d{3})Z$/, '$1Z');
}

function assertBackupDir(directory) {
  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch (error) {
    throw StorageError('STORAGE_BACKUP_FAILED', {
      detail: { directory, reason: 'backup directory cannot be created' },
      cause: error,
    });
  }
  const probe = path.join(directory, `.write-probe-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
  } catch (error) {
    throw StorageError('STORAGE_BACKUP_FAILED', {
      detail: { directory, reason: 'backup directory is not writable' },
      cause: error,
    });
  }
}

/**
 * 创建一致性备份。
 *
 * 流程：队列排空 → wal_checkpoint(TRUNCATE) → backup(tmp) → 校验副本 → rename → manifest。
 * BUSY 失败时按约定重试一次（§5.1 坑清单的最后一条）。
 */
export async function createBackup(db, {
  directory,
  label = 'manual',
  appVersion = null,
  now = () => Date.now(),
  retryOnBusy = true,
} = {}) {
  if (!directory) throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'directory' } });
  if (db.readOnly) throw StorageError('STORAGE_READONLY', { detail: { operation: 'createBackup' } });
  const dir = path.resolve(directory);
  assertBackupDir(dir);

  // Write barrier: stop new writes and wait for queued writes before taking
  // counts / backup, so concurrent app writes cannot race verify_temp. Writes
  // continue after release (or fail-fast for synchronous callers meanwhile).
  const releaseWrites = await db.pauseWrites();
  let prepared;
  try {
    try {
      db.checkpoint('TRUNCATE');
    } catch (error) {
      throw StorageError('STORAGE_BACKUP_FAILED', {
        detail: { phase: 'checkpoint', reason: error?.message ?? String(error) },
        cause: error,
      });
    }

    const createdAt = now();
    const finalFile = path.join(dir, `amadeus-${isoStamp(createdAt)}-${label}.db`);
    const tempFile = `${finalFile}.tmp`;
    if (fs.existsSync(finalFile)) {
      throw StorageError('STORAGE_BACKUP_FAILED', { detail: { file: finalFile, reason: 'backup target already exists' } });
    }

    const source = {
      file: db.file,
      stats: db.stats(),
      schema: readSchemaVersion(db),
      counts: tableCounts(db),
    };

    const attempt = async () => {
      try {
        fs.rmSync(tempFile, { force: true });
        await db.backupTo(tempFile);
      } catch (error) {
        const busy = Number(error?.errcode) === 5 || /database is locked/i.test(String(error?.message ?? ''));
        throw { error, busy };
      }
    };

    try {
      try {
        await attempt();
      } catch (first) {
        if (!first.busy || !retryOnBusy) throw first.error;
        db.checkpoint('TRUNCATE');
        await attempt();
      }
    } catch (error) {
      fs.rmSync(tempFile, { force: true });
      throw wrapSqliteError(error, { detail: { phase: 'backup', file: finalFile } });
    }

    let verification;
    try {
      verification = verifyBackupFile(tempFile, { expected: source, requireManifest: false });
    } catch (error) {
      fs.rmSync(tempFile, { force: true });
      throw StorageError('STORAGE_BACKUP_INVALID', {
        detail: { phase: 'verify_temp', file: tempFile, reason: error?.detail?.reason ?? error?.message ?? String(error) },
        cause: error,
      });
    }

    try {
      fs.renameSync(tempFile, finalFile);
    } catch (error) {
      fs.rmSync(tempFile, { force: true });
      throw StorageError('STORAGE_BACKUP_FAILED', { detail: { phase: 'rename', file: finalFile }, cause: error });
    }
    // 临时文件的旁文件在 rename 后成为孤儿（S3b-A 记录过的 *.tmp-wal/*.tmp-shm 遗留）。
    // 此时备份已校验通过并改名完成，可以安全清理。
    dropSidecars(tempFile);

    const manifest = {
      formatVersion: MANIFEST_FORMAT,
      assetManifestVersion: 1,
      protocol: STORAGE_BACKUP_PROTOCOL,
      label,
      createdAt,
      createdAtIso: new Date(createdAt).toISOString(),
      appVersion,
      runtime: {
        node: process.versions.node,
        electron: process.versions.electron ?? null,
        sqlite: db.sqliteVersion,
      },
      source: {
        file: source.file,
        dbBytes: source.stats.dbBytes,
        walBytes: source.stats.walBytes,
        journalMode: source.stats.journalMode,
        schemaVersion: source.schema.components,
        migrations: source.schema.migrations,
        tableCounts: source.counts,
      },
      backup: {
        file: path.basename(finalFile),
        bytes: fs.statSync(finalFile).size,
        sha256: sha256File(finalFile),
        journalMode: verification.journalMode,
        integrity: verification.integrity,
      },
      verification: {
        ok: true,
        checkedAt: now(),
        tableCountsMatch: true,
        integrity: verification.integrity,
        schemaMatch: true,
      },
    };
    const manifestFile = singleDbManifestFile(finalFile);
    writeDurableFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    prepared = { finalFile, manifestFile, manifest, verification, createdAt, source };
  } finally {
    releaseWrites();
  }

  const { finalFile, manifestFile, manifest, verification, createdAt, source } = prepared;
  const durationMs = now() - createdAt;
  noteBackup();
  // 观测失败不影响备份结论（备份成功是事实，指标只是解释）。
  try {
    recordMetrics(db, [
      { metric: STORAGE_METRICS.BACKUP_MS, target: label, value: durationMs },
      { metric: STORAGE_METRICS.BACKUP_BYTES, target: label, value: manifest.backup.bytes },
      { metric: STORAGE_METRICS.WAL_BYTES, target: 'amadeus', value: db.stats().walBytes },
    ], { takenAt: now() });
  } catch { /* 只读/表缺失 */ }
  recordStorageEvent(db, {
    kind: 'backup', level: 'info', target: path.basename(finalFile),
    detail: {
      label, bytes: manifest.backup.bytes, durationMs,
      tables: Object.keys(source.counts).length,
      totalRows: Object.values(source.counts).reduce((sum, count) => sum + Number(count || 0), 0),
      walBytesBefore: source.stats.walBytes,
    },
  });

  return { file: finalFile, manifestFile, manifest, verification, durationMs };
}

function verifyBackupFile(file, { expected = null, requireManifest = true } = {}) {
  const manifestFile = `${file}.json`;
  let manifest = null;
  if (requireManifest) {
    if (!fs.existsSync(manifestFile)) {
      throw StorageError('STORAGE_BACKUP_INVALID', { detail: { file, reason: 'manifest missing' } });
    }
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    if (manifest.formatVersion !== MANIFEST_FORMAT) {
      throw StorageError('STORAGE_BACKUP_INVALID', { detail: { file, reason: 'unsupported manifest format', manifest } });
    }
    const actual = sha256File(file);
    if (actual !== manifest.backup?.sha256) {
      throw StorageError('STORAGE_BACKUP_INVALID', {
        detail: { file, reason: 'checksum mismatch', expected: manifest.backup?.sha256, actual },
      });
    }
  }

  let backupDb;
  try {
    backupDb = openDatabase({ file, readOnly: true, create: false });
  } catch (error) {
    throw StorageError('STORAGE_BACKUP_INVALID', {
      detail: { file, reason: error?.message ?? String(error) },
      cause: error,
    });
  }
  try {
    const integrity = integrityCheck(backupDb);
    if (!integrity.ok) {
      throw StorageError('STORAGE_BACKUP_INVALID', { detail: { file, reason: 'integrity_check failed', integrity } });
    }
    const schema = readSchemaVersion(backupDb);
    const counts = tableCounts(backupDb);
    const journalMode = backupDb.stats().journalMode;
    if (expected) {
      const schemaDiff = JSON.stringify(schema.components) !== JSON.stringify(expected.schema.components);
      if (schemaDiff) {
        throw StorageError('STORAGE_BACKUP_INVALID', {
          detail: { file, reason: 'schema version mismatch', expected: expected.schema.components, actual: schema.components },
        });
      }
      for (const [table, count] of Object.entries(expected.counts)) {
        if (counts[table] !== count) {
          throw StorageError('STORAGE_BACKUP_INVALID', {
            detail: { file, reason: 'table row count mismatch', table, expected: count, actual: counts[table] },
          });
        }
      }
    }
    return { ok: true, integrity, schema, counts, journalMode, manifest };
  } finally {
    try { backupDb.close(); } catch { /* 校验句柄 */ }
    // 备份是静态副本：校验用的只读连接会在旁边留下空的 -wal/-shm。
    // 它们不承载任何已提交数据（校验前已关闭），留着只会让恢复方误配对；
    // 只清理备份文件自己的旁文件，绝不动活动数据库的 WAL/SHM。
    dropSidecars(file);
  }
}

function dropSidecars(file) {
  const failures = [];
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = `${file}${suffix}`;
    try { fs.rmSync(sidecar, { force: true }); } catch (error) { failures.push({ file: sidecar, error: String(error?.message ?? error) }); }
  }
  return failures;
}

/** 校验已有备份（manifest + checksum + integrity + 行数）。 */
export function verifyBackup(file) {
  if (!fs.existsSync(file)) {
    throw StorageError('STORAGE_BACKUP_INVALID', { detail: { file, reason: 'backup file missing' } });
  }
  return verifyBackupFile(path.resolve(file));
}

/**
 * 从备份恢复到目标文件。
 *
 * 顺序（S3b-P0 加固，目标是「任何一步中断都不丢旧库」）：
 * 1) 校验备份（manifest + checksum + integrity + 行数）；
 * 2) 复制到目标同目录的 `restore-*.tmp` 并再次校验（此时目标仍完好）；
 * 3) 写 `restore-intent.json`（崩溃后靠它判断是「继续」还是「回滚」）；
 * 4) 旧库改名留档（`*.pre-restore-<ts>`，旁文件一起让位）；
 * 5) 临时文件 rename 成目标（同目录 rename，接近原子）；
 * 6) 只读校验 + manifest 记录恢复演练。
 *
 * 任一步失败：优先回滚到旧库（rename 回来），回滚失败则把 intent 留在磁盘上，
 * 由 recoverInterruptedRestore() 在下次启动时继续处理。
 */
export async function restoreBackup(backupFile, { targetFile, overwrite = false, now = () => Date.now() } = {}) {
  if (!backupFile || !targetFile) {
    throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: !backupFile ? 'backupFile' : 'targetFile' } });
  }
  const source = path.resolve(backupFile);
  const target = path.resolve(targetFile);
  const verification = verifyBackup(source);

  const intentFile = restoreIntentFile(target);
  const startedAt = now();
  const stagedFile = `${target}.restore-${isoStamp(startedAt)}.tmp`;
  const warnings = [];

  // 1) 先落盘临时副本，旧库在任何时刻都还在原位。
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.copyFileSync(source, stagedFile);
  } catch (error) {
    const cleanup = safeRemove(stagedFile);
    throw StorageError('STORAGE_RESTORE_REFUSED', {
      detail: {
        target, reason: 'staged copy failed', cause: String(error?.message ?? error),
        stagedCleanupFailed: cleanup?.error ?? null,
      },
      cause: error,
    });
  }
  try {
    verifyBackupFile(stagedFile, {
      expected: { schema: verification.schema, counts: verification.counts },
      requireManifest: false,
    });
  } catch (error) {
    const cleanup = safeRemove(stagedFile);
    throw StorageError('STORAGE_BACKUP_INVALID', {
      detail: {
        target, phase: 'verify_staged', reason: error?.message ?? String(error),
        stagedCleanupFailed: cleanup?.error ?? null,
      },
      cause: error,
    });
  }
  const stagedSha256 = sha256File(stagedFile);
  const intentBase = { source, target, startedAt, stagedSha256 };

  let movedAside = null;
  if (fs.existsSync(target)) {
    if (!overwrite) {
      const cleanup = safeRemove(stagedFile);
      throw StorageError('STORAGE_RESTORE_REFUSED', {
        detail: {
          target, reason: 'target exists; refusing to overwrite an existing database without explicit overwrite',
          stagedCleanupFailed: cleanup?.error ?? null,
        },
      });
    }
    movedAside = `${target}.pre-restore-${isoStamp(startedAt)}`;
    // 破坏性阶段（移动旧库/替换目标）之前必须先把 staged 意图落盘成功。
    const stagedIntent = writeRestoreIntentResult(intentFile, { ...intentBase, phase: 'staged', stagedFile, movedAside });
    if (!stagedIntent.ok) {
      const cleanup = safeRemove(stagedFile);
      throw StorageError('STORAGE_RESTORE_REFUSED', {
        detail: {
          target, phase: 'restore-intent',
          reason: 'restore intent could not be persisted before moving the existing database aside',
          intentFile, intentError: stagedIntent.error, intentTempCleanupFailed: stagedIntent.tempCleanupError,
          stagedCleanupFailed: cleanup?.error ?? null,
        },
        cause: stagedIntent.cause,
      });
    }
    try {
      fs.renameSync(target, movedAside);
    } catch (error) {
      const stagedCleanup = safeRemove(stagedFile);
      const intentCleanup = safeRemove(intentFile);
      throw StorageError('STORAGE_RESTORE_REFUSED', {
        detail: {
          target, phase: 'move-aside', reason: String(error?.message ?? error), intentFile,
          stagedCleanupFailed: stagedCleanup?.error ?? null,
          intentCleanupFailed: intentCleanup?.error ?? null,
        },
        cause: error,
      });
    }
    // 旧库未 checkpoint 的 -wal/-shm 必须跟着旧库一起让开：留在这里会被下一次打开
    // 当作新库的日志重放，把"恢复"变成"把崩溃前未落盘的事务盖到恢复点上"。
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${target}${suffix}`;
      if (!fs.existsSync(sidecar)) continue;
      try { fs.renameSync(sidecar, `${movedAside}${suffix}`); }
      catch {
        const cleanup = safeRemove(sidecar);
        if (cleanup) warnings.push('restore-sidecar-move-failed');
      }
    }
    const movedIntent = writeRestoreIntentResult(intentFile, { ...intentBase, phase: 'target-moved', stagedFile, movedAside });
    if (!movedIntent.ok) {
      // staged 意图（含 movedAside）已在盘上；保守回滚旧库，不覆盖最后有效恢复副本。
      const rollback = rollbackToPrevious(target, movedAside, stagedFile);
      let intentWriteError = null;
      let intentCleanupError = null;
      if (rollback.rolledBack) {
        const rolled = writeRestoreIntentResult(intentFile, {
          ...intentBase, phase: 'rolled-back', stagedFile: null, movedAside,
          reason: 'restore-intent-update-failed', stage: 'target-moved',
        });
        if (!rolled.ok) intentWriteError = rolled.error;
        const rmIntent = safeRemove(intentFile);
        if (rmIntent) intentCleanupError = rmIntent.error;
      }
      throw StorageError('STORAGE_RESTORE_REFUSED', {
        detail: {
          target, phase: 'restore-intent',
          reason: 'target-moved restore intent could not be persisted',
          rolledBack: rollback.rolledBack, intentFile,
          intentError: movedIntent.error, intentTempCleanupFailed: movedIntent.tempCleanupError,
          intentWriteError, intentCleanupFailed: intentCleanupError,
          stagedCleanupFailed: rollback.stagedCleanupError,
          ...(warnings.length ? { warnings: [...warnings] } : {}),
          hint: rollback.rolledBack
            ? '旧库已放回原位，恢复未生效'
            : '旧库仍在留档路径；staged 意图仍含 movedAside 信息，按 restore-intent.json 人工处理，不要删除留档',
        },
        cause: movedIntent.cause,
      });
    }
  } else {
    const stagedIntent = writeRestoreIntentResult(intentFile, { ...intentBase, phase: 'staged', stagedFile, movedAside: null });
    if (!stagedIntent.ok) {
      const cleanup = safeRemove(stagedFile);
      throw StorageError('STORAGE_RESTORE_REFUSED', {
        detail: {
          target, phase: 'restore-intent',
          reason: 'restore intent could not be persisted before committing the restore',
          intentFile, intentError: stagedIntent.error, intentTempCleanupFailed: stagedIntent.tempCleanupError,
          stagedCleanupFailed: cleanup?.error ?? null,
        },
        cause: stagedIntent.cause,
      });
    }
  }

  // 2) 提交点：rename 临时副本到目标。
  try {
    // 恢复点本身不携带 WAL：清掉可能由上一轮校验留下的旁文件。
    dropSidecars(stagedFile);
    fs.renameSync(stagedFile, target);
  } catch (error) {
    // 提交点失败：优先把旧库放回去；意图写失败也必须体现在错误里，不能静默。
    const rollback = rollbackToPrevious(target, movedAside, stagedFile);
    const intentResult = writeRestoreIntentResult(intentFile, {
      ...intentBase, phase: rollback.rolledBack ? 'rolled-back' : 'failed',
      stagedFile: rollback.rolledBack ? null : stagedFile, movedAside,
      reason: String(error?.message ?? error), stage: 'commit',
    });
    throw StorageError('STORAGE_RESTORE_REFUSED', {
      detail: {
        target, phase: 'commit', reason: String(error?.message ?? error),
        rolledBack: rollback.rolledBack, intentFile,
        intentWriteFailed: !intentResult.ok,
        intentError: intentResult.error ?? null,
        intentTempCleanupFailed: intentResult.tempCleanupError ?? null,
        stagedCleanupFailed: rollback.stagedCleanupError,
        ...(warnings.length ? { warnings: [...warnings] } : {}),
        hint: rollback.rolledBack ? '旧库已放回原位' : '旧库仍在留档路径；按 restore-intent.json 手动恢复',
      },
      cause: error,
    });
  }

  let restoredDb = null;
  try {
    restoredDb = openDatabase({ file: target, readOnly: true, create: false });
    const integrity = integrityCheck(restoredDb);
    if (!integrity.ok) {
      throw StorageError('STORAGE_RESTORE_REFUSED', { detail: { target, reason: 'restored database failed integrity_check', integrity } });
    }
    const schema = readSchemaVersion(restoredDb);
    if (JSON.stringify(schema.components) !== JSON.stringify(verification.schema.components)) {
      throw StorageError('STORAGE_RESTORE_REFUSED', { detail: { target, reason: 'restored schema version mismatch' } });
    }
    const counts = tableCounts(restoredDb);
    const verifiedJournalMode = restoredDb.stats().journalMode;
    try { restoredDb.close(); } catch { /* 校验句柄 */ }
    restoredDb = null;
    // 把恢复验证结果写回 manifest，形成可追溯的演练记录（失败不影响恢复结果本身）。
    const manifestUpdated = recordRestore(source, {
      at: now(),
      targetFile: target,
      integrity: integrity.result,
      schema: schema.components,
      counts,
      durationMs: now() - startedAt,
    });
    const completed = writeRestoreIntentResult(intentFile, {
      ...intentBase, phase: 'completed', stagedFile: null, movedAside,
      finishedAt: now(),
    });
    if (!completed.ok) {
      warnings.push('restore-intent-update-failed');
      // 目标已校验成功；直接清理旧 intent，避免下次启动按旧阶段误判。
      // 若清理也失败，旧 intent 仍在盘上，由 recoverInterruptedRestore 的 stagedSha256 识别已提交目标。
      const cleanup = safeRemove(intentFile);
      if (cleanup) warnings.push('restore-intent-cleanup-failed');
    } else {
      const cleanup = safeRemove(intentFile);
      if (cleanup) warnings.push('restore-intent-cleanup-failed');
    }
    noteRestore();
    // 校验用的只读连接会在恢复目标旁留下空 -wal/-shm；恢复结论不依赖它们。
    // ⚠️ 只在成功路径清理：失败路径上 target 可能已经回滚成旧库，
    //    这时删 target 的旁文件会丢掉旧库尚未 checkpoint 的已提交事务。
    const sidecarFailures = dropSidecars(target);
    for (const failure of sidecarFailures) warnings.push('restore-sidecar-cleanup-failed');
    const result = {
      targetFile: target,
      movedAside,
      manifestUpdated,
      stagedFile,
      intentFile,
      durationMs: now() - startedAt,
      verification: {
        ok: true,
        integrity: integrity.result,
        schema: schema.components,
        counts,
        journalMode: verifiedJournalMode,
      },
    };
    if (warnings.length) result.warnings = warnings;
    return result;
  } catch (error) {
    if (restoredDb) { try { restoredDb.close(); } catch { /* 校验句柄 */ } }
    throw finalizeRestoreFailure(error, {
      target, movedAside, intentFile, source, stagedFile, startedAt,
      reason: 'verify-restored', stagedSha256, warnings,
    });
  }
}

/**
 * 提交后校验失败：把旧库放回原位，并把结果写进 intent 留痕。
 * 回滚失败时不清 intent —— 下次启动靠它继续处理，绝不静默留一个坏库。
 */
function finalizeRestoreFailure(error, { target, movedAside, intentFile, source, stagedFile, startedAt, reason, stagedSha256 = null, warnings = [] }) {
  const rollback = rollbackToPrevious(target, movedAside, stagedFile);
  const rolledBack = rollback.rolledBack;
  const intentResult = writeRestoreIntentResult(intentFile, {
    phase: rolledBack ? 'rolled-back' : 'failed',
    source, target, stagedFile: rolledBack ? null : stagedFile, movedAside, startedAt,
    ...(stagedSha256 ? { stagedSha256 } : {}),
    reason: String(error?.message ?? error), stage: reason,
  });
  let intentCleanupError = null;
  if (rolledBack) {
    const cleanup = safeRemove(intentFile);
    if (cleanup) intentCleanupError = cleanup.error;
  }
  return StorageError('STORAGE_RESTORE_REFUSED', {
    detail: {
      target,
      phase: reason,
      reason: String(error?.message ?? error),
      rolledBack,
      intentFile,
      intentWriteFailed: !intentResult.ok,
      intentError: intentResult.error ?? null,
      intentTempCleanupFailed: intentResult.tempCleanupError ?? null,
      intentCleanupFailed: intentCleanupError,
      stagedCleanupFailed: rollback.stagedCleanupError,
      ...(warnings.length ? { warnings: [...warnings] } : {}),
      hint: rolledBack ? '旧库已放回原位，恢复未生效' : '旧库仍在留档路径；按 restore-intent.json 手动恢复，不要删除留档',
    },
    cause: error,
  });
}

function rollbackToPrevious(target, movedAside, stagedFile) {
  const result = { rolledBack: false, stagedCleanupError: null, failedAside: null, error: null };
  try {
    if (movedAside && fs.existsSync(movedAside)) {
      if (fs.existsSync(target)) {
        const failedAside = `${target}.restore-failed-${isoStamp(Date.now())}`;
        try { fs.renameSync(target, failedAside); result.failedAside = failedAside; }
        catch { try { fs.rmSync(target, { force: true }); } catch { /* 交给下方 rename */ } }
      }
      fs.renameSync(movedAside, target);
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${movedAside}${suffix}`;
        if (fs.existsSync(sidecar)) { try { fs.renameSync(sidecar, `${target}${suffix}`); } catch { /* 旁文件尽力而为 */ } }
      }
      result.rolledBack = true;
    }
  } catch (error) {
    result.error = String(error?.message ?? error);
  } finally {
    // 仅回滚成功时清理 staged 候选；回滚失败时保留最后可前滚的临时副本。
    if (result.rolledBack && stagedFile) {
      const cleanup = safeRemove(stagedFile);
      if (cleanup) result.stagedCleanupError = cleanup.error;
    }
  }
  return result;
}


export function restoreIntentFile(targetFile) {
  return `${path.resolve(targetFile)}.restore-intent.json`;
}

function writeRestoreIntentResult(file, payload) {
  const tempFile = `${file}.tmp`;
  try {
    const body = { formatVersion: RESTORE_INTENT_FORMAT, ...payload };
    fs.writeFileSync(tempFile, `${JSON.stringify(body, null, 2)}\n`);
    fs.renameSync(tempFile, file);
    return { ok: true, error: null, cause: null, tempCleanupError: null };
  } catch (error) {
    const cleanup = safeRemove(tempFile);
    return {
      ok: false,
      error: String(error?.message ?? error),
      cause: error,
      tempCleanupError: cleanup ? cleanup.error : null,
    };
  }
}

export function readRestoreIntent(targetFile) {
  const file = restoreIntentFile(targetFile);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return { formatVersion: RESTORE_INTENT_FORMAT, phase: 'unreadable', intentFile: file }; }
}

/**
 * 崩溃/中断后的恢复入口（启动路径与 CLI 共用）。
 *
 * 判定顺序：
 * - intent 不存在：只清理目标旁的孤儿 restore-*.tmp（目标未被动过，删除是安全的）；
 * - phase=staged / target-moved / failed：临时副本能通过校验就继续（前滚），
 *   否则把旧库 rename 回原位（回滚）；
 * - phase=completed / rolled-back：清理残留后删 intent。
 */
export function recoverInterruptedRestore(targetFile, { now = () => Date.now() } = {}) {
  const target = path.resolve(targetFile);
  const intent = readRestoreIntent(target);
  const result = { targetFile: target, action: 'none', intent: null, details: {} };
  let orphanFailures = [];

  const cleanupOrphans = () => {
    const dir = path.dirname(target);
    const base = path.basename(target);
    const removed = [];
    orphanFailures = [];
    let names;
    try { names = fs.readdirSync(dir); } catch { return removed; }
    for (const name of names) {
      if (!name.startsWith(`${base}.restore-`)) continue;
      if (name.endsWith('.restore-intent.json') || name.endsWith('.restore-intent.json.tmp') || name.endsWith('-intent.json')) continue;
      if (!name.endsWith('.tmp')) continue;
      const file = path.join(dir, name);
      try { fs.rmSync(file, { force: true }); removed.push(name); }
      catch (error) { orphanFailures.push({ name, error: String(error?.message ?? error) }); }
      dropSidecars(file);
    }
    return removed;
  };

  if (!intent) {
    const removed = cleanupOrphans();
    if (orphanFailures.length) {
      result.action = 'manual';
      result.details = {
        removed, cleanupError: orphanFailures[0].error, orphanCleanupFailures: orphanFailures,
        hint: '恢复临时文件清理失败；目标库未被修改，请人工检查占用后重试',
      };
      return result;
    }
    result.action = removed.length ? 'cleaned' : 'none';
    result.details.removed = removed;
    return result;
  }

  result.intent = intent;
  // unreadable / 未知 phase：保留 intent，不自动删除也不修改目标库。
  if (intent.phase === 'unreadable' || !['staged', 'target-moved', 'failed', 'completed', 'rolled-back'].includes(intent.phase)) {
    result.action = 'manual';
    result.details = {
      reason: intent.phase === 'unreadable' ? 'restore-intent-unreadable' : 'restore-intent-unknown-phase',
      phase: intent.phase ?? null,
      intentFile: restoreIntentFile(target),
      hint: 'restore-intent.json 无法解析或 phase 未知；已保留该文件等待人工检查，不会自动清理或修改目标库',
    };
    return result;
  }

  const staged = intent.stagedFile && fs.existsSync(intent.stagedFile) ? intent.stagedFile : null;
  const movedAside = intent.movedAside && fs.existsSync(intent.movedAside) ? intent.movedAside : null;

  const stagedIsValid = () => {
    if (!staged) return false;
    try {
      verifyBackupFile(staged, { requireManifest: false });
      return true;
    } catch { return false; }
  };

  if (intent.phase === 'completed' || intent.phase === 'rolled-back') {
    const removed = cleanupOrphans();
    let cleanupError = null;
    try { fs.rmSync(restoreIntentFile(target), { force: true }); } catch (error) { cleanupError = String(error?.message ?? error); }
    if (cleanupError || orphanFailures.length) {
      result.action = 'manual';
      result.details = {
        removed, phase: intent.phase,
        cleanupError: cleanupError ?? orphanFailures[0].error,
        ...(orphanFailures.length ? { orphanCleanupFailures: orphanFailures } : {}),
        hint: '恢复目标未被修改，但 intent/临时文件清理失败；已保留现场，下次启动重试',
      };
      return result;
    }
    result.action = 'cleaned';
    result.details = { removed, phase: intent.phase };
    return result;
  }

  // 已提交目标识别：清理失败残留的旧 intent 不能让下次启动回滚或破坏已校验目标。
  const targetMatchesStaged = () => {
    if (typeof intent.stagedSha256 !== 'string' || !fs.existsSync(target)) return false;
    try {
      if (sha256File(target) !== intent.stagedSha256) return false;
      verifyBackupFile(target, { requireManifest: false });
      return true;
    } catch { return false; }
  };
  if (targetMatchesStaged()) {
    const removed = cleanupOrphans();
    let cleanupError = null;
    try { fs.rmSync(restoreIntentFile(target), { force: true }); } catch (error) { cleanupError = String(error?.message ?? error); }
    if (cleanupError || orphanFailures.length) {
      result.action = 'manual';
      result.details = {
        ...result.details, removed, verifiedExistingTarget: true, phase: intent.phase,
        cleanupError: cleanupError ?? orphanFailures[0].error,
        ...(orphanFailures.length ? { orphanCleanupFailures: orphanFailures } : {}),
        hint: '目标库已是校验通过的恢复副本；intent/临时文件清理未完成，已保留现场供下次重试，不覆盖目标库',
      };
      return result;
    }
    result.action = 'rolled-forward';
    result.details = { ...result.details, removed, verifiedExistingTarget: true, phase: intent.phase };
    return result;
  }

  // 旧格式/手工 intent 没有 stagedSha256：phase=staged/target-moved 且 staged 已消失、
  // movedAside 仍在、目标存在且校验通过 → staged 已被 rename 到目标，保留已提交目标。
  if (['staged', 'target-moved'].includes(intent.phase) && !staged && movedAside && fs.existsSync(target)) {
    let verifiedTarget = false;
    try { verifyBackupFile(target, { requireManifest: false }); verifiedTarget = true; } catch { verifiedTarget = false; }
    if (verifiedTarget) {
      const removed = cleanupOrphans();
      let cleanupError = null;
      try { fs.rmSync(restoreIntentFile(target), { force: true }); } catch (error) { cleanupError = String(error?.message ?? error); }
      if (cleanupError || orphanFailures.length) {
        result.action = 'manual';
        result.details = {
          ...result.details, removed, verifiedExistingTarget: true, phase: intent.phase,
          cleanupError: cleanupError ?? orphanFailures[0].error,
          ...(orphanFailures.length ? { orphanCleanupFailures: orphanFailures } : {}),
          hint: '目标库已是校验通过的恢复副本；intent/临时文件清理未完成，已保留现场供下次重试，不覆盖目标库',
        };
        return result;
      }
      result.action = 'rolled-forward';
      result.details = { ...result.details, removed, verifiedExistingTarget: true, phase: intent.phase };
      return result;
    }
  }

  // 前滚：临时副本完好，且目标要么不存在、要么就是这次恢复的半成品。
  if (stagedIsValid()) {
    try {
      if (fs.existsSync(target)) {
        const failedAside = `${target}.restore-replaced-${isoStamp(now())}`;
        fs.renameSync(target, failedAside);
        for (const suffix of ['-wal', '-shm']) {
          const sidecar = `${target}${suffix}`;
          if (fs.existsSync(sidecar)) { try { fs.renameSync(sidecar, `${failedAside}${suffix}`); } catch { /* 尽力 */ } }
        }
        result.details.replacedAside = failedAside;
      }
      fs.renameSync(staged, target);
      dropSidecars(target);
      const check = verifyBackupFile(target, { requireManifest: false });
      const orphanRemoved = cleanupOrphans();
      let cleanupError = null;
      try { fs.rmSync(restoreIntentFile(target), { force: true }); } catch (error) { cleanupError = String(error?.message ?? error); }
      if (cleanupError || orphanFailures.length) {
        result.action = 'manual';
        result.details = {
          ...result.details, removed: orphanRemoved,
          integrity: check.integrity.result, counts: check.counts,
          cleanupError: cleanupError ?? orphanFailures[0].error,
          ...(orphanFailures.length ? { orphanCleanupFailures: orphanFailures } : {}),
          hint: '目标库已前滚并校验，但 intent/临时文件清理失败；保留现场供下次重试，不覆盖目标库',
        };
        return result;
      }
      result.action = 'rolled-forward';
      result.details = { ...result.details, removed: orphanRemoved, integrity: check.integrity.result, counts: check.counts };
      return result;
    } catch (error) {
      result.details.forwardError = String(error?.message ?? error);
    }
  }

  // 回滚：旧库留档还在，把它放回原位（目标若存在则改名留档而不是直接删除）。
  if (movedAside) {
    try {
      if (fs.existsSync(target)) {
        fs.renameSync(target, `${target}.restore-rollback-replaced-${isoStamp(now())}`);
      }
      fs.renameSync(movedAside, target);
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${movedAside}${suffix}`;
        if (fs.existsSync(sidecar)) { try { fs.renameSync(sidecar, `${target}${suffix}`); } catch { /* 尽力 */ } }
      }
      const removed = cleanupOrphans();
      let cleanupError = null;
      try { fs.rmSync(restoreIntentFile(target), { force: true }); } catch (error) { cleanupError = String(error?.message ?? error); }
      if (cleanupError || orphanFailures.length) {
        result.action = 'manual';
        result.details = {
          ...result.details, removed,
          rollbackCleanupError: cleanupError ?? orphanFailures[0].error,
          ...(orphanFailures.length ? { orphanCleanupFailures: orphanFailures } : {}),
          hint: '旧库已放回原位，但 intent/临时文件清理失败；保留现场供下次重试，不覆盖旧库',
        };
        return result;
      }
      result.action = 'rolled-back';
      result.details = { ...result.details, removed };
      return result;
    } catch (error) {
      result.action = 'manual';
      result.details.rollbackError = String(error?.message ?? error);
      result.details.hint = '旧库留档无法放回原位；按 restore-intent.json 人工处理，不要删除留档';
      return result;
    }
  }

  // 既没有可用临时副本也没有旧库：目标处于未知状态，交给人工。
  result.action = staged ? 'manual' : 'needs-source';
  result.details.hint = '缺少可用临时副本与旧库留档；请从最近的完整备份重新恢复';
  return result;
}

/** 清理中断备份残留（*.tmp）与它们的旁文件；不删除任何带 manifest 的备份。 */
export function cleanupInterruptedBackups(directory) {
  const dir = path.resolve(directory);
  const removed = [];
  let names;
  try { names = fs.readdirSync(dir); } catch { return { directory: dir, removed, bytes: 0 }; }
  let bytes = 0;
  for (const name of names) {
    if (!name.endsWith('.db.tmp') && !name.endsWith('.tmp')) continue;
    const file = path.join(dir, name);
    const size = safeSize(file);
    try {
      fs.rmSync(file, { force: true });
      dropSidecars(file);
      removed.push(name);
      bytes += size;
    } catch { /* 占用中：留给下次 */ }
  }
  return { directory: dir, removed, bytes };
}

function safeSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

/** 恢复演练记录写回 manifest（元数据；失败时返回 false，不改变恢复结论）。 */
function recordRestore(sourceFile, entry) {
  const manifestFile = `${sourceFile}.json`;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.restores = [...(manifest.restores ?? []), entry];
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

// ── Staged multi-asset restore (data snapshot: backup-data / restore-data) ──

/**
 * Refuse destructive restore when a target SQLite database is still open or
 * was not cleanly closed. On Windows an open connection also makes rename fail;
 * we probe first with an exclusive locking-mode transaction and the shared
 * db_meta.clean_shutdown flag so nothing is moved before the check passes.
 */
export function assertDatabaseClosedForRestore(file, { open = openHandle } = {}) {
  const target = path.resolve(file);
  if (!fs.existsSync(target)) return { ok: true, exists: false, target };
  // Windows: SQLite opens handles without FILE_SHARE_DELETE, so an open
  // connection (even idle in rollback-journal mode) makes rename fail with
  // EBUSY. Probe by rename-and-rename-back; this never opens the database and
  // therefore cannot checkpoint/delete the old -wal/-shm before staging.
  const probeName = `${target}.restore-lockprobe-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
  try {
    fs.renameSync(target, probeName);
  } catch (error) {
    const busy = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(String(error?.code));
    throw StorageError('STORAGE_RESTORE_REFUSED', {
      detail: {
        target,
        reason: busy ? 'database-in-use' : 'database-lock-check-failed',
        error: String(error?.message ?? error),
        hint: 'another connection/process holds the database; close it before restore',
      },
    });
  }
  try {
    fs.renameSync(probeName, target);
  } catch (error) {
    try { fs.renameSync(probeName, target); } catch { /* manual recovery needed */ }
    throw StorageError('STORAGE_RESTORE_REFUSED', {
      detail: {
        target, reason: 'database-lock-probe-restore-failed',
        error: String(error?.message ?? error), probeName,
        hint: 'database file was temporarily renamed for the handle probe; restore the original name manually',
      },
    });
  }
  let handle = null;
  try {
    // Read-only open never checkpoints or removes sidecars; it checks the shared
    // clean_shutdown flag (and active WAL locks on POSIX report busy/readonly).
    handle = open(target, { readOnly: true, timeout: 0 });
    let cleanFlag = null;
    let dbMetaExists = false;
    try {
      dbMetaExists = Boolean(prepareHandle(handle,
        "select name from sqlite_master where type='table' and name='db_meta'").get());
      if (dbMetaExists) {
        const row = prepareHandle(handle, "select value from db_meta where key='clean_shutdown'").get();
        if (row) cleanFlag = String(row.value);
      }
    } catch (error) {
      if (/not a database|malformed/i.test(String(error?.message ?? error))) {
        return { ok: true, exists: true, target, notSqlite: true };
      }
      if (/locked|busy/i.test(String(error?.message ?? error)) || [5, 6].includes(Number(error?.errcode))) {
        throw StorageError('STORAGE_RESTORE_REFUSED', {
          detail: { target, reason: 'database-in-use', error: String(error?.message ?? error) },
        });
      }
      throw error;
    }
    if (dbMetaExists && cleanFlag !== null && cleanFlag !== '1') {
      throw StorageError('STORAGE_RESTORE_REFUSED', {
        detail: {
          target, reason: 'database-not-cleanly-closed', cleanShutdown: cleanFlag,
          hint: 'close all application/database connections before restoring',
        },
      });
    }
    return { ok: true, exists: true, target, cleanShutdown: cleanFlag };
  } finally {
    if (handle) { try { closeHandle(handle); } catch { /* probe handle */ } }
  }
}

export function dataRestoreIntentFile(targetDir) {
  const resolved = path.resolve(targetDir);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.restore-data-intent.json`);
}

function safeRelativePath(root, relative) {
  const value = String(relative ?? '');
  if (!value || path.isAbsolute(value)) {
    throw StorageError('STORAGE_RESTORE_REFUSED', { detail: { reason: 'invalid-relative-path', relative: value } });
  }
  const normalized = value.replaceAll('\\', '/');
  if (normalized.split('/').some(part => part === '..' || part === '')) {
    throw StorageError('STORAGE_RESTORE_REFUSED', { detail: { reason: 'path-escape', relative: value } });
  }
  const resolved = path.resolve(root, normalized);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep)) {
    throw StorageError('STORAGE_RESTORE_REFUSED', { detail: { reason: 'path-escape', relative: value } });
  }
  return resolved;
}

function verifyStagedAsset(asset, stagedFile, expected = asset.integrity ?? {}) {
  if (asset.type === ASSET_TYPES.DIRECTORY) {
    const hashed = sha256Directory(stagedFile);
    if (expected.sha256 !== hashed.sha256 || expected.bytes !== hashed.bytes
      || (expected.files !== undefined && expected.files !== hashed.files)) {
      throw StorageError('STORAGE_BACKUP_INVALID', {
        detail: { phase: 'verify_staged', asset: asset.id, relativePath: asset.relativePath, reason: 'directory sha256 mismatch' },
      });
    }
    return;
  }
  const hashed = hashFile(stagedFile);
  if (expected.sha256 !== hashed.sha256 || (expected.bytes !== undefined && expected.bytes !== hashed.bytes)) {
    throw StorageError('STORAGE_BACKUP_INVALID', {
      detail: { phase: 'verify_staged', asset: asset.id, relativePath: asset.relativePath, reason: 'file sha256 mismatch' },
    });
  }
  if (asset.type === ASSET_TYPES.SQLITE) {
    const info = inspectSqliteSnapshot(stagedFile, { cleanupSidecars: true });
    if (info.integrity !== 'ok') {
      throw StorageError('STORAGE_BACKUP_INVALID', {
        detail: { phase: 'verify_staged', asset: asset.id, relativePath: asset.relativePath, reason: `sqlite integrity_check: ${info.integrity}` },
      });
    }
    for (const [table, count] of Object.entries(asset.sqlite?.counts ?? {})) {
      if (typeof count !== 'number') continue;
      if (Number(info.counts[table]) !== count) {
        throw StorageError('STORAGE_BACKUP_INVALID', {
          detail: { phase: 'verify_staged', asset: asset.id, relativePath: asset.relativePath, reason: `sqlite count mismatch ${table}` },
        });
      }
    }
  }
}

/**
 * Restore a verified multi-asset snapshot from sourceDir into targetDir via
 * same-filesystem staging + intent + rename swap. All assets are verified
 * before anything destructive happens; on any failure all swapped assets are
 * rolled back to their original files (including old WAL/SHM sidecars).
 * Credential assets are never read/copied or deleted.
 */
export async function restoreDataSnapshot({
  sourceDir, targetDir, manifest, overwrite = false, now = () => Date.now(), verifySource = true,
} = {}) {
  if (!sourceDir || !targetDir || !manifest) {
    throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: !sourceDir ? 'sourceDir' : (!targetDir ? 'targetDir' : 'manifest') } });
  }
  if (manifest.schemaVersion !== BACKUP_ARCHIVE_SCHEMA_VERSION) {
    throw StorageError('STORAGE_BACKUP_INVALID', { detail: { phase: 'manifest', reason: `unsupported schemaVersion ${manifest.schemaVersion}` } });
  }
  const source = path.resolve(sourceDir);
  const target = path.resolve(targetDir);
  if (verifySource) {
    const check = verifySnapshotManifest(manifest, { directory: source });
    if (!check.ok) {
      throw StorageError('STORAGE_BACKUP_INVALID', { detail: { phase: 'verify_source', problems: check.problems } });
    }
  }

  const targetExistsBefore = fs.existsSync(target);
  const nonEmpty = targetExistsBefore && fs.readdirSync(target).length > 0;
  if (nonEmpty && !overwrite) {
    throw StorageError('STORAGE_RESTORE_REFUSED', {
      detail: { target, reason: 'target directory is not empty; explicit overwrite/--force is required' },
    });
  }

  const startedAt = now();
  const stamp = isoStamp(startedAt);
  const parent = path.dirname(target);
  const intentFile = dataRestoreIntentFile(target);
  const allAssets = Array.isArray(manifest.assets) ? manifest.assets : [];
  const restoreAssets = allAssets
    .filter(asset => asset.present && asset.backedUp
      && asset.contentPolicy !== 'never-read'
      && asset.integrity?.mode !== ASSET_INTEGRITY.METADATA_ONLY)
    .sort((a, b) => (a.restoreOrder - b.restoreOrder) || a.relativePath.localeCompare(b.relativePath));
  const preservedAssets = allAssets.filter(asset => !restoreAssets.includes(asset));

  const seen = new Set();
  for (const asset of restoreAssets) {
    const rel = String(asset.relativePath).replaceAll('\\', '/');
    if (seen.has(rel)) {
      throw StorageError('STORAGE_RESTORE_REFUSED', { detail: { reason: 'duplicate-asset-path', relativePath: rel } });
    }
    seen.add(rel);
    safeRelativePath(target, rel);
  }
  // Preflight: refusal before any destructive step when DB is open/unclean.
  for (const asset of restoreAssets) {
    if (asset.type !== ASSET_TYPES.SQLITE) continue;
    assertDatabaseClosedForRestore(safeRelativePath(target, asset.relativePath));
  }

  fs.mkdirSync(parent, { recursive: true });
  const stagingDir = path.join(parent, `.${path.basename(target)}.restore-${stamp}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
  const stagedNew = path.join(stagingDir, 'new');
  const stagedOld = path.join(stagingDir, 'old');
  fs.mkdirSync(stagedNew, { recursive: true });
  fs.mkdirSync(stagedOld, { recursive: true });

  try {
    for (const asset of restoreAssets) {
      const rel = String(asset.relativePath).replaceAll('\\', '/');
      const from = path.join(source, rel);
      const to = path.join(stagedNew, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (asset.type === ASSET_TYPES.DIRECTORY) fs.cpSync(from, to, { recursive: true });
      else fs.copyFileSync(from, to);
      verifyStagedAsset(asset, to);
      if (asset.type === ASSET_TYPES.SQLITE) {
        // Verify-copy may leave empty sidecars; never restore them.
        for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(`${to}${suffix}`, { force: true });
      }
    }
  } catch (error) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw error;
  }

  if (!targetExistsBefore) fs.mkdirSync(target, { recursive: true });
  const plan = restoreAssets.map(asset => {
    const rel = String(asset.relativePath).replaceAll('\\', '/');
    const targetPath = safeRelativePath(target, rel);
    const oldPath = `${targetPath}.pre-restore-${stamp}`;
    const hadOld = fs.existsSync(targetPath);
    const sidecars = asset.type === ASSET_TYPES.SQLITE
      ? ['-wal', '-shm'].filter(suffix => fs.existsSync(`${targetPath}${suffix}`))
        .map(suffix => ({ suffix, oldPath: `${oldPath}${suffix}` }))
      : [];
    return {
      relativePath: rel,
      type: asset.type,
      integrity: asset.integrity,
      sqlite: asset.sqlite ?? null,
      targetPath,
      oldPath,
      hadOld,
      sidecars,
    };
  });

  const serializeIntentAssets = () => plan.map(item => ({
    relativePath: item.relativePath,
    type: item.type,
    sha256: item.integrity?.sha256 ?? null,
    hadOld: item.hadOld,
    oldPath: path.relative(parent, item.oldPath).replaceAll('\\', '/'),
    sidecars: item.sidecars.map(sc => ({
      suffix: sc.suffix, oldPath: path.relative(parent, sc.oldPath).replaceAll('\\', '/'),
    })),
  }));
  const intentBase = {
    formatVersion: DATA_RESTORE_INTENT_FORMAT,
    kind: 'data-snapshot',
    targetDir: target,
    stagingDir: path.relative(parent, stagingDir).replaceAll('\\', '/'),
    startedAt,
    assets: serializeIntentAssets(),
  };
  const stagedIntent = writeRestoreIntentResult(intentFile, { ...intentBase, phase: 'staged' });
  if (!stagedIntent.ok) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
    if (!targetExistsBefore) try { fs.rmdirSync(target); } catch { /* not empty/absent */ }
    throw StorageError('STORAGE_RESTORE_REFUSED', {
      detail: {
        target, phase: 'restore-intent', reason: 'restore intent could not be persisted before destructive swap',
        intentFile, intentError: stagedIntent.error,
      },
      cause: stagedIntent.cause,
    });
  }

  const swapped = [];
  try {
    for (const item of plan) {
      fs.mkdirSync(path.dirname(item.targetPath), { recursive: true });
      if (fs.existsSync(item.targetPath)) fs.renameSync(item.targetPath, item.oldPath);
      if (item.type === ASSET_TYPES.SQLITE) {
        for (const suffix of ['-wal', '-shm']) {
          const sidecar = `${item.targetPath}${suffix}`;
          if (!fs.existsSync(sidecar)) continue;
          const oldSidecar = `${item.oldPath}${suffix}`;
          fs.renameSync(sidecar, oldSidecar);
          if (!item.sidecars.some(entry => entry.suffix === suffix)) {
            item.sidecars.push({ suffix, oldPath: oldSidecar });
          }
        }
      }
      const newPath = path.join(stagedNew, item.relativePath);
      fs.renameSync(newPath, item.targetPath);
      swapped.push(item);
      writeRestoreIntentResult(intentFile, {
        ...intentBase, assets: serializeIntentAssets(),
        phase: 'swapping', swapped: swapped.map(entry => entry.relativePath), current: item.relativePath,
      });
    }

    // Post-verify restored targets before declaring success.
    for (const asset of restoreAssets) {
      const rel = String(asset.relativePath).replaceAll('\\', '/');
      const restored = safeRelativePath(target, rel);
      verifyStagedAsset(asset, restored);
      if (asset.type === ASSET_TYPES.SQLITE) {
        for (const suffix of ['-wal', '-shm']) {
          if (fs.existsSync(`${restored}${suffix}`)) {
            throw StorageError('STORAGE_RESTORE_REFUSED', {
              detail: { target, phase: 'verify-restored', asset: asset.id, reason: `stale sidecar remained: ${path.basename(restored)}${suffix}` },
            });
          }
        }
      }
    }
    const completed = writeRestoreIntentResult(intentFile, { ...intentBase, phase: 'completed', finishedAt: now() });
    if (completed.ok) {
      const cleanup = safeRemove(intentFile);
      if (cleanup) { /* warnings recorded below */ }
    }
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* leftover staging is inert */ }
    return {
      ok: true,
      targetDir: target,
      restored: plan.map(item => ({
        relativePath: item.relativePath,
        type: item.type,
        sha256: item.integrity?.sha256 ?? null,
        restoredFrom: path.join(source, item.relativePath),
      })),
      preserved: preservedAssets.map(asset => ({
        id: asset.id, relativePath: asset.relativePath, contentPolicy: asset.contentPolicy,
        reason: asset.contentPolicy === 'never-read' ? 'credential-path-never-read' : 'not-backup-content',
      })),
      quarantine: plan.filter(item => item.hadOld || item.sidecars.length > 0).map(item => ({
        relativePath: item.relativePath,
        oldPath: item.oldPath,
        sidecars: item.sidecars.map(entry => entry.oldPath),
      })),
      intentFile,
      restoredOrder: plan.map(item => item.relativePath),
      durationMs: now() - startedAt,
    };
  } catch (error) {
    // Roll back every asset that may have been touched; keep old files/DBs intact.
    const rollbackFailures = [];
    for (let index = plan.length - 1; index >= 0; index -= 1) {
      const item = plan[index];
      const wasSwapped = swapped.includes(item);
      try {
        if (!item.hadOld) {
          if (wasSwapped && fs.existsSync(item.targetPath)) {
            const failedPath = path.join(stagedOld, `failed-${index}-${path.basename(item.targetPath)}`);
            fs.mkdirSync(path.dirname(failedPath), { recursive: true });
            fs.renameSync(item.targetPath, failedPath);
          }
          for (const suffix of ['-wal', '-shm']) {
            const sidecar = `${item.targetPath}${suffix}`;
            if (wasSwapped && fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true });
          }
          // Original had no database file, but may have had old sidecars that
          // were moved into quarantine during the swap: put them back on rollback.
          for (const sidecar of item.sidecars) {
            if (fs.existsSync(sidecar.oldPath)) fs.renameSync(sidecar.oldPath, `${item.targetPath}${sidecar.suffix}`);
          }
          continue;
        }
        if (!fs.existsSync(item.oldPath)) {
          if (wasSwapped) rollbackFailures.push({ relativePath: item.relativePath, reason: 'old-copy-missing' });
          continue;
        }
        if (wasSwapped && fs.existsSync(item.targetPath)) {
          const failedPath = path.join(stagedOld, `failed-${index}-${path.basename(item.targetPath)}`);
          fs.mkdirSync(path.dirname(failedPath), { recursive: true });
          fs.renameSync(item.targetPath, failedPath);
        }
        fs.renameSync(item.oldPath, item.targetPath);
        for (const sidecar of item.sidecars) {
          if (fs.existsSync(sidecar.oldPath)) fs.renameSync(sidecar.oldPath, `${item.targetPath}${sidecar.suffix}`);
        }
      } catch (rollbackError) {
        rollbackFailures.push({ relativePath: item.relativePath, reason: String(rollbackError?.message ?? rollbackError) });
      }
    }
    const rolledBack = rollbackFailures.length === 0;
    const failureDetail = {
      target,
      phase: error?.detail?.phase ?? 'restore',
      reason: error?.detail?.reason ?? error?.message ?? String(error),
      rolledBack,
      intentFile,
      ...(rolledBack ? {} : { rollbackFailures }),
      ...(error?.detail?.problems ? { problems: error.detail.problems } : {}),
    };
    if (rolledBack) {
      writeRestoreIntentResult(intentFile, {
        ...intentBase, phase: 'rolled-back', assets: serializeIntentAssets(),
        reason: failureDetail.reason, finishedAt: now(),
      });
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
      if (!targetExistsBefore) { try { fs.rmdirSync(target); } catch { /* may contain unrelated files */ } }
    } else {
      writeRestoreIntentResult(intentFile, {
        ...intentBase, phase: 'failed', assets: serializeIntentAssets(),
        reason: failureDetail.reason, finishedAt: now(),
      });
    }
    throw StorageError('STORAGE_RESTORE_REFUSED', { detail: failureDetail, cause: error });
  }
}

/** Clean/recover an interrupted multi-asset restore intent. */
export function recoverInterruptedDataRestore(targetDir, { now = () => Date.now() } = {}) {
  const target = path.resolve(String(targetDir));
  const intentFile = dataRestoreIntentFile(target);
  const result = { targetDir: target, action: 'none', intent: null, details: {} };
  if (!fs.existsSync(intentFile)) return result;
  let intent = null;
  try { intent = JSON.parse(fs.readFileSync(intentFile, 'utf8')); }
  catch { intent = { phase: 'unreadable' }; }
  result.intent = intent;
  if (!intent || !['staged', 'swapping', 'completed', 'rolled-back', 'failed', 'unreadable'].includes(intent.phase)) {
    result.action = 'manual';
    result.details = { reason: 'data-restore-intent-unknown-phase', intentFile };
    return result;
  }
  const parent = path.dirname(target);
  const stagingDir = intent.stagingDir ? path.resolve(parent, intent.stagingDir) : null;
  if (intent.phase === 'completed' || intent.phase === 'rolled-back') {
    const cleanup = safeRemove(intentFile);
    if (stagingDir) { try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    result.action = cleanup ? 'manual' : 'cleaned';
    result.details = { phase: intent.phase, cleanupError: cleanup?.error ?? null };
    return result;
  }
  if (intent.phase === 'unreadable' || intent.phase === 'failed') {
    result.action = 'manual';
    result.details = {
      reason: intent.phase === 'unreadable' ? 'data-restore-intent-unreadable' : 'data-restore-intent-failed',
      intentFile,
      hint: 'inspect files/quarantine paths before manual recovery; nothing was auto-modified',
    };
    return result;
  }
  // staged/swapping: roll back assets using old copies.
  const failures = [];
  const assets = Array.isArray(intent.assets) ? [...intent.assets].reverse() : [];
  for (const asset of assets) {
    try {
      const targetPath = safeRelativePath(target, asset.relativePath);
      const oldPath = asset.oldPath ? path.resolve(parent, asset.oldPath) : null;
      if (asset.hadOld) {
        if (!oldPath || !fs.existsSync(oldPath)) {
          if (fs.existsSync(targetPath)) {
            // target present but old copy missing: keep as manual unless it matches new sha
            if (!asset.sha256 || hashFile(targetPath).sha256 !== asset.sha256) {
              failures.push({ relativePath: asset.relativePath, reason: 'old-copy-missing' });
            }
          }
          continue;
        }
        if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { recursive: true, force: true });
        fs.renameSync(oldPath, targetPath);
        for (const sidecar of asset.sidecars ?? []) {
          const oldSidecar = path.resolve(parent, sidecar.oldPath);
          if (fs.existsSync(oldSidecar)) fs.renameSync(oldSidecar, `${targetPath}${sidecar.suffix}`);
        }
      } else if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { recursive: true, force: true });
      }
    } catch (error) {
      failures.push({ relativePath: asset.relativePath, reason: String(error?.message ?? error) });
    }
  }
  if (failures.length) {
    result.action = 'manual';
    result.details = { failures, intentFile };
    return result;
  }
  writeRestoreIntentResult(intentFile, { ...intent, phase: 'rolled-back', finishedAt: now() });
  safeRemove(intentFile);
  if (stagingDir) { try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  result.action = 'rolled-back';
  result.details = { restoredAssets: assets.map(item => item.relativePath) };
  return result;
}

/** 列出目录下带 manifest 的备份（按创建时间倒序）。 */
export function listBackups(directory) {
  const dir = path.resolve(directory);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(name => name.endsWith('.db') && fs.existsSync(path.join(dir, `${name}.json`)))
    .map(name => {
      const file = path.join(dir, name);
      let manifest = null;
      try { manifest = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8')); } catch { manifest = null; }
      return { file, bytes: fs.statSync(file).size, createdAt: manifest?.createdAt ?? null, manifest };
    })
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}
