// SQLite 运行观测（S3b-P0）。
//
// 目标：让「库有多大、WAL 有多高、有没有锁等待、迁移到哪一版、备份/恢复多久、
// 哪些产物没走完」可以用一个调用拿到，并落进 core@3 的 storage_metrics /
// storage_events 表，供 HTTP 状态接口、CLI 与后续 S5 容量视图复用。
//
// 边界：
// - 本模块不启动定时任务（采集由调用方决定节奏：启动、关闭、备份前后、维护任务）；
// - 不执行 checkpoint/vacuum，除非调用方显式要求（checkpointNow / vacuumNow）；
// - 指标写入失败不抛给业务路径：观测不能反过来打断业务。

import fs from 'node:fs';
import path from 'node:path';
import { StorageError, wrapSqliteError } from './errors.js';
import { readSchemaVersion } from './migrations.js';
import {
  storageCounters,
  noteCheckpoint,
} from './counters.js';
import { SINGLE_DB_BACKUP_FILE_PATTERN } from './backup-manifest.js';

/**
 * 表 → 领域。用于按领域统计行数（S5 容量视图与领域导出都要用同一张映射）。
 * 新增业务表时必须登记，否则容量视图会漏掉它（`unmappedTables` 会显式报告）。
 */
export const DOMAIN_TABLES = Object.freeze({
  sessions: ['sessions', 'session_protection', 'session_usage_events', 'session_effect_facts'],
  chat: ['chats', 'chat_messages', 'forward_records', 'outbound_ledger', 'chat_read_rules'],
  tasks: ['tasks'],
  reminder: ['reminders', 'reminder_occurrences', 'delivery_operations', 'delivery_items', 'delivery_attempts'],
  config: ['config_current', 'config_revisions'],
  prompt: ['prompt_snapshots'],
  // S4 认知领域：容量/行数视图必须覆盖，否则它们会掉进 unmapped（看起来像"没有这个领域"）。
  memory: ['memory_chat_meta', 'memory_members', 'memory_impressions', 'memory_impression_refs', 'memory_impression_profile', 'memory_update_state'],
  cognition: ['cognition_documents', 'cognition_document_revisions', 'cognition_index'],
  person: ['persons', 'person_account_links', 'person_names', 'person_subject_links', 'person_link_revisions', 'identity_tags'],
  context_scope: ['prompt_scopes', 'prompt_scope_includes', 'chat_context_bindings', 'chat_message_scopes', 'derived_scope_tags', 'message_visibility_overrides', 'outbound_visibility_rules'],
  media_asset: ['media_asset_blobs', 'media_assets', 'media_asset_variants', 'media_asset_refs'],
  media_queue: ['media_queue_entries'],
  core: ['db_meta', 'storage_instances', 'maintenance_locks', 'maintenance_runs', 'storage_metrics', 'storage_events',
    // S6-B：谱系 / 审计 / Artifact / 维护控制（容量视图必须覆盖，否则掉进 unmapped）。
    'lineage_objects', 'audit_events', 'audit_event_objects', 'lineage_edges',
    'artifacts', 'artifact_locations', 'artifact_references',
    'maintenance_leases', 'maintenance_schedules', 'maintenance_control', 'maintenance_alerts',
    'lineage_artifacts_meta'],
});

/** 允许写入 storage_metrics 的指标名（S3b-P0 新增项，旧的核心三项仍兼容）。 */
export const STORAGE_METRICS = Object.freeze({
  DB_BYTES: 'db_bytes',
  WAL_BYTES: 'wal_bytes',
  SHM_BYTES: 'shm_bytes',
  DIR_BYTES: 'dir_bytes',
  TABLE_ROWS: 'table_rows',
  BUSY_COUNT: 'busy_count',
  QUEUE_DEPTH: 'queue_depth',
  BACKUP_BYTES: 'backup_bytes',
  BACKUP_MS: 'backup_ms',
  RESTORE_MS: 'restore_ms',
  CHECKPOINT_FRAMES: 'checkpoint_frames',
  FREELIST_PAGES: 'freelist_pages',
});

const EVENT_LEVELS = new Set(['info', 'warn', 'error']);

function tableNames(db) {
  return db.prepare(
    "select name from sqlite_master where type='table' and name not like 'sqlite_%' order by name",
  ).all().map(row => String(row.name));
}

function safeStat(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/** 单表行数；表不存在返回 null（不为观测而创建表）。 */
export function tableRowCount(db, table) {
  try {
    const row = db.prepare(`select count(*) as c from "${String(table).replaceAll('"', '""')}"`).get();
    return Number(row.c);
  } catch {
    return null;
  }
}

/**
 * 按领域统计行数（不存在的表记 0；未登记的表放进 unmapped）。
 *
 * `counts` 可选：调用方已经用 `tableCounts(db)` 统计过全表时传入，避免对同一批表
 * 在同一个请求里再跑一遍 COUNT（capacity 视图曾经对同一批表统计 3 遍）。
 */
export function domainRows(db, { domains = DOMAIN_TABLES, counts = null } = {}) {
  const existing = new Set(counts ? Object.keys(counts) : tableNames(db));
  const mapped = new Set(Object.values(domains).flat());
  const countOf = table => (counts ? Number(counts[table] ?? 0) : (tableRowCount(db, table) ?? 0));
  const result = { domains: {}, tables: {}, unmapped: [], totalRows: 0 };
  for (const [domain, tables] of Object.entries(domains)) {
    const entry = { tables: {}, rows: 0, present: 0 };
    for (const table of tables) {
      if (!existing.has(table)) { entry.tables[table] = null; continue; }
      const count = countOf(table);
      entry.tables[table] = count;
      entry.rows += count;
      entry.present += 1;
    }
    result.domains[domain] = entry;
    result.totalRows += entry.rows;
  }
  for (const table of existing) {
    if (table === 'schema_migrations') continue;
    if (!mapped.has(table)) {
      const count = countOf(table);
      result.tables[table] = count;
      result.unmapped.push(table);
      result.totalRows += count;
    }
  }
  return result;
}

/**
 * 一次读取当前连接的健康快照。
 *
 * @param {object} db 已打开的 AmadeusDatabase
 * @param {object} [options]
 * @param {boolean} [options.rows=true] 是否统计各领域行数（大库可关闭）
 * @param {string} [options.backupDir] 备份目录（存在时汇总备份产物）
 * @param {string} [options.dataDir] 数据目录（用于 dir_bytes）
 */
export function storageHealth(db, { rows = true, backupDir = null, dataDir = null } = {}) {
  const stats = db.stats();
  let schema = null;
  try {
    const version = readSchemaVersion(db);
    schema = { components: version.components, applied: version.migrations.length };
  } catch { /* 迁移尚未执行：schema 保持 null，不代表健康 */ }

  const freelist = Number(db.prepare('pragma freelist_count').get().freelist_count ?? 0);
  const autocheckpoint = Number(db.prepare('pragma wal_autocheckpoint').get().wal_autocheckpoint ?? 0);
  const journalSizeLimit = Number(db.prepare('pragma journal_size_limit').get().journal_size_limit ?? 0);
  const walBudget = autocheckpoint > 0 ? autocheckpoint * stats.pageSize : 0;

  const health = {
    file: stats.file,
    dbBytes: stats.dbBytes,
    walBytes: stats.walBytes,
    shmBytes: stats.shmBytes,
    pageCount: stats.pageCount,
    pageSize: stats.pageSize,
    freelistPages: freelist,
    freelistBytes: freelist * stats.pageSize,
    journalMode: stats.journalMode,
    inTransaction: stats.inTransaction,
    queueDepth: stats.queueDepth,
    readOnly: stats.readOnly,
    uncleanShutdown: db.openedUncleanly,
    warnings: db.warnings,
    sqliteVersion: db.sqliteVersion,
    schema,
    wal: {
      autocheckpointFrames: autocheckpoint,
      journalSizeLimitBytes: journalSizeLimit,
      // 超过 autocheckpoint 预算的 2 倍视为「WAL 增长异常」，需要显式 checkpoint。
      overBudget: walBudget > 0 && stats.walBytes > walBudget * 2,
      bytes: stats.walBytes,
    },
    counters: storageCounters(),
    capturedAt: Date.now(),
  };
  if (rows) health.rows = domainRows(db);
  if (backupDir) health.backups = backupInventory(backupDir);
  if (dataDir) health.dirBytes = directoryBytes(dataDir);
  return health;
}

/** 目录占用（递归，最多 maxEntries 个文件后停止统计，避免大目录卡住请求）。 */
export function directoryBytes(directory, { maxEntries = 20000 } = {}) {
  let bytes = 0;
  let files = 0;
  let truncated = false;
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (files >= maxEntries) { truncated = true; return; }
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(target); continue; }
      if (!entry.isFile()) continue;
      files += 1;
      bytes += safeStat(target);
    }
  };
  walk(path.resolve(directory));
  return { bytes, files, truncated, directory: path.resolve(directory) };
}

/**
 * 一次遍历统计根目录与指定一级子目录的占用。
 *
 * capacity 视图过去对根目录 + 17 个子目录各调一次 directoryBytes，同一批文件被 stat 19 遍；
 * 这里只走一棵树，按"文件属于哪个一级子目录"归集。仍受总条目上限约束（默认 2 万），
 * 截断语义与 directoryBytes 一致（truncated=true 表示未统计完）。
 */
export function directorySizes(directory, names = [], { maxEntries = 20000 } = {}) {
  const root = path.resolve(directory);
  const wanted = new Set(names.map(String));
  const byName = {};
  for (const name of wanted) byName[name] = { bytes: 0, files: 0, truncated: false, directory: path.join(root, name) };
  const rootEntry = { bytes: 0, files: 0, truncated: false, directory: root };
  let visited = 0;
  const walk = (dir, top) => {
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const item of items) {
      if (visited >= maxEntries) { rootEntry.truncated = true; if (top) byName[top].truncated = true; return true; }
      const target = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (walk(target, top ?? (wanted.has(item.name) ? item.name : null))) return true;
        continue;
      }
      if (!item.isFile()) continue;
      visited += 1;
      const size = safeStat(target);
      rootEntry.bytes += size;
      rootEntry.files += 1;
      if (top && byName[top]) { byName[top].bytes += size; byName[top].files += 1; }
    }
    return false;
  };
  walk(root, null);
  return { root: rootEntry, byName };
}

/**
 * 备份目录盘点：完整备份（有 manifest）、未完成产物（.tmp）、恢复留档（.pre-restore-*）。
 *
 * 未完成产物不只报数量，还给 cleanup 的安全判定依据：
 * 只有「没有 manifest 且文件名以 .db.tmp 结尾」的才是中断备份残留。
 */
export function backupInventory(backupDir) {
  const dir = path.resolve(backupDir);
  const result = { directory: dir, complete: [], incomplete: [], restoreQuarantine: [], totalBytes: 0 };
  let names;
  try { names = fs.readdirSync(dir); }
  catch { return { ...result, exists: false }; }
  result.exists = true;
  for (const name of names) {
    const file = path.join(dir, name);
    const size = safeStat(file);
    if (name.endsWith('.db') && SINGLE_DB_BACKUP_FILE_PATTERN.test(name)) {
      const hasManifest = fs.existsSync(`${file}.json`);
      if (hasManifest) {
        let createdAt = null;
        let label = null;
        try {
          const manifest = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8'));
          createdAt = Number(manifest.createdAt) || null;
          label = manifest.label ?? null;
        } catch { /* manifest 损坏：仍算完整文件，由 verify 判定 */ }
        result.complete.push({ file, name, bytes: size, createdAt, label });
        result.totalBytes += size;
      } else {
        result.incomplete.push({ file, name, bytes: size, reason: 'manifest-missing' });
      }
      continue;
    }
    if (name.endsWith('.db.tmp') || name.endsWith('.tmp')) {
      result.incomplete.push({ file, name, bytes: size, reason: 'temp-leftover' });
      continue;
    }
    if (/\.pre-restore-/.test(name)) {
      result.restoreQuarantine.push({ file, name, bytes: size });
      result.totalBytes += size;
    }
  }
  result.complete.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  result.lastBackup = result.complete[0] ?? null;
  return result;
}

/** 写指标点（同 (taken_at, metric, target) 覆盖）。 */
export function recordMetrics(db, points, { takenAt = Date.now() } = {}) {
  const list = (Array.isArray(points) ? points : [points]).filter(Boolean);
  if (!list.length) return { takenAt, rows: 0 };
  return db.txSync(() => {
    const stmt = db.prepare('insert or replace into storage_metrics(taken_at, metric, target, value) values(?, ?, ?, ?)');
    let rows = 0;
    for (const point of list) {
      if (!point.metric || !point.target) continue;
      const value = Number(point.value);
      if (!Number.isFinite(value)) continue;
      stmt.run(takenAt, String(point.metric), String(point.target), value);
      rows += 1;
    }
    return { takenAt, rows };
  });
}

/** 记录存储事件（失败只返回 false，不打断业务）。 */
export function recordStorageEvent(db, { kind, code = null, target = null, level = 'info', detail = null, at = Date.now() } = {}) {
  if (!kind) return false;
  const normalizedLevel = EVENT_LEVELS.has(level) ? level : 'info';
  try {
    db.prepare('insert into storage_events(at, level, kind, code, target, detail_json) values(?, ?, ?, ?, ?, ?)')
      .run(at, normalizedLevel, String(kind), code ? String(code) : null, target ? String(target) : null,
        detail ? JSON.stringify(detail) : null);
    return true;
  } catch {
    return false;
  }
}

/** 读取关键存储事件（最近的在前）。 */
export function readStorageEvents(db, { limit = 50, since = null, kind = null, level = null } = {}) {
  const clauses = [];
  const params = [];
  if (since !== null) { clauses.push('at >= ?'); params.push(Number(since)); }
  if (kind) { clauses.push('kind = ?'); params.push(String(kind)); }
  if (level) { clauses.push('level = ?'); params.push(String(level)); }
  const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
  const rows = db.prepare(`select id, at, level, kind, code, target, detail_json from storage_events ${where} order by at desc, id desc limit ?`)
    .all(...params, Math.max(1, Math.min(1000, Number(limit) || 50)));
  return rows.map(row => ({
    id: Number(row.id),
    at: Number(row.at),
    level: row.level,
    kind: row.kind,
    code: row.code,
    target: row.target,
    detail: row.detail_json ? safeJson(row.detail_json) : null,
  }));
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/** 读取指标历史（用于「WAL 增长趋势 / 清理前后空间变化」）。 */
export function readMetricHistory(db, { metric, target = null, since = null, limit = 200 } = {}) {
  if (!metric) throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'metric' } });
  const clauses = ['metric = ?'];
  const params = [String(metric)];
  if (target !== null) { clauses.push('target = ?'); params.push(String(target)); }
  if (since !== null) { clauses.push('taken_at >= ?'); params.push(Number(since)); }
  return db.prepare(`select taken_at, metric, target, value from storage_metrics where ${clauses.join(' and ')} order by taken_at desc limit ?`)
    .all(...params, Math.max(1, Math.min(5000, Number(limit) || 200)))
    .map(row => ({ takenAt: Number(row.taken_at), metric: row.metric, target: row.target, value: Number(row.value) }));
}

/**
 * 显式 checkpoint：记录前后 WAL 大小、帧数与耗时。
 * 只读连接调用会抛 STORAGE_READONLY（不做静默降级）。
 */
export function checkpointNow(db, { mode = 'TRUNCATE', now = () => Date.now() } = {}) {
  const before = { walBytes: db.stats().walBytes, at: now() };
  let result;
  try {
    result = db.checkpoint(mode);
  } catch (error) {
    recordStorageEvent(db, { kind: 'checkpoint', level: 'error', code: error?.code ?? 'CHECKPOINT_FAILED', detail: { mode } });
    throw wrapSqliteError(error, { detail: { phase: 'checkpoint', mode } });
  }
  const after = { walBytes: db.stats().walBytes, at: now() };
  noteCheckpoint();
  const normalized = {
    mode: String(mode).toUpperCase(),
    busy: Number(result?.busy ?? 0),
    log: Number(result?.log ?? 0),
    checkpointed: Number(result?.checkpointed ?? 0),
    before,
    after,
    ms: after.at - before.at,
    reclaimedBytes: Math.max(0, before.walBytes - after.walBytes),
  };
  try {
    recordMetrics(db, [
      { metric: STORAGE_METRICS.CHECKPOINT_FRAMES, target: normalized.mode, value: normalized.checkpointed },
      { metric: STORAGE_METRICS.WAL_BYTES, target: 'amadeus', value: after.walBytes },
    ], { takenAt: after.at });
  } catch { /* 观测失败不影响 checkpoint 结论 */ }
  recordStorageEvent(db, {
    kind: 'checkpoint', level: normalized.busy ? 'warn' : 'info',
    code: normalized.busy ? 'STORAGE_BUSY' : null,
    detail: { mode: normalized.mode, frames: normalized.checkpointed, reclaimedBytes: normalized.reclaimedBytes, ms: normalized.ms },
  });
  return normalized;
}

/**
 * 采集一次完整快照并落库：容量 + 行数 + 进程计数 + WAL。
 * 返回快照本身，调用方决定是否对外暴露。
 */
export function captureStorageSnapshot(db, {
  now = () => Date.now(),
  backupDir = null,
  dataDir = null,
  rows = true,
  kind = 'snapshot',
} = {}) {
  const health = storageHealth(db, { rows, backupDir, dataDir });
  const takenAt = now();
  const points = [
    { metric: STORAGE_METRICS.DB_BYTES, target: 'amadeus', value: health.dbBytes },
    { metric: STORAGE_METRICS.WAL_BYTES, target: 'amadeus', value: health.walBytes },
    { metric: STORAGE_METRICS.SHM_BYTES, target: 'amadeus', value: health.shmBytes },
    { metric: STORAGE_METRICS.FREELIST_PAGES, target: 'amadeus', value: health.freelistPages },
    { metric: STORAGE_METRICS.BUSY_COUNT, target: 'process', value: health.counters.busy },
    { metric: STORAGE_METRICS.QUEUE_DEPTH, target: 'process', value: health.queueDepth },
  ];
  if (health.rows) {
    for (const [table, count] of Object.entries(health.rows.domains).flatMap(([domain, entry]) => Object.entries(entry.tables))) {
      if (count === null) continue;
      points.push({ metric: STORAGE_METRICS.TABLE_ROWS, target: table, value: count });
    }
    for (const [table, count] of Object.entries(health.rows.tables)) {
      points.push({ metric: STORAGE_METRICS.TABLE_ROWS, target: table, value: count });
    }
  }
  if (health.backups?.complete?.length) {
    points.push({ metric: STORAGE_METRICS.BACKUP_BYTES, target: 'latest', value: health.backups.complete[0].bytes });
  }
  if (typeof health.dirBytes?.bytes === 'number') {
    points.push({ metric: STORAGE_METRICS.DIR_BYTES, target: 'data', value: health.dirBytes.bytes });
  }
  let persisted = { rows: 0 };
  try {
    persisted = recordMetrics(db, points, { takenAt });
  } catch { /* 只读连接或 metrics 表缺失：快照仍然返回 */ }
  recordStorageEvent(db, {
    kind,
    level: health.wal.overBudget ? 'warn' : 'info',
    detail: { dbBytes: health.dbBytes, walBytes: health.walBytes, rows: health.rows?.totalRows ?? null },
    at: takenAt,
  });
  return { ...health, takenAt, persistedRows: persisted.rows };
}
