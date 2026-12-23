// 生命周期执行器（S5）：扫描 → 计划 → 预览 → 执行 → 对账 → 记录。
//
// 关键安全属性：
// - 每一条删除条件都显式排除「仍被引用的数据」，而不是依赖状态标签；
// - 删除前若有价值，先写归档（JSONL + manifest），归档未完成就不会删；
// - 删除按 rowid 分批提交；进程崩溃后 `resumeInterruptedRuns()` 把残留的
//   running 记录标为 partial，重跑同一计划即可继续（删除条件是幂等的）；
// - 执行后做 integrity_check + foreign_key_check，结果写进 maintenance_runs。

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tableCounts, integrityCheck, foreignKeyViolations } from '../integrity.js';
import { directoryBytes } from '../observability.js';
import { LIFECYCLE_CLASS, resolveLifecyclePolicy, policyEnabled, describePolicy } from './policy.js';
import { checkReferences } from './references.js';
import { cleanupInterruptedBackups } from '../backup.js';
import { backupInventory } from '../observability.js';
import { cognitionIndexRows } from '../cognition/repository.js';
import {
  createArchiveRun, appendArchiveBatch, recordArchiveProgress, closeArchiveRun,
  listArchiveRuns, restoreArchiveRun,
} from './archive.js';
import { buildDomainAssetInventory } from './domain-assets.js';

export { buildDomainAssetInventory };

const DAY = 86400000;
const HOUR = 3600000;

function tableExists(db, name) {
  return Boolean(db.prepare("select name from sqlite_master where type='table' and name = ?").get(String(name)));
}

function countRows(db, where, params = [], table) {
  if (!tableExists(db, table)) return null;
  try { return Number(db.prepare(`select count(*) as c from "${table}" where ${where}`).get(...params).c); }
  catch { return null; }
}

function sumBytes(db, sql, params = []) {
  try { return Number(db.prepare(sql).get(...params)?.b ?? 0); } catch { return 0; }
}

/** 各清理项的定义：条件、是否归档、引用保护说明。 */
function buildCandidates(db, { policy, now }) {
  const items = [];
  const days = value => now - value * DAY;
  const add = item => {
    if (item.skip) return;
    if (item.count === null || item.count === undefined) return;
    items.push({
      archive: true,
      ...item,
      bytes: Number(item.bytes) || 0,
      safe: (item.blocked ?? 0) === 0,
      blocked: Number(item.blocked) || 0,
    });
  };

  // ── 审计与事件 ─────────────────────────────────────────────────────
  if (policyEnabled(policy, 'storageEventsDays')) {
    const where = 'at < ?';
    const params = [days(policy.storageEventsDays)];
    add({
      id: 'storage-events', class: LIFECYCLE_CLASS.AUDIT, table: 'storage_events', action: 'archive-delete',
      reason: `存储事件超过 ${policy.storageEventsDays} 天`, where, params,
      count: countRows(db, where, params, 'storage_events'),
      bytes: sumBytes(db, `select coalesce(sum(length(coalesce(detail_json,'')) + 64),0) as b from storage_events where ${where}`, params),
      sampleSql: `select at, level, kind, code from storage_events where ${where} order by at limit 5`,
    });
  }
  if (policyEnabled(policy, 'auditEventsDays') && tableExists(db, 'audit_events')) {
    const criticalOps = ['DELETE', 'MIGRATE', 'ARCHIVE', 'RESTORE', 'CONTROL', 'SCHEDULE'];
    const placeholders = criticalOps.map(() => '?').join(',');
    const normalWhere = `at < ? and operation not in (${placeholders})`;
    const normalParams = [days(policy.auditEventsDays), ...criticalOps];
    add({
      id: 'audit-events', class: LIFECYCLE_CLASS.AUDIT, table: 'audit_events', action: 'report-only',
      reason: `普通数据审计超过 ${policy.auditEventsDays} 天`, where: normalWhere, params: normalParams,
      count: countRows(db, normalWhere, normalParams, 'audit_events'),
      bytes: sumBytes(db, `select coalesce(sum(length(coalesce(detail_json,'')) + length(coalesce(purpose,'')) + 192),0) as b from audit_events where ${normalWhere}`, normalParams),
    });
    if (policyEnabled(policy, 'auditCriticalDays')) {
      const criticalWhere = `at < ? and operation in (${placeholders})`;
      const criticalParams = [days(policy.auditCriticalDays), ...criticalOps];
      add({
        id: 'audit-events-critical', class: LIFECYCLE_CLASS.AUDIT, table: 'audit_events', action: 'report-only',
        reason: `删除/迁移/归档审计超过 ${policy.auditCriticalDays} 天`, where: criticalWhere, params: criticalParams,
        count: countRows(db, criticalWhere, criticalParams, 'audit_events'),
        bytes: sumBytes(db, `select coalesce(sum(length(coalesce(detail_json,'')) + length(coalesce(purpose,'')) + 192),0) as b from audit_events where ${criticalWhere}`, criticalParams),
      });
    }
  }
  if (policyEnabled(policy, 'storageMetricsDays')) {
    const where = 'taken_at < ?';
    const params = [days(policy.storageMetricsDays)];
    add({
      id: 'storage-metrics', class: LIFECYCLE_CLASS.DERIVED, table: 'storage_metrics', action: 'delete',
      reason: `容量采样超过 ${policy.storageMetricsDays} 天（可重建）`, where, params,
      count: countRows(db, where, params, 'storage_metrics'),
      bytes: sumBytes(db, `select count(*) * 48 as b from storage_metrics where ${where}`, params),
    });
  }
  if (policy.maintenanceRunsKeep > 0 && tableExists(db, 'maintenance_runs')) {
    // 「只保留最新 N 条」不幂等（每批删除后剩余集合变化，limit 会再次命中），
    // 所以计划阶段就固定 id 列表，执行时按 id 精确删除。
    const excess = Math.max(0, (countRows(db, "status <> 'running'", [], 'maintenance_runs') ?? 0) - policy.maintenanceRunsKeep);
    const ids = excess ? db.prepare("select id from maintenance_runs where status <> 'running' order by started_at asc, rowid asc limit ?")
      .all(excess).map(row => row.id) : [];
    if (ids.length) {
      add({
        id: 'maintenance-runs', class: LIFECYCLE_CLASS.AUDIT, table: 'maintenance_runs', action: 'archive-delete',
        reason: `维护记录只保留最新 ${policy.maintenanceRunsKeep} 条`, ids, params: [],
        count: ids.length, bytes: ids.length * 128,
      });
    }
  }

  // ── 历史版本：配置 ──────────────────────────────────────────────────
  if (policy.configRevisionsKeep > 0 && tableExists(db, 'config_revisions')) {
    // 除「最新 N 个」之外，还保护 config_current 直接引用的 revision 与它的 parent 链首。
    const where = `seq <= (select coalesce(max(seq),0) - ? from config_revisions)
      and rev_id not in (select revision from config_current where revision is not null)
      and rev_id not in (select coalesce(parent_rev_id,'') from config_current)`;
    const params = [policy.configRevisionsKeep];
    add({
      id: 'config-revisions', class: LIFECYCLE_CLASS.HISTORY, table: 'config_revisions', action: 'archive-delete',
      reason: `配置历史保留最新 ${policy.configRevisionsKeep} 个（不含 Current 引用）`, where, params,
      count: countRows(db, where, params, 'config_revisions'),
      bytes: sumBytes(db, `select coalesce(sum(length(effective_json) + length(coalesce(secrets_json,'')) + 128),0) as b from config_revisions where ${where}`, params),
    });
  }

  // ── PromptSnapshot：状态标签只是线索，真正判定看引用 ───────────────────
  if (tableExists(db, 'prompt_snapshots') && tableExists(db, 'sessions') && policy.promptSnapshotsDays > 0) {
    const protectedSql = `exists (select 1 from sessions s where s.prompt_snapshot_id = p.snapshot_id)`;
    const eligible = `p.created_at < ? and not ${protectedSql}`;
    const protectedCount = countRows(db, `created_at < ? and ${protectedSql.replaceAll('p.', 'prompt_snapshots.')}`, [days(policy.promptSnapshotsDays)], 'prompt_snapshots') ?? 0;
    const where = `snapshot_id in (select p.snapshot_id from prompt_snapshots p where ${eligible})`;
    add({
      id: 'prompt-snapshots-unlinked', class: LIFECYCLE_CLASS.HISTORY, table: 'prompt_snapshots', action: 'archive-delete',
      reason: `超过 ${policy.promptSnapshotsDays} 天且未被任何 Session 引用的快照`,
      where, params: [days(policy.promptSnapshotsDays)],
      count: countRows(db, where, [days(policy.promptSnapshotsDays)], 'prompt_snapshots'),
      bytes: sumBytes(db, `select coalesce(sum(length(payload_gzip) + length(layer_metadata_json) + 256),0) as b from prompt_snapshots p where ${eligible}`, [days(policy.promptSnapshotsDays)]),
      blocked: protectedCount,
      protection: '仍被 sessions.prompt_snapshot_id 引用的快照永不自动删除（无论状态标签）',
    });
  }

  // ── 过期保护标记 ────────────────────────────────────────────────────
  if (tableExists(db, 'session_protection') && policy.sessionProtectionDays > 0) {
    const where = 'expires_at is not null and expires_at < ?';
    const params = [days(policy.sessionProtectionDays)];
    add({
      id: 'session-protection-expired', class: LIFECYCLE_CLASS.HISTORY, table: 'session_protection', action: 'archive-delete',
      reason: `保护标记过期超过 ${policy.sessionProtectionDays} 天`, where, params,
      count: countRows(db, where, params, 'session_protection'), bytes: 64,
    });
  }

  // ── 提醒历史（终态、且所属提醒已不在进行中）─────────────────────────────
  if (policy.reminderOccurrencesDays > 0) {
    for (const table of ['reminder_occurrences_v2', 'reminder_occurrences']) {
      if (!tableExists(db, table)) continue;
      const terminal = "t.status in ('delivered','deduped','partial','failed','skipped','unknown','expired')";
      const where = `${terminal} and t.updated_at < ?
        and not exists (select 1 from reminders r where r.id = t.reminder_id and r.status in ('pending','firing'))`;
      const params = [days(policy.reminderOccurrencesDays)];
      const sql = (select) => select === 'count'
        ? `select count(*) as c from ${table} t where ${where}`
        : `select coalesce(sum(length(coalesce(t.last_error,'')) + 96),0) as b from ${table} t where ${where}`;
      const count = (() => { try { return Number(db.prepare(sql('count')).get(...params).c); } catch { return null; } })();
      if (count === null) continue;
      add({
        id: 'reminder-occurrences',
        class: LIFECYCLE_CLASS.HISTORY, table, alias: 't', action: 'archive-delete',
        reason: `终态提醒发生记录超过 ${policy.reminderOccurrencesDays} 天`, where, params, count,
        bytes: (() => { try { return Number(db.prepare(sql('bytes')).get(...params).b); } catch { return 0; } })(),
      });
    }
  }
  if (tableExists(db, 'delivery_attempts') && policy.deliveryAttemptsDays > 0) {
    const where = `outcome in ('sent','deduped','partial','failed','skipped')
      and coalesce(finished_at, started_at) < ?`;
    const params = [days(policy.deliveryAttemptsDays)];
    add({
      id: 'delivery-attempts', class: LIFECYCLE_CLASS.AUDIT, table: 'delivery_attempts', action: 'archive-delete',
      reason: `终态投递尝试超过 ${policy.deliveryAttemptsDays} 天`, where, params,
      count: countRows(db, where, params, 'delivery_attempts'),
      bytes: sumBytes(db, `select count(*) * 128 as b from delivery_attempts where ${where}`, params),
      protection: 'intent / unknown 的尝试保留，等待对账',
    });
  }

  // ── 用户印象：有效行永久，已结束的历史按策略清理 ────────────────────────
  if (tableExists(db, 'memory_impressions') && policy.memoryInactiveImpressionDays > 0) {
    const where = 'active = 0 and ended_at is not null and ended_at < ?';
    const params = [days(policy.memoryInactiveImpressionDays)];
    add({
      id: 'memory-impressions-ended', class: LIFECYCLE_CLASS.LONG_TERM, table: 'memory_impressions', action: 'archive-delete',
      reason: `已结束的印象历史超过 ${policy.memoryInactiveImpressionDays} 天（有效印象永久保留）`, where, params,
      count: countRows(db, where, params, 'memory_impressions'),
      bytes: sumBytes(db, `select coalesce(sum(length(content) + 64),0) as b from memory_impressions where ${where}`, params),
    });
  }

  // ── 认知文档历史（有界）──────────────────────────────────────────────
  if (tableExists(db, 'cognition_document_revisions')) {
    // 历史由仓储写入时已按 COGNITION_HISTORY_LIMIT 限制；这里只报告数量，不做二次删。
    items.push({
      id: 'cognition-revisions', class: LIFECYCLE_CLASS.HISTORY, table: 'cognition_document_revisions', action: 'report-only',
      reason: '认知文档历史由仓储写入时按上限裁剪（此处只报告）',
      count: countRows(db, '1=1', [], 'cognition_document_revisions') ?? 0,
      bytes: 0, safe: true, blocked: 0, archive: false,
      report: {
        revisions: countRows(db, '1=1', [], 'cognition_document_revisions') ?? 0,
        documents: tableExists(db, 'cognition_documents') ? (countRows(db, '1=1', [], 'cognition_documents') ?? 0) : 0,
      },
    });
  }

  // ── 可重建索引 ──────────────────────────────────────────────────────
  if (tableExists(db, 'cognition_index')) {
    items.push({
      id: 'cognition-index-rebuild', class: LIFECYCLE_CLASS.DERIVED, table: 'cognition_index', action: 'rebuild',
      reason: '认知索引是可重建派生物；重建而非删除', count: countRows(db, '1=1', [], 'cognition_index') ?? 0,
      bytes: 0, safe: true, blocked: 0, archive: false,
    });
  }

  return items;
}

/** 外置文件候选（备份、临时产物、可重建缓存）。 */
export function buildFileCandidates({ dataDir, policy, now }) {
  const items = [];
  const backupDir = path.join(dataDir, 'backups');
  const inventory = backupInventory(backupDir);
  if (inventory.exists) {
    const complete = inventory.complete;
    const keep = Math.max(1, policy.backupsKeep);
    // 「保留最新 N 份」：从第 N+1 份开始才是候选；按年龄淘汰的也不能包含最新一份。
    const excessByCount = complete.slice(keep);
    const oldByAge = complete.filter(item => item.createdAt !== null && item.createdAt < now - policy.backupsMaxAgeDays * DAY);
    const candidates = [...new Set([...excessByCount.map(item => item.file), ...oldByAge.map(item => item.file)])]
      .filter(file => file !== complete[0]?.file);
    items.push({
      id: 'backups-retention', class: LIFECYCLE_CLASS.ARTIFACT, table: null, action: 'external-delete',
      reason: `备份保留最新 ${policy.backupsKeep} 份且不超过 ${policy.backupsMaxAgeDays} 天`,
      files: candidates.map(file => ({ file, name: path.basename(file) })),
      count: candidates.length,
      bytes: candidates.reduce((sum, file) => { try { return sum + fs.statSync(file).size; } catch { return sum; } }, 0),
      safe: true, blocked: 0, archive: false,
      protection: '最新一份备份永不自动删除',
    });
  }
  if (inventory.incomplete?.length) {
    items.push({
      id: 'backups-interrupted', class: LIFECYCLE_CLASS.TEMP, table: null, action: 'external-cleanup',
      dir: backupDir,
      reason: '中断备份残留（无 manifest 的 .tmp）', files: inventory.incomplete.map(item => ({ file: item.file, name: item.name })),
      count: inventory.incomplete.length,
      bytes: inventory.incomplete.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
      safe: true, blocked: 0, archive: false,
    });
  }
  const quarantine = inventory.restoreQuarantine ?? [];
  if (quarantine.length) {
    items.push({
      id: 'restore-quarantine', class: LIFECYCLE_CLASS.ARTIFACT, table: null, action: 'report-only',
      reason: '恢复留档（*.pre-restore-*）：人工确认后再删，工具不自动清理',
      files: quarantine.map(item => ({ file: item.file, name: item.name })), count: quarantine.length,
      bytes: quarantine.reduce((sum, item) => sum + (item.bytes ?? 0), 0), safe: false, blocked: quarantine.length, archive: false,
      report: [{ files: quarantine.length, bytes: quarantine.reduce((sum, item) => sum + (item.bytes ?? 0), 0) }],
    });
  }
  if (policyEnabled(policy, 'usageDaysKeepDays')) {
    const usageDir = path.join(dataDir, 'usage-days');
    const cutoff = now - policy.usageDaysKeepDays * DAY;
    const files = [];
    try {
      for (const name of fs.readdirSync(usageDir)) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(usageDir, name);
        try { if (fs.statSync(file).mtimeMs < cutoff) files.push({ file, name }); } catch { /* ignore */ }
      }
    } catch { /* 目录不存在 */ }
    if (files.length) {
      items.push({
        id: 'usage-days-cache', class: LIFECYCLE_CLASS.DERIVED, table: null, action: 'external-delete',
        reason: `用量日汇总缓存超过 ${policy.usageDaysKeepDays} 天（可从会话档案重建）`,
        files, count: files.length,
        bytes: files.reduce((sum, item) => { try { return sum + fs.statSync(item.file).size; } catch { return sum; } }, 0),
        safe: true, blocked: 0, archive: false,
      });
    }
  }
  if (policyEnabled(policy, 'videoCacheMaxAgeHours')) {
    const videoDir = path.join(dataDir, 'video-cache');
    const cutoff = now - policy.videoCacheMaxAgeHours * HOUR;
    const files = [];
    try {
      for (const name of fs.readdirSync(videoDir)) {
        const file = path.join(videoDir, name);
        try { if (fs.statSync(file).isFile() && fs.statSync(file).mtimeMs < cutoff) files.push({ file, name }); } catch { /* ignore */ }
      }
    } catch { /* 目录不存在 */ }
    if (files.length) {
      items.push({
        id: 'video-cache', class: LIFECYCLE_CLASS.TEMP, table: null, action: 'external-delete',
        reason: `视频缓存超过 ${policy.videoCacheMaxAgeHours} 小时`, files, count: files.length,
        bytes: files.reduce((sum, item) => { try { return sum + fs.statSync(item.file).size; } catch { return sum; } }, 0),
        safe: true, blocked: 0, archive: false,
      });
    }
  }
  // 下载产物（plugins/media-download 落在 data/downloads/）。
  // 这里只按时间回收；总量预算由插件自己在每次下载后执行 ——
  // 两处都只删 data/downloads 根内的文件，越界路径一律跳过。
  if (policyEnabled(policy, 'downloadsMaxAgeHours')) {
    const downloadsDir = path.join(dataDir, 'downloads');
    const cutoff = now - policy.downloadsMaxAgeHours * HOUR;
    const files = [];
    try {
      for (const name of fs.readdirSync(downloadsDir, { recursive: true })) {
        const file = path.join(downloadsDir, String(name));
        try {
          if (!fs.statSync(file).isFile()) continue;
          if (fs.statSync(file).mtimeMs >= cutoff) continue;
          files.push({ file, name: String(name) });
        } catch { /* 竞态删除 */ }
      }
    } catch { /* 目录不存在 */ }
    if (files.length) {
      items.push({
        id: 'downloads', class: LIFECYCLE_CLASS.TEMP, table: null, action: 'external-delete',
        reason: `视频下载产物超过 ${policy.downloadsMaxAgeHours} 小时`, files, count: files.length,
        bytes: files.reduce((sum, item) => { try { return sum + fs.statSync(item.file).size; } catch { return sum; } }, 0),
        safe: true, blocked: 0, archive: false,
      });
    }
  }
  return { items, cleanupInterruptedBackups, backupDir };
}

/** 生成计划（只读）。 */
export function buildPlan(db, {
  dataDir, policy: overrides = {}, now = Date.now(), includeFiles = true, references = true,
  archiveRoot = null, jobRecordDays = 30,
} = {}) {
  const policy = resolveLifecyclePolicy(overrides);
  const runId = `lc-${new Date(now).toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
  const items = buildCandidates(db, { policy, now });
  let fileItems = [];
  if (includeFiles && dataDir) {
    const built = buildFileCandidates({ dataDir, policy, now });
    fileItems = built.items;
  }
  const all = [...items, ...fileItems];
  const deletable = all.filter(item => item.action !== 'report-only' && item.count > 0);
  const plan = {
    runId,
    createdAt: now,
    policy,
    policySummary: describePolicy(policy),
    items: all,
    // 只读的按域文件/媒体生命周期清单：仅汇总 dry-run 候选与保护项，不参与执行/删除。
    domainAssets: dataDir ? buildDomainAssetInventory({ dataDir, db, archiveRoot, now, jobRecordDays }) : null,
    totals: {
      items: all.length,
      deletableItems: deletable.length,
      rows: all.reduce((sum, item) => sum + (item.action === 'report-only' ? 0 : item.count), 0),
      bytes: all.reduce((sum, item) => sum + (item.action === 'report-only' ? 0 : item.bytes), 0),
      blocked: all.reduce((sum, item) => sum + (item.blocked ?? 0), 0),
      files: fileItems.reduce((sum, item) => sum + (item.action === 'report-only' ? 0 : item.count), 0),
    },
    files: dataDir ? directoryBytes(dataDir) : null,
  };
  if (references) plan.references = checkReferences(db, { now });
  // 只有「错误级」引用问题才阻断执行；标签不一致只作为警告记录。
  plan.dryRunSafe = (plan.references?.summary?.errors?.length ?? 0) === 0;
  return plan;
}

function beginRun(db, { runId, task = 'lifecycle', dryRun = false, now }) {
  if (!tableExists(db, 'maintenance_runs')) return false;
  db.prepare(`insert into maintenance_runs(id, task, status, started_at, scanned, changed, dry_run)
    values(?, ?, 'running', ?, 0, 0, ?)`).run(runId, task, now, dryRun ? 1 : 0);
  return true;
}

function updateRun(db, runId, { scanned = 0, changed = 0, cursor = null, status = null, errorCode = null } = {}) {
  if (!tableExists(db, 'maintenance_runs')) return;
  if (status) {
    db.prepare('update maintenance_runs set status = ?, finished_at = ?, scanned = scanned + ?, changed = changed + ?, error_code = ? where id = ?')
      .run(status, Date.now(), scanned, changed, errorCode, runId);
    return;
  }
  db.prepare('update maintenance_runs set scanned = scanned + ?, changed = changed + ?, cursor_json = coalesce(?, cursor_json) where id = ?')
    .run(scanned, changed, cursor ? JSON.stringify(cursor) : null, runId);
}

/**
 * 分批删除（可选先归档）；返回 {deleted, archived, batches}。
 *
 * 两种条件形态：
 * - 单调时间条件（`at < cutoff`）可以直接靠 where 反复匹配，删完即止；
 * - 「只保留最新 N 条」这类条件**不幂等**（每批删除后剩余集合变化，limit 会再次命中），
 *   所以计划阶段就把要删的 id 固定下来，用 `item.ids` 精确删除。
 */
async function executeDeleteItem(db, item, { batchSize, archive = null, runId, dryRun, shouldContinue = null }) {
  if (dryRun) return { deleted: 0, archived: 0, batches: 0, preview: true };
  const table = item.table;
  if (!table || !tableExists(db, table)) return { deleted: 0, archived: 0, batches: 0 };
  const useIds = Array.isArray(item.ids) && item.ids.length > 0;
  const idColumn = item.idColumn ?? 'id';
  const from = item.alias && !useIds ? `"${table}" ${item.alias}` : `"${table}"`;
  let deleted = 0, archived = 0, batches = 0;
  let offset = 0;
  for (;;) {
    // Kill Switch / 外部停止：只在批次边界停，已提交批次保留并可从 cursor 续跑。
    if (typeof shouldContinue === 'function' && !shouldContinue()) {
      return { deleted, archived, batches, stopped: true };
    }
    const idChunk = useIds ? item.ids.slice(offset, offset + batchSize) : null;
    if (useIds && !idChunk.length) break;
    const whereClause = useIds ? `"${idColumn}" in (${idChunk.map(() => '?').join(',')})` : item.where;
    const params = useIds ? idChunk : item.params;
    const rows = db.prepare(`select rowid as __rowid, * from ${from} where ${whereClause} limit ?`).all(...params, batchSize);
    if (!rows.length) {
      if (useIds) { offset += batchSize; continue; }
      break;
    }
    const rowids = rows.map(row => row.__rowid);
    if (archive) {
      // Durable archive first (append+fsync, manifest progress atomic+fsync);
      // only after it succeeds do we delete rows, so a crash leaves either
      // intact rows or a redundant archive copy (never lost data).
      const payload = rows.map(row => ({ ...row, __table: table }));
      const written = appendArchiveBatch(archive.dir, item.id, payload, { table });
      recordArchiveProgress(archive.dir, item.id, { rows: written.rows, bytes: written.bytes, table });
      archived += written.rows;
    }
    const placeholders = rowids.map(() => '?').join(',');
    // Delete + cursor progress in one SQLite transaction: the plan remains
    // resumable/idempotent even if the process dies after this batch commits.
    const result = await db.tx(() => {
      const removed = db.prepare(`delete from "${table}" where rowid in (${placeholders})`).run(...rowids);
      updateRun(db, runId, {
        scanned: rows.length, changed: Number(removed.changes ?? 0),
        cursor: { item: item.id, table, lastRowid: rows.at(-1).__rowid },
      });
      return removed;
    });
    deleted += Number(result.changes ?? 0);
    batches += 1;
    if (useIds) offset += batchSize;
  }
  return { deleted, archived, batches };
}

function executeExternalItem(item, { dryRun, cleanupInterruptedBackups }) {
  if (dryRun) return { deleted: 0, files: item.count, dryRun: true };
  let deleted = 0;
  if (item.action === 'external-cleanup' && cleanupInterruptedBackups) {
    const dir = item.dir ?? path.dirname(item.files[0]?.file ?? '');
    const result = cleanupInterruptedBackups(dir);
    return { deleted: result.removed.length, bytes: result.bytes };
  }
  for (const entry of item.files ?? []) {
    try {
      fs.rmSync(entry.file, { force: true, recursive: true });
      deleted += 1;
      // 备份的 manifest 与旁文件跟着主文件一起清理，避免留下无主的 .json。
      if (entry.file.endsWith('.db')) {
        for (const suffix of ['.json', '-wal', '-shm']) {
          try { fs.rmSync(`${entry.file}${suffix}`, { force: true }); } catch { /* 旁文件尽力而为 */ }
        }
      }
    } catch { /* 占用中：下次再清 */ }
  }
  return { deleted };
}

function executeRebuild(db, item, { dryRun = false } = {}) {
  if (item.table !== 'cognition_index' || !tableExists(db, 'cognition_index') || !tableExists(db, 'cognition_documents')) {
    return dryRun ? { rebuilt: 0, wouldRebuild: 0, preview: true } : { rebuilt: 0 };
  }
  const documents = db.prepare('select domain, state_json from cognition_documents order by domain').all();
  if (dryRun) {
    let wouldRebuild = 0;
    for (const row of documents) {
      let state;
      try { state = JSON.parse(row.state_json); } catch { continue; }
      wouldRebuild += cognitionIndexRows(row.domain, state).length;
    }
    return { rebuilt: 0, wouldRebuild, preview: true, dryRun: true };
  }
  let rebuilt = 0;
  const insert = db.prepare(`insert or replace into cognition_index(domain, collection, item_id, chat_key, subject_id, status, version, created_at, updated_at, refs_json)
    values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // Single transaction across all domains; projection comes from the same
  // cognitionIndexRows used by CognitionRepository (chatKey/subject/refs/etc).
  db.txSync(() => {
    for (const row of documents) {
      let state;
      try { state = JSON.parse(row.state_json); } catch { continue; }
      db.prepare('delete from cognition_index where domain = ?').run(row.domain);
      for (const indexRow of cognitionIndexRows(row.domain, state)) {
        insert.run(indexRow.domain, indexRow.collection, indexRow.itemId, indexRow.chatKey,
          indexRow.subjectId, indexRow.status, indexRow.version, indexRow.createdAt, indexRow.updatedAt,
          JSON.stringify(indexRow.refs));
        rebuilt += 1;
      }
    }
  });
  return { rebuilt };
}

/**
 * 执行计划。
 * @returns {Promise<object>} 运行结果（含逐项统计、对账、完整性检查）
 */
export async function applyPlan(db, plan, {
  dryRun = true, dataDir = null, batchSize = null, now = Date.now(), archive: archiveEnabled = true,
  shouldContinue = null, onResult = null,
} = {}) {
  const size = Math.max(1, Math.min(5000, Number(batchSize) || plan.policy?.batchSize || 200));
  const runId = plan.runId ?? `lc-${now}`;
  // Dry-run is strictly read-only: no maintenance_runs insert/update, no
  // archive directory, no rebuild/delete, no storage_metrics/events writes.
  if (!dryRun) beginRun(db, { runId, dryRun, now });
  let archive = null;
  if (!dryRun && archiveEnabled) {
    archive = createArchiveRun({ dataDir, archiveDir: plan.policy.archiveDir, runId, meta: { policy: plan.policy } });
  }
  const results = [];
  let scanned = 0, changed = 0;
  let halted = false;
  const emitResult = (item, result) => {
    results.push(result);
    if (typeof onResult === 'function') {
      try { onResult({ item, result, runId, dryRun }); } catch { /* 审计回调不得中断清理 */ }
    }
  };
  try {
    for (const item of plan.items) {
      if (typeof shouldContinue === 'function' && !shouldContinue()) { halted = true; break; }
      if (!item.count && item.action !== 'rebuild') {
        emitResult(item, { id: item.id, action: item.action, count: 0, skipped: true });
        continue;
      }
      let outcome;
      if (item.action === 'rebuild') {
        outcome = executeRebuild(db, item, { dryRun });
        emitResult(item, { id: item.id, action: 'rebuild', ...outcome });
        continue;
      }
      if (item.action === 'report-only') {
        emitResult(item, { id: item.id, action: 'report-only', count: item.count, files: item.files?.length ?? 0 });
        continue;
      }
      if (item.action.startsWith('external')) {
        outcome = executeExternalItem(item, { dryRun, cleanupInterruptedBackups });
        changed += outcome.deleted ?? 0;
        emitResult(item, { id: item.id, action: item.action, ...outcome });
        continue;
      }
      outcome = await executeDeleteItem(db, item, {
        batchSize: size, runId, dryRun,
        archive: archive && item.archive !== false ? archive : null,
        shouldContinue,
      });
      scanned += outcome.deleted;
      changed += outcome.deleted;
      if (outcome.stopped) halted = true;
      emitResult(item, { id: item.id, action: item.action, ...outcome });
      if (halted) break;
    }
    const verification = {
      integrity: integrityCheck(db).result,
      foreignKeyViolations: foreignKeyViolations(db).length,
      tables: tableCounts(db),
      references: checkReferences(db, { now: Date.now() }),
    };
    const status = halted ? 'partial'
      : (verification.integrity === 'ok' && verification.foreignKeyViolations === 0 ? 'ok' : 'partial');
    if (archive) closeArchiveRun(archive.dir, { state: halted ? 'stopped' : 'completed', summary: { scanned, changed, results } });
    if (!dryRun) updateRun(db, runId, { status, errorCode: halted ? 'halted' : (status === 'ok' ? null : 'integrity') });
    let vacuum = null;
    if (!dryRun && plan.policy.vacuumAfterBytes > 0) {
      // 用计划里的字节估算（删除前算的），真实回收量由调用方对比 dbBytes 得到。
      const reclaimed = results.reduce((sum, result) => sum + (result.deleted > 0
        ? (plan.items.find(item => item.id === result.id)?.bytes ?? 0)
        : 0), 0);
      vacuum = { considered: true, reclaimed, threshold: plan.policy.vacuumAfterBytes };
      if (reclaimed > plan.policy.vacuumAfterBytes) {
        try {
          db.exec('pragma incremental_vacuum');
          vacuum.done = true;
          vacuum.dbBytesAfter = db.stats().dbBytes;
        } catch (error) { vacuum.error = String(error?.message ?? error); }
      } else { vacuum.done = false; }
    }
    return {
      ok: status === 'ok',
      runId,
      dryRun,
      halted,
      archive: archive?.dir ?? null,
      results,
      verification,
      vacuum,
      scanned,
      changed,
      finishedAt: Date.now(),
      // Dry-run reports domain asset candidates read-only; real runs never
      // execute plan.domainAssets (no central GC, no domain auto-deletion).
      ...(dryRun && plan.domainAssets ? { domainAssets: plan.domainAssets } : {}),
    };
  } catch (error) {
    if (!dryRun) {
      if (archive) closeArchiveRun(archive.dir, { state: 'failed' });
      updateRun(db, runId, { status: 'failed', errorCode: String(error?.code ?? 'lifecycle-failed') });
    }
    return { ok: false, runId, dryRun, error: String(error?.message ?? error), code: error?.code ?? null, results };
  }
}

/** 把中断（崩溃）留下的 running 记录标为 partial，并返回这些记录。 */
export function resumeInterruptedRuns(db, { now = Date.now(), staleAfterMs = 3600000 } = {}) {
  if (!tableExists(db, 'maintenance_runs')) return { interrupted: [] };
  const stale = db.prepare("select id, task, started_at, scanned, changed from maintenance_runs where status = 'running' and started_at < ?")
    .all(now - staleAfterMs);
  for (const run of stale) {
    db.prepare("update maintenance_runs set status = 'partial', finished_at = ?, error_code = 'interrupted' where id = ?").run(now, run.id);
  }
  return { interrupted: stale, resumedAt: now };
}

/** 生命周期运行历史（审计视图）。 */
export function listLifecycleRuns(db, { limit = 20 } = {}) {
  if (!tableExists(db, 'maintenance_runs')) return [];
  return db.prepare("select id, task, status, started_at, finished_at, scanned, changed, dry_run, error_code, cursor_json from maintenance_runs where task = 'lifecycle' order by started_at desc limit ?")
    .all(Math.max(1, Math.min(200, limit)))
    .map(row => ({
      runId: row.id, status: row.status, startedAt: Number(row.started_at), finishedAt: row.finished_at === null ? null : Number(row.finished_at),
      scanned: Number(row.scanned), changed: Number(row.changed), dryRun: Number(row.dry_run) === 1,
      errorCode: row.error_code, cursor: row.cursor_json ? JSON.parse(row.cursor_json) : null,
    }));
}

/** 归档列表/恢复的薄封装（CLI/HTTP 复用）。 */
export function lifecycleArchives({ dataDir, policy }) {
  return listArchiveRuns(dataDir, resolveLifecyclePolicy(policy).archiveDir);
}

export function restoreLifecycleArchive({ db, dataDir, policy, runId, only = null }) {
  const manifestDir = path.join(path.resolve(dataDir), resolveLifecyclePolicy(policy).archiveDir, runId);
  return restoreArchiveRun({ db, dir: manifestDir, only });
}
