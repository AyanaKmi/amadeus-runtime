// 完整性检查与容量读数。
//
// - quick_check：启动默认；integrity_check：仅在异常关闭或 quick_check 非 ok 时做；
// - 结果用 ok 布尔值表达事实，不用「没抛异常」代替判断；
// - 指标写入 storage_metrics，供后续容量视图复用（S5 才开启采集任务）。

import { StorageError, wrapSqliteError } from './errors.js';

function normalizeCheck(rows, key) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: false, result: 'no rows returned' };
  }
  if (rows.length === 1) {
    const value = rows[0][key];
    return { ok: value === 'ok', result: String(value) };
  }
  return { ok: false, result: rows.map(row => String(row[key])).join('; ') };
}

/** PRAGMA quick_check（较快，发现页级问题）。 */
export function quickCheck(db) {
  const startedAt = Date.now();
  try {
    const rows = db.prepare('pragma quick_check').all();
    return { ...normalizeCheck(rows, 'quick_check'), ms: Date.now() - startedAt, kind: 'quick_check' };
  } catch (error) {
    throw wrapSqliteError(error, { detail: { phase: 'quick_check' } });
  }
}

/** PRAGMA integrity_check（全量；大库耗时，按需调用）。 */
export function integrityCheck(db) {
  const startedAt = Date.now();
  try {
    const rows = db.prepare('pragma integrity_check').all();
    return { ...normalizeCheck(rows, 'integrity_check'), ms: Date.now() - startedAt, kind: 'integrity_check' };
  } catch (error) {
    throw wrapSqliteError(error, { detail: { phase: 'integrity_check' } });
  }
}

/** 外键孤儿（真外键只在聚合内使用）。 */
export function foreignKeyViolations(db) {
  try {
    return db.prepare('pragma foreign_key_check').all();
  } catch (error) {
    throw wrapSqliteError(error, { detail: { phase: 'foreign_key_check' } });
  }
}

/**
 * 启动/备份前健康断言。
 *
 * @param {object} opts
 * @param {boolean} [opts.full] 是否直接做全量检查
 * @param {boolean} [opts.uncleanShutdown] 上次是否异常关闭（异常时升级为全量）
 * @param {number} [opts.quickCheckBudgetMs=2000] quick_check 超预算时只记录，不重复执行
 */
export function assertHealthy(db, { full = false, uncleanShutdown = false, quickCheckBudgetMs = 2000 } = {}) {
  const quick = quickCheck(db);
  if (!quick.ok) {
    const deep = integrityCheck(db);
    throw StorageError('STORAGE_INTEGRITY_FAILED', {
      detail: { stage: 'quick_check', quick, deep, hint: '停止写入，按 docs/design/config-state.md §5.2 从备份恢复' },
    });
  }
  if (full || uncleanShutdown) {
    const deep = integrityCheck(db);
    if (!deep.ok) {
      throw StorageError('STORAGE_INTEGRITY_FAILED', {
        detail: { stage: 'integrity_check', deep },
      });
    }
    return { ok: true, quick, deep, slow: quick.ms > quickCheckBudgetMs };
  }
  return { ok: true, quick, deep: null, slow: quick.ms > quickCheckBudgetMs };
}

/** 基础表行数（基础设施表；业务表由各域自己统计）。 */
export function tableCounts(db) {
  const tables = db.prepare(
    "select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name",
  ).all().map(row => row.name);
  const counts = {};
  for (const table of tables) {
    try {
      counts[table] = Number(db.prepare(`select count(*) as c from "${table.replaceAll('"', '""')}"`).get().c);
    } catch (error) {
      throw wrapSqliteError(error, { detail: { phase: 'table_counts', table } });
    }
  }
  return counts;
}

/**
 * 采集一次容量指标并写入 storage_metrics。
 * S1 只提供可调用能力，不启动定时任务。
 */
export async function captureMetrics(db, { takenAt = Date.now() } = {}) {
  const stats = db.stats();
  const rows = [
    { metric: 'db_bytes', target: 'amadeus', value: stats.dbBytes },
    { metric: 'wal_bytes', target: 'amadeus', value: stats.walBytes },
  ];
  const counts = tableCounts(db);
  for (const [name, count] of Object.entries(counts)) {
    rows.push({ metric: 'table_rows', target: name, value: count });
  }
  await db.tx(() => {
    const stmt = db.prepare('insert or replace into storage_metrics(taken_at, metric, target, value) values(?, ?, ?, ?)');
    for (const row of rows) stmt.run(takenAt, row.metric, row.target, row.value);
  });
  return { takenAt, rows: rows.length, metrics: rows };
}
