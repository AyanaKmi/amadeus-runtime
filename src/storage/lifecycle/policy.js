// 生命周期策略（S5）：数据分类、默认保留参数与可配置入口。
//
// 设计原则：
// - **分类决定「能不能删」，而不是状态标签**：例如 PromptSnapshot 的
//   `pending`/`orphaned` 只是线索，最终由「是否仍被 Session 引用 + 是否已过期」
//   决定（见 references.js 与 service.js 的条件）；
// - 高价值、不可重建的数据默认「保留」或「先归档再删」；
// - 可重建的派生物（索引、缓存、用量日汇总）可以直接清理，但必须先验证可重建性；
// - 策略可配置（config.lifecycle），默认值保守：宁可少删。

export const LIFECYCLE_CLASS = Object.freeze({
  CURRENT: 'CURRENT_STATE',           // 当前业务状态：只读不删
  ACTIVE_TASK: 'ACTIVE_TASK',         // 未完成任务/未完成交付：保留状态与关联
  LONG_TERM: 'LONG_TERM_MEMORY',      // 用户记忆与长期资料：按业务策略持续保留
  HISTORY: 'HISTORY_VERSION',         // 历史版本：按版本价值与恢复需求管理
  AUDIT: 'AUDIT_EVENT',               // 审计与事件：按追溯需求保留或归档
  DERIVED: 'DERIVED_REBUILDABLE',     // 可重建索引/缓存：重建校验后清理
  ARTIFACT: 'EXTERNAL_ARTIFACT',      // 外置文件：引用追踪 + 归档/回收
  TEMP: 'TEMP_FAILED',                // 临时/失败产物：TTL 与安全清理
});

/**
 * 默认策略。单位：天（days）或条数（keep）。
 * 所有项都可以被 config.lifecycle 覆盖；0 / false 表示关闭该项。
 */
export const DEFAULT_LIFECYCLE_POLICY = Object.freeze({
  enabled: false,                    // 默认关闭自动清理；由 CLI/页面显式触发
  dryRunDefault: true,               // 任何未显式 --apply 的调用都是预览
  batchSize: 200,                    // 每批删除行数（也是中断续跑的粒度）
  vacuumAfterBytes: 32 * 1048576,    // 单次清理释放超过该字节数才做 incremental_vacuum
  storageEventsDays: 30,             // 存储事件（审计）
  storageMetricsDays: 30,            // 容量采样（可重建）
  // S6-B 数据谱系审计：默认 **不自动删除**。审计事件与 audit_event_objects /
  // lineage_edges 是同一份证据，当前生命周期删除器只按单表归档；
  // 在实现「关系感知压缩」前，自动清理会把关系留成孤儿。容量与候选由
  // auditStats() / auditRetentionCandidates() 报告，由运维显式决定。
  auditEventsDays: 0,
  auditCriticalDays: 0,
  maintenanceRunsKeep: 100,          // 维护运行记录（审计）
  configRevisionsKeep: 200,          // 配置历史版本（保留最新 N 个 + current 引用链）
  promptSnapshotsDays: 30,           // 未链接快照的过期天数
  promptSnapshotsKeepLinked: true,   // 仍被 Session 引用的快照永不自动删除
  sessionProtectionDays: 7,          // 过期保护标记
  reminderOccurrencesDays: 90,       // 终态提醒 occurrence（历史）
  deliveryAttemptsDays: 90,          // 终态投递尝试（审计）
  memoryInactiveImpressionDays: 180, // 已被替换/结束的印象历史
  archiveDir: 'archive/lifecycle',   // 归档目录（相对 data）
  backupsKeep: 5,                    // 备份保留份数（至少保留 1 份）
  backupsMaxAgeDays: 30,             // 备份最大保留天数
  usageDaysKeepDays: 180,            // data/usage-days 汇总缓存
  videoCacheMaxAgeHours: 24,         // data/video-cache 临时文件
  downloadsMaxAgeHours: 72,          // data/downloads 视频下载产物（plugins/media-download）
  // 业务状态的自动清理默认关闭：Session/Chat/Task 的删除仍由各自领域策略负责。
  sessionsRetentionEnabled: false,
  chatRetentionEnabled: false,
});

const NUMBER_KEYS = new Set([
  'batchSize', 'vacuumAfterBytes', 'storageEventsDays', 'storageMetricsDays', 'maintenanceRunsKeep',
  'auditEventsDays', 'auditCriticalDays',
  'configRevisionsKeep', 'promptSnapshotsDays', 'sessionProtectionDays',
  'reminderOccurrencesDays', 'deliveryAttemptsDays', 'memoryInactiveImpressionDays',
  'backupsKeep', 'backupsMaxAgeDays', 'usageDaysKeepDays', 'videoCacheMaxAgeHours', 'downloadsMaxAgeHours',
]);
const BOOLEAN_KEYS = new Set([
  'enabled', 'dryRunDefault', 'promptSnapshotsKeepLinked', 'sessionsRetentionEnabled', 'chatRetentionEnabled',
]);

/** 合并配置（未知键忽略；类型不对回退默认，不做隐式类型转换）。 */
export function resolveLifecyclePolicy(overrides = {}) {
  const policy = { ...DEFAULT_LIFECYCLE_POLICY };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (NUMBER_KEYS.has(key)) {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) policy[key] = n;
      continue;
    }
    if (BOOLEAN_KEYS.has(key)) {
      if (typeof value === 'boolean') policy[key] = value;
      continue;
    }
    if (key === 'archiveDir' && typeof value === 'string' && value.trim()) policy[key] = value.trim();
  }
  policy.batchSize = Math.max(1, Math.min(5000, policy.batchSize));
  return policy;
}

/** 策略 → 人类可读摘要（HTTP/CLI 输出用）。 */
export function describePolicy(policy) {
  return [
    { item: 'storage_events', class: LIFECYCLE_CLASS.AUDIT, keep: `${policy.storageEventsDays} 天` },
    { item: 'audit_events（普通）', class: LIFECYCLE_CLASS.AUDIT, keep: policy.auditEventsDays > 0 ? `${policy.auditEventsDays} 天` : '默认关闭（关系感知压缩前不自动删）' },
    { item: 'audit_events（DELETE/MIGRATE/ARCHIVE/RESTORE）', class: LIFECYCLE_CLASS.AUDIT, keep: policy.auditCriticalDays > 0 ? `${policy.auditCriticalDays} 天` : '默认关闭（同上）' },
    { item: 'storage_metrics', class: LIFECYCLE_CLASS.DERIVED, keep: `${policy.storageMetricsDays} 天` },
    { item: 'maintenance_runs', class: LIFECYCLE_CLASS.AUDIT, keep: `最新 ${policy.maintenanceRunsKeep} 条` },
    { item: 'config_revisions', class: LIFECYCLE_CLASS.HISTORY, keep: `最新 ${policy.configRevisionsKeep} 个 + current 引用链` },
    { item: 'prompt_snapshots', class: LIFECYCLE_CLASS.HISTORY, keep: `${policy.promptSnapshotsDays} 天（且未被任何 Session 引用）` },
    { item: 'session_protection', class: LIFECYCLE_CLASS.HISTORY, keep: `过期 ${policy.sessionProtectionDays} 天后` },
    { item: 'reminder_occurrences', class: LIFECYCLE_CLASS.HISTORY, keep: `终态 ${policy.reminderOccurrencesDays} 天后` },
    { item: 'delivery_attempts', class: LIFECYCLE_CLASS.AUDIT, keep: `终态 ${policy.deliveryAttemptsDays} 天后` },
    { item: 'memory_impressions', class: LIFECYCLE_CLASS.LONG_TERM, keep: `有效行永久；已结束 ${policy.memoryInactiveImpressionDays} 天` },
    { item: 'cognition_documents', class: LIFECYCLE_CLASS.LONG_TERM, keep: '永不自动删除（只保留有界历史）' },
    { item: 'sessions / chat_messages / tasks', class: LIFECYCLE_CLASS.CURRENT, keep: '由各领域策略负责，S5 只报告' },
    { item: 'backups', class: LIFECYCLE_CLASS.ARTIFACT, keep: `最新 ${policy.backupsKeep} 份且 ≤ ${policy.backupsMaxAgeDays} 天` },
    { item: 'usage-days', class: LIFECYCLE_CLASS.DERIVED, keep: `${policy.usageDaysKeepDays} 天（可重建）` },
    { item: 'video-cache', class: LIFECYCLE_CLASS.TEMP, keep: `${policy.videoCacheMaxAgeHours} 小时` },
    { item: 'downloads', class: LIFECYCLE_CLASS.TEMP, keep: `${policy.downloadsMaxAgeHours} 小时（总量由插件按预算淘汰）` },
    { item: '中断备份 / 恢复残留', class: LIFECYCLE_CLASS.TEMP, keep: '立即清理（不删除完整备份与恢复留档）' },
  ];
}

/** 单项策略是否启用（0 天 = 关闭该项，而不是「立即删除」）。 */
export function policyEnabled(policy, key) {
  const value = policy[key];
  if (typeof value === 'number') return value > 0;
  return Boolean(value);
}

export const LIFECYCLE_CONFIG_KEY = 'lifecycle';
