// 生命周期治理入口（S5）：策略、计划、执行、归档恢复、容量与引用视图。
//
// 使用方式（业务/HTTP/CLI 都从这里取能力，不直接碰 SQL）：
//   const lifecycle = createLifecycle(db, { dataDir, getConfig });
//   lifecycle.capacity()          → 容量视图（各领域行数/字节/WAL/外置目录/备份）
//   lifecycle.references()        → 跨领域引用检查
//   lifecycle.plan({ overrides }) → 只读计划（dry-run 预览）
//   lifecycle.apply({ dryRun })   → 执行（默认 dryRun）
//   lifecycle.resume()            → 处理中断的运行
//   lifecycle.archives()/restore()→ 归档列表与恢复

import path from 'node:path';
import { resolveLifecyclePolicy, describePolicy, LIFECYCLE_CLASS, LIFECYCLE_CONFIG_KEY } from './policy.js';
import { checkReferences } from './references.js';
import {
  buildPlan, applyPlan, buildDomainAssetInventory, resumeInterruptedRuns, listLifecycleRuns,
  lifecycleArchives, restoreLifecycleArchive,
} from './service.js';
import {
  storageHealth, domainRows, directorySizes, backupInventory,
  captureStorageSnapshot, checkpointNow,
} from '../observability.js';
import { tableCounts } from '../integrity.js';
import { listBackups } from '../backup.js';
import { recordEvent } from '../lineage/audit.js';

export {
  LIFECYCLE_CLASS,
  LIFECYCLE_CONFIG_KEY,
  resolveLifecyclePolicy,
  describePolicy,
  checkReferences,
  buildPlan,
  applyPlan,
  buildDomainAssetInventory,
  resumeInterruptedRuns,
  listLifecycleRuns,
  lifecycleArchives,
  restoreLifecycleArchive,
};

/** 从配置里取生命周期策略（config.lifecycle），未配置时用默认值。 */
export function lifecyclePolicyFromConfig(getConfig) {
  let overrides = {};
  try { overrides = getConfig?.()?.[LIFECYCLE_CONFIG_KEY] ?? {}; } catch { overrides = {}; }
  return resolveLifecyclePolicy(overrides);
}

/**
 * 容量视图：解释「空间被什么占用、为什么保留、可以清理什么」。
 * 只读；不触发 checkpoint、不写库。
 */
export function capacityView(db, { dataDir = null, backupDir = null, policy = null } = {}) {
  const resolved = policy ?? resolveLifecyclePolicy({});
  // 表行数只统计一次：过去 storageHealth(rows) + tableCounts + domainRows 对同一批表跑 3 遍。
  const health = storageHealth(db, { rows: false, backupDir: null, dataDir: null });
  const counts = tableCounts(db);
  const domains = domainRows(db, { counts });
  // 备份目录只盘点一次：过去连续 3 次 + storageHealth 内 1 次 = 4 次 readdir/manifest 解析。
  const inventory = backupDir ? backupInventory(backupDir) : null;
  const perDomain = Object.entries(domains.domains).map(([domain, entry]) => ({
    domain,
    rows: entry.rows,
    tables: entry.tables,
  }));
  const tables = Object.entries(counts)
    .map(([table, rows]) => ({ table, rows }))
    .sort((a, b) => b.rows - a.rows);
  const external = dataDir ? (() => {
    const names = ['sessions', 'messages', 'personal-tasks', 'memory', 'profiles', 'growth', 'corpus',
      'diagnostics', 'traces', 'logs', 'usage-days', 'backups', 'archive', 'growth-traces', 'video-cache', 'artifacts', 'files'];
    // 一次遍历同时得到根目录与各一级子目录：过去每个目录各走一遍（19 次）。
    const sizes = directorySizes(dataDir, names);
    return {
      root: sizes.root,
      directories: names
        .map(name => ({ name, ...sizes.byName[name] }))
        .filter(item => item.bytes > 0)
        .sort((a, b) => b.bytes - a.bytes),
    };
  })() : null;
  return {
    capturedAt: health.capturedAt,
    database: {
      file: health.file,
      dbBytes: health.dbBytes,
      walBytes: health.walBytes,
      shmBytes: health.shmBytes,
      freelistBytes: health.freelistBytes,
      pageCount: health.pageCount,
      pageSize: health.pageSize,
      journalMode: health.journalMode,
      schema: health.schema?.components ?? null,
    },
    domains: perDomain,
    tables,
    totals: { tableRows: Object.values(counts).reduce((sum, value) => sum + Number(value), 0) },
    external,
    backups: backupDir ? {
      dir: backupDir,
      count: inventory.complete?.length ?? 0,
      last: inventory.lastBackup ?? null,
      incomplete: inventory.incomplete?.length ?? 0,
    } : null,
    policy: describePolicy(resolved),
    wal: health.wal,
  };
}

/** 构造面向应用的生命周期服务（不启动后台任务；由调用方决定何时扫描/执行）。 */
export function createLifecycle(db, { dataDir = null, getConfig = null, now = () => Date.now() } = {}) {
  const policy = () => lifecyclePolicyFromConfig(getConfig);
  const domainReport = (at = now()) => {
    let cfg = {};
    try { cfg = getConfig?.() ?? {}; } catch { cfg = {}; }
    return buildDomainAssetInventory({
      dataDir, db,
      archiveRoot: typeof cfg.artifactDelivery?.archiveRoot === 'string' ? cfg.artifactDelivery.archiveRoot : null,
      jobRecordDays: cfg.avtool?.jobRecordDays ?? 30,
      now: at,
    });
  };
  const audit = (event) => {
    try { return recordEvent(db, event); } catch { return { recorded: false }; }
  };
  return {
    get policyKey() { return LIFECYCLE_CONFIG_KEY; },
    policy,
    describe: () => describePolicy(policy()),
    capacity: ({ backupDir = dataDir ? path.join(dataDir, 'backups') : null } = {}) =>
      capacityView(db, { dataDir, backupDir, policy: policy() }),
    references: () => checkReferences(db, { now: now() }),
    plan: ({ overrides = {}, includeFiles = true } = {}) => {
      // Plan/preview is strictly read-only: no audit row is written here.
      let cfg = {};
      try { cfg = getConfig?.() ?? {}; } catch { cfg = {}; }
      return buildPlan(db, {
        dataDir, policy: { ...policy(), ...overrides }, now: now(), includeFiles,
        archiveRoot: typeof cfg.artifactDelivery?.archiveRoot === 'string' ? cfg.artifactDelivery.archiveRoot : null,
        jobRecordDays: cfg.avtool?.jobRecordDays ?? 30,
      });
    },
    // Read-only per-domain file/media lifecycle inventory (dry-run only; never deletes).
    domainAssets: () => domainReport(),
    apply: async (plan, { dryRun = policy().dryRunDefault, overrides = {} } = {}) => {
      const effectivePlan = plan ?? buildPlan(db, { dataDir, policy: { ...policy(), ...overrides }, now: now() });
      const result = await applyPlan(db, effectivePlan, {
        dryRun, dataDir, batchSize: policy().batchSize, now: now(),
      });
      if (dryRun) return result;
      for (const item of result.results ?? []) {
        if ((item.deleted ?? 0) === 0 && (item.archived ?? 0) === 0) continue;
        const base = {
          domain: 'maintenance', objectType: 'item', objectId: `${result.runId}:${item.id}`,
          objects: [{ uid: `maintenance:item:${result.runId}:${item.id}`, role: 'target' }],
          purpose: dryRun ? 'lifecycle-dry-run' : 'lifecycle-apply',
          target: item.action ?? null, result: item.stopped ? 'partial' : 'ok',
          bytesDelta: item.deleted || item.archived ? -Number(item.bytes ?? 0) : null,
          detail: {
            item: item.id, action: item.action, deleted: item.deleted ?? 0, archived: item.archived ?? 0,
            dryRun, halted: result.halted === true,
          },
          at: result.finishedAt ?? now(),
        };
        if ((item.archived ?? 0) > 0) {
          audit({
            ...base, operation: 'ARCHIVE',
            dedupeKey: `lifecycle:archive:${result.runId}:${item.id}:${dryRun ? 'dry' : 'real'}`,
          });
        }
        if ((item.deleted ?? 0) > 0) {
          audit({
            ...base, operation: 'DELETE',
            dedupeKey: `lifecycle:delete:${result.runId}:${item.id}:${dryRun ? 'dry' : 'real'}`,
          });
        }
      }
      audit({
        operation: 'SCHEDULE', domain: 'maintenance', objectType: 'run', objectId: result.runId,
        objects: [{ uid: `maintenance:run:${result.runId}`, role: 'target' }],
        purpose: dryRun ? 'lifecycle-dry-run-complete' : 'lifecycle-run-complete',
        result: result.ok ? 'ok' : (result.halted ? 'partial' : 'failed'),
        detail: { dryRun, halted: result.halted === true, scanned: result.scanned, changed: result.changed, archive: result.archive },
        dedupeKey: `lifecycle:run:${result.runId}:${dryRun ? 'dry' : 'real'}`,
        at: result.finishedAt ?? now(),
      });
      return result;
    },
    resume: () => resumeInterruptedRuns(db, { now: now() }),
    runs: ({ limit = 20 } = {}) => listLifecycleRuns(db, { limit }),
    archives: () => lifecycleArchives({ dataDir, policy: policy() }),
    restore: ({ runId, only = null }) => {
      const result = restoreLifecycleArchive({ db, dataDir, policy: policy(), runId, only });
      audit({
        operation: 'RESTORE', domain: 'maintenance', objectType: 'run', objectId: String(runId),
        objects: [{ uid: `maintenance:run:${runId}`, role: 'target' }],
        purpose: 'lifecycle-restore', target: dataDir ? `${dataDir}/archive` : null,
        result: result.ok ? 'ok' : 'failed', detail: { only, restored: result.restored ?? null, errors: result.errors ?? null },
        dedupeKey: `lifecycle:restore:${runId}:${now()}`, at: now(),
      });
      return result;
    },
    /** 显式维护动作（不是生命周期清理）：检查点与指标采样。 */
    checkpoint: ({ mode = 'TRUNCATE' } = {}) => checkpointNow(db, { mode, now }),
    snapshot: () => captureStorageSnapshot(db, { dataDir, backupDir: dataDir ? path.join(dataDir, 'backups') : null, now }),
    backups: ({ backupDir = dataDir ? path.join(dataDir, 'backups') : null } = {}) => ({ list: backupDir ? listBackups(backupDir) : [], inventory: backupDir ? backupInventory(backupDir) : null }),
  };
}
