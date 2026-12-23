// 订阅模块的 SQLite 存储：独立库文件，不与主库（data/amadeus.db）共用。
//
// 为什么独立文件：订阅数据是"外部世界的时间序列"，清理/备份/搬迁的节奏与聊天、
// 记忆完全不同；混进主库会让主库迁移被订阅数据拖住（设计 §1.2 解耦线：数据）。
//
// 四张表：
//   subscriptions  订阅定义 + 调度状态（revision 用于乐观锁）
//   sources        每个源的抓取状态（etag / last_modified / 指纹 / 异常态）
//   snapshots      标准化快照（正文 + 块 hash）
//   events         值得关注的变化（去重键唯一，输出给消费方）
//   runs           每次检查的执行记录（不产事件，只记账）
//
// 全部方法同步：node:sqlite 的 DatabaseSync 是同步 API，且调度器本身在事件循环里
// 串行执行检查，不需要引入异步事务语义。

import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { defineMigration } from '../storage/migrations.js';
import { SUBSCRIPTION_BASELINE_DDL } from './baseline-schema.js';
import { openMigratedDatabaseSync } from '../storage/open-storage.js';
import { sourceKeyOf, contentKeyOf } from './source-key.js';
import { STRUCTURAL_TYPES } from './classify.js';
import { notifyKindFor } from './eligibility.js';
import { modeAllowedForPolicy } from './scope.js';
import { normalizeDisplayName } from '../identity/names.js';

/**
 * 别名比较键：与身份域共用同一个规范化函数（NFKC + 折叠空白 + 去首尾），
 * 避免两个库各自 trim 导致同一个外号变成两个键。
 */
function aliasKeyOf(value) {
  try { return normalizeDisplayName(value).toLowerCase(); }
  catch { return String(value ?? '').trim().toLowerCase(); }
}

// Subscription schema baseline lives in ./baseline-schema.js (single definition).
export const SUBSCRIPTIONS_COMPONENT = 'subscriptions';

// Public column-name surface kept for the explicit migration/verification tool.
export const SUBSCRIPTION_EVENT_COLUMN_NAMES = Object.freeze([
  'attempts', 'claimed_at', 'notify', 'notify_version', 'delivery_cancelled', 'delivery_receipt',
  'event_scope_kind', 'retry_at', 'producer', 'decision_json', 'decision_code', 'model_mode',
  'analysis_deadline', 'analysis_attempts', 'capability_version', 'fence_at', 'receipt_late', 'eligible',
  'snapshot_id', 'run_id', 'subscription_revision', 'fetch_id', 'delivery_decision_json',
  'delivery_decision_code', 'delivery_snapshot_id', 'schema_version', 'event_kinds',
]);

export function missingSubscriptionEventColumns(presentColumns = []) {
  const present = new Set((presentColumns ?? []).map(String));
  return SUBSCRIPTION_EVENT_COLUMN_NAMES.filter(column => !present.has(column));
}

function verifySubscriptionBaseline(db) {
  const requiredTables = [
    'subscriptions', 'sources', 'snapshots', 'events', 'runs', 'subscription_revisions', 'delivery_snapshots',
    'deadlines', 'scope_audit', 'subject_aliases', 'scope_policies', 'module_state', 'subjects',
    'subject_identities', 'content_items', 'subscription_lifecycle', 'subscription_subjects',
    'subscription_acl', 'notify_recipients', 'subscription_upgrade_requests',
  ];
  const existing = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const missing = requiredTables.filter(name => !existing.has(name));
  if (missing.length) throw new Error(`subscriptions@1 verify: missing tables ${missing.join(', ')}`);
  const columns = new Set(db.prepare('PRAGMA table_info(events)').all().map(row => row.name));
  const missingColumns = SUBSCRIPTION_EVENT_COLUMN_NAMES.filter(name => !columns.has(name));
  if (missingColumns.length) throw new Error(`subscriptions@1 verify: events missing columns ${missingColumns.join(', ')}`);
}

export const SUBSCRIPTIONS_MIGRATIONS = Object.freeze([
  defineMigration({
    component: SUBSCRIPTIONS_COMPONENT,
    version: 1,
    id: 'subscriptions:1:baseline',
    sql: SUBSCRIPTION_BASELINE_DDL,
    verify: verifySubscriptionBaseline,
  }),
]);

const RETENTION = {
  snapshotsPerSource: 30, eventsDays: 90, runsDays: 30, itemsPerSource: 5000,
  // 投递内容快照与 events 同窗口；仍被任何存活事件（未决/延迟重试/已取消仍留档）
  // 引用的快照永不先于事件被清理。分批删除，重复清理幂等。
  deliverySnapshotsDays: 90, pruneBatchSize: 500,
};

const MAX_ITEM_TEXT = 20000;
const MAX_ITEM_DATA_BYTES = 256 * 1024;

function safeJson(text, fallback = {}) {
  try { return JSON.parse(text ?? ''); } catch { return fallback; }
}

/**
 * 人工重发后的自动重试预算：
 * `attempts` 是事件级单调尝试序号（claim 只增不减，作为 claim/fence/回执的持久化身份）；
 * 人工重发不清零它，而是把「预算起点」写进既有 delivery_decision_json.attemptBase。
 * 自动重试次数 = attempts - attemptBase（无起点视为 0）。
 */
function deliveryDecisionObject(text) {
  const value = safeJson(text, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function attemptBaseOfDecision(text) {
  const base = Number(deliveryDecisionObject(text).attemptBase);
  return Number.isFinite(base) && base >= 0 ? Math.floor(base) : 0;
}

/** 适配器给的条目 → 存储行；key 必须稳定（RSS guid / Steam gid / BF6 match id / release tag）。 */
function normalizeContentItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key ?? raw.id ?? '').trim().slice(0, 200);
  if (!key) return null;
  let dataJson = '{}';
  if (raw.data && typeof raw.data === 'object') {
    try {
      const serialized = JSON.stringify(raw.data);
      dataJson = Buffer.byteLength(serialized) > MAX_ITEM_DATA_BYTES
        ? JSON.stringify({ truncated: true, reason: 'data-too-large' })
        : serialized;
    } catch {
      dataJson = '{}';
    }
  }
  return {
    key,
    kind: String(raw.kind ?? 'item').trim().slice(0, 40) || 'item',
    title: String(raw.title ?? '').trim().slice(0, 300),
    url: String(raw.url ?? '').trim().slice(0, 2000),
    publishedAt: raw.publishedAt ? String(raw.publishedAt).trim().slice(0, 40) : null,
    text: String(raw.text ?? '').slice(0, MAX_ITEM_TEXT),
    dataJson
  };
}

function contentItemHash(item) {
  return createHash('sha1')
    .update([item.key, item.kind, item.title, item.url, item.publishedAt ?? '', item.text, item.dataJson].join('\u0000'))
    .digest('hex');
}

export function openSubscriptionStore({ file, now = () => new Date(), pruneOnOpen = true } = {}) {
  if (!file) throw new Error('openSubscriptionStore: file 必填');
  const target = path.resolve(file);
  // Independent subscriptions.db file/claim, opened + migrated through the
  // shared storage entry (open-storage.js → openDatabase + migrateSync registry).
  // Legacy columns/backfills/drop run inside one transaction in subscriptions@1;
  // version-too-new / checksum mismatch are refused by migrations.js.
  const { db, migration } = openMigratedDatabaseSync(
    { file: target, dataDir: path.dirname(target) },
    SUBSCRIPTIONS_MIGRATIONS,
  );

  const handle = db;
  const iso = () => now().toISOString();
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const schema = { components: migration.components };

  // Shared transaction primitive: BEGIN IMMEDIATE + write queue + SAVEPOINT
  // nesting + synchronous-callback guard (storage/transaction.js).
  function tx(fn) {
    return db.txSync(fn);
  }

  /**
   * 生命周期审计（必须在调用方的同一个事务里执行）。
   * detail 只放非敏感摘要：名称、类型、源数、间隔、事件类型、模型模式。
   */
  function writeLifecycle({ action, actor = 'owner', subscriptionId = '', scope = null, before = null, after = null, detail = null }) {
    run(`INSERT INTO subscription_lifecycle
      (at, subscription_id, action, actor, scope_kind, scope_id, revision_before, revision_after, detail_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    iso(), String(subscriptionId), String(action), String(actor ?? 'owner'),
    scope?.kind ?? 'owner', scope?.id ?? '', before ?? null, after ?? null,
    detail ? JSON.stringify(detail) : null);
  }

  function definitionSummary(definition) {
    if (!definition) return null;
    return {
      name: definition.name ?? '', kind: definition.kind ?? '',
      enabled: definition.enabled !== false,
      sources: Array.isArray(definition.sources) ? definition.sources.length : 0,
      intervalSec: definition.schedule?.intervalSec ?? null,
      detectTypes: Array.isArray(definition.detect?.types) ? [...definition.detect.types] : [],
      modelScreen: definition.policy?.modelScreen ?? 'inherit'
    };
  }

  /**
   * P0：订阅 revision 快照。只在定义实际修改时追加；同一 revision 已存在则跳过（幂等）。
   * `setEnabled` 等"只改运行状态"的路径不调用它——revision 递增不等于定义变化。
   */
  function writeRevision(subscriptionId, revision, definitionJson, at = iso()) {
    if (revision === null || revision === undefined || !definitionJson) return false;
    const written = run(`INSERT OR IGNORE INTO subscription_revisions
      (subscription_id, revision, definition_json, created_at) VALUES (?, ?, ?, ?)`,
    String(subscriptionId), Number(revision), String(definitionJson), at);
    return written.changes === 1;
  }

  function cancelDelivery(subscriptionsSql, args = [], code = 'CANCELLED_ON_POLICY') {
    // P0：取消是 delivery 结论，写 delivery_decision_*；create 的 decision_json/decision_code 保持不变。
    run(`UPDATE events SET delivery_cancelled = 1, retry_at = NULL,
      delivery_receipt = CASE WHEN status = 'pending' THEN ? ELSE delivery_receipt END,
      delivery_decision_code = CASE WHEN status = 'pending' THEN ? ELSE delivery_decision_code END,
      delivery_decision_json = CASE WHEN status = 'pending' THEN json_object(
        'version', 1, 'stage', 'delivery', 'code', ?, 'eligible', 0,
        'state', 'cancelled', 'reason', 'subscription-or-policy-changed'
      ) ELSE delivery_decision_json END,
      status = CASE WHEN status = 'pending' THEN 'stored' ELSE status END
      WHERE status IN ('pending', 'sending') AND subscription_id IN (${subscriptionsSql})`,
    JSON.stringify({ state: 'cancelled', reason: 'subscription-or-policy-changed' }), String(code), String(code), ...args);
  }

  /** 与 claimPending 同一口径的 pending 计数（日报溢出用）。 */
  function countPendingRows(scopes, modes, notify) {
    const scopeList = Array.isArray(scopes) ? scopes.filter(item => item?.kind) : [];
    if (!scopeList.length) return 0;
    const modeList = Array.isArray(modes) ? modes.map(String).filter(Boolean) : [];
    const where = ["e.status = 'pending'", 's.enabled = 1', 'e.delivery_cancelled = 0'];
    const args = [];
    where.push(`(${scopeList.map(() => '(s.scope_kind = ? AND s.scope_id = ?)').join(' OR ')})`);
    for (const item of scopeList) args.push(item.kind, item.id ?? '');
    if (modeList.length) {
      where.push(`json_extract(s.config_json, '$.notify.mode') IN (${modeList.map(() => '?').join(', ')})`);
      args.push(...modeList);
      where.push("e.notify = 'digest'");
    } else if (notify) {
      where.push('e.notify = ?');
      args.push(String(notify));
    }
    const row = one(`SELECT COUNT(*) AS c FROM events e JOIN subscriptions s ON s.id = e.subscription_id
      WHERE ${where.join(' AND ')}`, ...args);
    return Number(row?.c) || 0;
  }

  function deliveryIsCurrent(event, notify) {
    const sub = api.get(event.subscriptionId);
    if (!sub?.enabled) return false;
    const policy = api.getScopePolicy(sub.scope);
    // 与 eligibility.notifyKindFor 同一口径：形态由订阅 mode 决定，作用域只给通道闸门。
    const current = notifyKindFor({
      scope: sub.scope,
      mode: sub.config?.notify?.mode ?? null,
      scopePolicy: policy,
      type: String(event?.type ?? '')
    });
    return current === notify && (policy?.version ?? 0) === (event.notifyVersion ?? 0)
      && (event.notify === notify || (event.notify === null && ['immediate', 'owner-digest'].includes(notify)));
  }

  function rowToSubscription(row) {
    if (!row) return null;
    return {
      id: row.id,
      revision: row.revision,
      schemaVersion: row.schema_version,
      name: row.name,
      kind: row.kind,
      enabled: Boolean(row.enabled),
      config: JSON.parse(row.config_json),
      nextCheckAt: row.next_check_at,
      // WP2b：正常检查排期；老行 NULL = 下次到期时按正常检查处理并补齐。
      nextNormalCheckAt: row.next_normal_check_at ?? null,
      lastCheckAt: row.last_check_at,
      lastSuccessAt: row.last_success_at,
      lastError: row.last_error,
      consecutiveFailures: row.consecutive_failures,
      origin: JSON.parse(row.origin_json ?? '{}'),
      // 作用域是归属键；origin 只是审计（谁、何时、经哪条路径），不参与过滤。
      scope: { kind: row.scope_kind ?? 'owner', id: row.scope_id ?? '' },
      actorId: row.actor_id ?? 'owner',
      // scheduled=按时轮询；on-demand=不进调度，只由"查一下"触发。
      scheduleMode: row.schedule_mode === 'on-demand' ? 'on-demand' : 'scheduled',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at ?? null,
      // P2 最小版：自动退役只暂停；reason 为空 = 不是自动停的。
      autoPausedReason: row.auto_paused_reason ?? null,
      autoPausedAt: row.auto_paused_at ?? null
    };
  }

  function policyRow(row) {
    return {
      scope: { kind: row.scope_kind, id: row.scope_id },
      notify: row.notify,
      // 兼容读：qq-immediate 本来就意味着逐条，不要求老库回填 allow_immediate。
      allowImmediate: row.notify === 'qq-immediate' || Number(row.allow_immediate) === 1,
      allowImmediateRaw: Number(row.allow_immediate) === 1,
      upgradeApproval: row.upgrade_approval ?? 'none',
      approvedAt: row.approved_at ?? null,
      approvedBy: row.approved_by ?? null,
      // 按群可配的汇总时间（缺省 = 全局 09:00 / 周一）。
      digestAt: row.digest_at ?? null,
      digestWeekday: row.digest_weekday == null ? null : Number(row.digest_weekday),
      digestTimeZone: row.digest_timezone ?? null,
      version: row.notify_version,
      updatedAt: row.updated_at
    };
  }

  /** P2 最小版：待审请求行 → camelCase（状态只有 pending/approved/rejected/expired/superseded）。 */
  function upgradeRow(row, at = null) {
    const state = row.state === 'pending' && at && String(row.expires_at) <= String(at)
      ? 'expired'    // 虚拟态：读时不写库，避免"只读诊断"变成写路径
      : row.state;
    return {
      id: row.id,
      subscriptionId: row.subscription_id,
      scope: { kind: row.scope_kind ?? 'owner', id: row.scope_id ?? '' },
      actorId: row.actor_id,
      fromMode: row.from_mode ?? null,
      toMode: row.to_mode,
      state,
      requestedAt: row.requested_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at ?? null,
      decidedBy: row.decided_by ?? null,
      appliedRevision: row.applied_revision == null ? null : Number(row.applied_revision),
      note: row.note ?? null
    };
  }

  /** N1：ACL 行 → 判定/展示用形状（camelCase；actions 解析成数组）。 */
  function aclRow(row) {
    if (!row) return null;
    let actions = [];
    try { actions = JSON.parse(row.actions_json ?? '[]'); } catch { actions = []; }
    return {
      id: row.id,
      resourceKind: row.resource_kind,
      resourceId: row.resource_id,
      personId: row.person_id,
      actions: Array.isArray(actions) ? actions.map(String) : [],
      state: row.state,
      grantedBy: row.granted_by,
      grantedAt: row.granted_at,
      revokedAt: row.revoked_at ?? null,
      accountPlatform: row.account_platform ?? null,
      accountUid: row.account_uid ?? null,
      accountSnapshotAt: row.account_snapshot_at ?? null
    };
  }

  function subjectLinkRow(row) {
    return row ? {
      id: row.id,
      subscriptionId: row.subscription_id,
      subjectId: row.subject_id,
      relation: row.relation,
      createdBy: row.created_by,
      createdAt: row.created_at
    } : null;
  }

  /** N5a：收件人同意行。 */
  function recipientRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      subscriptionId: row.subscription_id,
      personId: row.person_id,
      targetKind: row.target_kind,
      targetId: row.target_id,
      state: row.state,
      source: row.source,
      grantedBy: row.granted_by,
      grantedAt: row.granted_at ?? null,
      revokedAt: row.revoked_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at ?? null
    };
  }

  function aliasRow(row) {
    return {
      scope: { kind: row.scope_kind, id: row.scope_id },
      alias: row.alias,
      subjectKind: row.subject_kind,
      subjectId: row.subject_id,
      personKey: row.person_key ?? null,
      note: row.note ?? '',
      createdBy: row.created_by,
      createdAt: row.created_at
    };
  }

  function subjectRow(row) {
    if (!row) return null;
    return {
      subjectId: row.subject_id,
      displayName: row.display_name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at ?? null
    };
  }

  function identityRow(row) {
    if (!row) return null;
    return {
      subjectId: row.subject_id,
      kind: row.kind,
      externalId: row.external_id,
      label: row.label ?? '',
      scope: { kind: row.scope_kind, id: row.scope_id },
      source: row.source,
      createdAt: row.created_at
    };
  }

  const api = {
    get file() { return file; },
    get schemaVersion() { return { component: SUBSCRIPTIONS_COMPONENT, version: schema.components?.[SUBSCRIPTIONS_COMPONENT] ?? null }; },
    close() { try { db.close(); } catch { /* 幂等关闭 */ } },
    /**
     * 同步原子提交入口（复用 BEGIN IMMEDIATE + SAVEPOINT）。
     * 回调必须是同步函数：网络/模型/Sender 调用必须在调用前完成；回调抛错整体回滚。
     */
    atomic(fn) { return tx(fn); },

    count() { return Number(one('SELECT COUNT(*) AS n FROM subscriptions WHERE deleted_at IS NULL').n); },

    list({ kind = '', enabled = null, scope = null } = {}) {
      const where = ['deleted_at IS NULL'];
      const args = [];
      if (kind) { where.push('kind = ?'); args.push(kind); }
      if (enabled !== null) { where.push('enabled = ?'); args.push(enabled ? 1 : 0); }
      if (scope) { where.push('scope_kind = ?', 'scope_id = ?'); args.push(scope.kind, scope.id ?? ''); }
      const sql = `SELECT * FROM subscriptions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC`;
      return all(sql, ...args).map(rowToSubscription);
    },

    /** 配额计数：与 create 同一事务里读，避免"读到还差一条"的并发窗口。 */
    countScope({ kind, id }) {
      return Number(one('SELECT COUNT(*) AS n FROM subscriptions WHERE scope_kind = ? AND scope_id = ? AND deleted_at IS NULL', kind, id ?? '').n);
    },

    countScopeActor({ scope, actorId }) {
      return Number(one('SELECT COUNT(*) AS n FROM subscriptions WHERE scope_kind = ? AND scope_id = ? AND actor_id = ? AND deleted_at IS NULL',
        scope.kind, scope.id ?? '', String(actorId)).n);
    },

    /**
     * P0：幂等 backfill——只给当前订阅补"当前 revision"的完整定义快照，已有则跳过。
     * 历史 revision 不补造；用途是让存量订阅在升级后也有一个可回放的起点。
     */
    backfillRevisions() {
      return tx(() => {
        let written = 0;
        for (const row of all('SELECT id, revision, config_json FROM subscriptions WHERE deleted_at IS NULL')) {
          if (writeRevision(row.id, row.revision, row.config_json)) written += 1;
        }
        return written;
      });
    },

    /** 某条订阅的 revision 快照列表（只读；新→旧）。 */
    listRevisions(subscriptionId) {
      return all('SELECT * FROM subscription_revisions WHERE subscription_id = ? ORDER BY revision DESC',
        String(subscriptionId)).map(row => ({
        subscriptionId: row.subscription_id,
        revision: Number(row.revision),
        definition: (() => { try { return JSON.parse(row.definition_json); } catch { return null; } })(),
        createdAt: row.created_at
      }));
    },

    /** 事件回放查找：取 revision <= 给定值的最新快照；找不到返回 null（历史缺失，不近似）。 */
    revisionAt({ subscriptionId, revision }) {
      if (revision === null || revision === undefined) return null;
      const row = one(`SELECT * FROM subscription_revisions
        WHERE subscription_id = ? AND revision <= ? ORDER BY revision DESC LIMIT 1`,
      String(subscriptionId), Number(revision));
      if (!row) return null;
      return {
        subscriptionId: row.subscription_id,
        revision: Number(row.revision),
        definition: (() => { try { return JSON.parse(row.definition_json); } catch { return null; } })(),
        createdAt: row.created_at
      };
    },

    /** 作用域动作账本里的计数：包含已删除的创建记录，用于"每天建几条"这类尝试上限。 */
    countScopeActionsSince({ scope, actorId = null, action = 'create', since }) {
      const where = ['scope_kind = ?', 'scope_id = ?', 'action = ?', 'at >= ?'];
      const args = [scope.kind, scope.id ?? '', String(action), String(since)];
      if (actorId !== null) { where.push('actor_id = ?'); args.push(String(actorId)); }
      return Number(one(`SELECT COUNT(*) AS n FROM scope_audit WHERE ${where.join(' AND ')}`, ...args).n);
    },

    // ── 作用域投递策略（notify）与模块级小状态 ────────────────────────────

    getScopePolicy({ kind, id }) {
      const row = one('SELECT * FROM scope_policies WHERE scope_kind = ? AND scope_id = ?', kind, id ?? '');
      return row ? policyRow(row) : null;
    },

    listScopePolicies({ notify = null } = {}) {
      const rows = notify
        ? all('SELECT * FROM scope_policies WHERE notify = ? ORDER BY scope_kind, scope_id', String(notify))
        : all('SELECT * FROM scope_policies ORDER BY scope_kind, scope_id');
      return rows.map(policyRow);
    },

    /** 写入/覆盖某个作用域的投递策略。群作用域的合法值由 scope.js 校验（这里只存）。 */
    setScopePolicy({ scope, notify, actor = 'owner', expectedVersion, digestAt, digestWeekday, digestTimeZone, allowImmediate, upgradeApproval }) {
      return tx(() => {
        const current = api.getScopePolicy(scope);
        if (expectedVersion !== undefined && expectedVersion !== (current?.version ?? null)) {
          throw Object.assign(new Error('通知设置已变化，请重新操作'), { code: 'REVISION_CONFLICT' });
        }
        // 新字段未传时保持库里现值（不用 policyRow 的兼容映射，避免把 qq-immediate 的隐式允许带进 qq-digest）。
        const raw = one('SELECT allow_immediate, upgrade_approval, digest_timezone FROM scope_policies WHERE scope_kind = ? AND scope_id = ?',
          scope.kind, scope.id ?? '');
        const nextAllow = allowImmediate === undefined || allowImmediate === null
          ? Number(raw?.allow_immediate ?? 0)
          : (allowImmediate ? 1 : 0);
        const nextApproval = upgradeApproval === undefined || upgradeApproval === null
          ? String(raw?.upgrade_approval ?? 'none')
          : String(upgradeApproval);
        const nextDigestTz = digestTimeZone === undefined
          ? (raw?.digest_timezone ?? null)
          : (digestTimeZone === null || digestTimeZone === '' ? null : String(digestTimeZone));
        const channelsSame = nextAllow === Number(raw?.allow_immediate ?? 0)
          && nextApproval === String(raw?.upgrade_approval ?? 'none');
        const digestSame = (digestAt === undefined || digestAt === current?.digestAt)
          && (digestWeekday === undefined || digestWeekday === current?.digestWeekday)
          && nextDigestTz === (raw?.digest_timezone ?? null);
        if (current?.notify === notify && channelsSame && digestSame
          && !(scope.kind === 'personal' && notify === 'none' && actor !== 'destination-revoked')) return current;
        const at = iso();
        run(`INSERT INTO scope_policies (scope_kind, scope_id, notify, allow_immediate, upgrade_approval, approved_at, approved_by, updated_at, notify_version, digest_at, digest_weekday, digest_timezone)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
          ON CONFLICT(scope_kind, scope_id) DO UPDATE SET
            notify = excluded.notify, approved_at = excluded.approved_at,
            approved_by = excluded.approved_by, updated_at = excluded.updated_at,
            notify_version = notify_version + 1,
            allow_immediate = excluded.allow_immediate,
            upgrade_approval = excluded.upgrade_approval,
            digest_at = COALESCE(excluded.digest_at, scope_policies.digest_at),
            digest_weekday = COALESCE(excluded.digest_weekday, scope_policies.digest_weekday),
            digest_timezone = excluded.digest_timezone`,
        scope.kind, scope.id ?? '', notify, nextAllow, nextApproval, at, actor, at, digestAt ?? null, digestWeekday ?? null, nextDigestTz);
        cancelDelivery('SELECT id FROM subscriptions WHERE scope_kind = ? AND scope_id = ? AND deleted_at IS NULL', [scope.kind, scope.id], 'CANCELLED_ON_POLICY');
        // P2 余项：策略收回后，把不再合法的订阅形态降为 silent（只入库），并在同一事务留审计。
        const downgraded = [];
        const policyNow = { notify, allowImmediate: nextAllow === 1, upgradeApproval: nextApproval };
        for (const row of all(`SELECT id, revision, config_json FROM subscriptions
            WHERE scope_kind = ? AND scope_id = ? AND deleted_at IS NULL AND enabled = 1`, scope.kind, scope.id ?? '')) {
          let definition = null;
          try { definition = JSON.parse(row.config_json ?? '{}'); } catch { continue; }
          const mode = definition?.notify?.mode ?? null;
          if (!mode || mode === 'silent') continue;
          if (modeAllowedForPolicy(scope, mode, policyNow)) continue;
          definition.notify = { ...(definition.notify ?? {}), mode: 'silent' };
          run('UPDATE subscriptions SET config_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
            JSON.stringify(definition), at, row.id);
          // 策略收回也是定义变化：事件回放需要能还原降级后的形态。
          writeRevision(row.id, Number(row.revision) + 1, JSON.stringify(definition), at);
          writeLifecycle({
            action: 'policy_downgrade', actor, subscriptionId: row.id, scope,
            before: row.revision, after: row.revision + 1,
            detail: { from: mode, to: 'silent', policy: notify }
          });
          downgraded.push({ id: row.id, from: mode });
        }
        // Phase 4：策略与授权变更留审计（同事务）。
        writeLifecycle({
          action: 'policy', actor, subscriptionId: '',
          scope: { kind: scope.kind, id: scope.id ?? '' },
          detail: {
            notify, previousNotify: current?.notify ?? 'none', version: (current?.version ?? 0) + 1,
            allowImmediate: nextAllow === 1, previousAllowImmediate: Number(raw?.allow_immediate ?? 0) === 1,
            upgradeApproval: nextApproval, previousUpgradeApproval: String(raw?.upgrade_approval ?? 'none'),
            digestTimeZone: nextDigestTz,
            downgraded
          }
        });
        return api.getScopePolicy(scope);
      });
    },

    /**
     * 按群覆盖汇总时间：只改 digest_at/digest_weekday/digest_timezone，不动通知授权、不动 notify_version，
     * 也不取消在途投递（改时间不该让已经排好的通知作废）。
     */
    setScopeDigestSchedule({ scope, atLocal = null, weekday = null, timezone = undefined, actor = 'owner' } = {}) {
      return tx(() => {
        const current = api.getScopePolicy(scope);
        if (!current) {
          throw Object.assign(new Error('这个群还没有通知授权，先批准通知再设时间'), { code: 'SCOPE_NOTIFY_OFF', status: 403 });
        }
        const at = iso();
        run(`UPDATE scope_policies SET digest_at = ?, digest_weekday = ?, digest_timezone = ?, updated_at = ?
          WHERE scope_kind = ? AND scope_id = ?`,
        atLocal === null || atLocal === undefined ? null : String(atLocal),
        weekday === null || weekday === undefined ? null : Number(weekday),
        timezone === undefined ? (current.digestTimeZone ?? null) : (timezone === null || timezone === '' ? null : String(timezone)),
        at, scope.kind, scope.id ?? '');
        writeLifecycle({
          action: 'digest_time', actor, subscriptionId: '',
          scope: { kind: scope.kind, id: scope.id ?? '' },
          detail: { atLocal: atLocal ?? null, weekday: weekday ?? null, timezone: timezone === undefined ? (current.digestTimeZone ?? null) : (timezone || null) }
        });
        return api.getScopePolicy(scope);
      });
    },

    // ── P2 最小版：群内升级待审队列 ──────────────────────────────────────

    /**
     * 读时懒过期：`expires_at` 已过的 pending 一律改 expired。
     * 不挂定时器——队列的语义是"24h 内没批就失效"，不是"24h 时必须有人跑批"。
     */
    sweepUpgradeRequests({ at = null } = {}) {
      const stamp = at ?? iso();
      const result = run(`UPDATE subscription_upgrade_requests SET state = 'expired', decided_at = ?
        WHERE state = 'pending' AND expires_at <= ?`, stamp, stamp);
      return Number(result?.changes) || 0;
    },

    getUpgradeRequest(id) {
      const row = one('SELECT * FROM subscription_upgrade_requests WHERE id = ?', String(id));
      return row ? upgradeRow(row) : null;
    },

    listUpgradeRequests({ state = null, subscriptionId = null, limit = 50 } = {}) {
      const where = [];
      const args = [];
      // 过期在投影层结算（pending + 已过期 → expired），**不写库**；真正的状态落库只发生在
      // upsert（清理旧 pending）和 decide（决定）时。
      const at = iso();
      if (state) { where.push('state = ?'); args.push(String(state)); }
      if (subscriptionId) { where.push('subscription_id = ?'); args.push(String(subscriptionId)); }
      const sql = `SELECT * FROM subscription_upgrade_requests${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
        ORDER BY requested_at DESC, rowid DESC LIMIT ?`;
      const items = all(sql, ...args, Math.max(1, Number(limit) || 50)).map(row => upgradeRow(row, at));
      // 虚拟过期后再按请求的状态过滤：`--state pending` 不该把已过期的请求列成待批。
      return state ? items.filter(item => item.state === String(state)) : items;
    },

    /** 一条订阅最多一条 pending：新请求把旧 pending 标 superseded（保留历史），不删除。 */
    upsertUpgradeRequest({ subscriptionId, scope, actorId = 'owner', fromMode = null, toMode, ttlMs = 24 * 60 * 60 * 1000, at = null }) {
      const stamp = at ?? iso();
      const expiresAt = new Date(Date.parse(stamp) + Math.max(60_000, Number(ttlMs) || 0)).toISOString();
      return tx(() => {
        api.sweepUpgradeRequests({ at: stamp });
        run(`UPDATE subscription_upgrade_requests SET state = 'superseded', decided_at = ?, note = 'replaced-by-new-request'
          WHERE subscription_id = ? AND state = 'pending'`, stamp, String(subscriptionId));
        const id = `upr-${randomUUID()}`;
        run(`INSERT INTO subscription_upgrade_requests
          (id, subscription_id, scope_kind, scope_id, actor_id, from_mode, to_mode, state, requested_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        id, String(subscriptionId), scope?.kind ?? 'owner', scope?.id ?? '', String(actorId),
        fromMode ?? null, String(toMode), stamp, expiresAt);
        writeLifecycle({
          action: 'upgrade_request', actor: actorId, subscriptionId,
          scope: { kind: scope?.kind ?? 'owner', id: scope?.id ?? '' },
          detail: { requestId: id, fromMode: fromMode ?? null, toMode: String(toMode), expiresAt }
        });
        return api.getUpgradeRequest(id);
      });
    },

    /** 只改状态：真正把 mode 写回订阅由 service 负责（同一 revision 语义）。 */
    decideUpgradeRequest({ id, state, actor = 'owner', revision = null, note = null, at = null }) {
      const stamp = at ?? iso();
      const result = run(`UPDATE subscription_upgrade_requests SET state = ?, decided_at = ?, decided_by = ?,
        applied_revision = ?, note = COALESCE(?, note)
        WHERE id = ? AND state = 'pending'`, String(state), stamp, String(actor), revision ?? null, note, String(id));
      if (!Number(result?.changes)) {
        throw Object.assign(new Error('待审请求已不在待批状态'), { code: 'APPROVAL_NOT_PENDING', status: 409 });
      }
      writeLifecycle({
        action: state === 'approved' ? 'upgrade_approve' : 'upgrade_reject',
        actor, subscriptionId: api.getUpgradeRequest(id)?.subscriptionId ?? '',
        detail: { requestId: String(id), state: String(state), revision: revision ?? null, note: note ?? null }
      });
      return api.getUpgradeRequest(id);
    },

    /** 作用域总览：订阅数 + 事件数 + 策略（CLI / 未来的控制台用）。 */
    listScopes() {
      const map = new Map();
      const touch = (kind, id) => {
        const key = `${kind}:${id}`;
        if (!map.has(key)) map.set(key, { scope: { kind, id }, subscriptions: 0, pending: 0, stored: 0, policy: null });
        return map.get(key);
      };
      for (const row of all('SELECT scope_kind, scope_id, COUNT(*) AS n FROM subscriptions GROUP BY scope_kind, scope_id')) {
        touch(row.scope_kind, row.scope_id).subscriptions = Number(row.n);
      }
      for (const row of all(`SELECT s.scope_kind AS kind, s.scope_id AS sid, e.status AS status, COUNT(*) AS n
        FROM events e JOIN subscriptions s ON s.id = e.subscription_id
        WHERE e.status IN ('pending', 'sending', 'stored') GROUP BY s.scope_kind, s.scope_id, e.status`)) {
        const item = touch(row.kind, row.sid);
        if (row.status === 'stored') item.stored = Number(row.n);
        else item.pending += Number(row.n);
      }
      for (const policy of api.listScopePolicies()) touch(policy.scope.kind, policy.scope.id).policy = policy;
      return [...map.values()];
    },

    getState(key) {
      const row = one('SELECT value FROM module_state WHERE key = ?', String(key));
      if (!row) return null;
      try { return JSON.parse(row.value); } catch { return null; }
    },

    setState(key, value) {
      const at = iso();
      run(`INSERT INTO module_state (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      String(key), JSON.stringify(value ?? null), at);
      return value;
    },

    get(id) {
      return rowToSubscription(one('SELECT * FROM subscriptions WHERE id = ? AND deleted_at IS NULL', id));
    },

    /** N5：包含已软删除的行（恢复/诊断用）。 */
    getIncludingDeleted(id) {
      return rowToSubscription(one('SELECT * FROM subscriptions WHERE id = ?', String(id ?? '')));
    },

    getDeleted(id) {
      return rowToSubscription(one('SELECT * FROM subscriptions WHERE id = ? AND deleted_at IS NOT NULL', String(id)));
    },

    listDeleted() {
      return all('SELECT * FROM subscriptions WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC')
        .map(rowToSubscription);
    },

    // ── 主体别名 ──────────────────────────────────────────────────────────
    getAlias({ scope, alias }) {
      const row = one('SELECT * FROM subject_aliases WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
        scope.kind, scope.id ?? '', String(alias));
      return row ? aliasRow(row) : null;
    },

    listAliases({ scope, subjectKind = null, subjectId = null } = {}) {
      const where = ['scope_kind = ?', 'scope_id = ?'];
      const args = [scope.kind, scope.id ?? ''];
      if (subjectKind) { where.push('subject_kind = ?'); args.push(String(subjectKind)); }
      if (subjectId !== null) { where.push('subject_id = ?'); args.push(String(subjectId)); }
      return all(`SELECT * FROM subject_aliases WHERE ${where.join(' AND ')} ORDER BY created_at ASC`, ...args)
        .map(aliasRow);
    },

    /** 只读治理用：跨作用域列出全部别名（不按 scope 过滤）。 */
    listAllAliases() {
      return all('SELECT * FROM subject_aliases ORDER BY scope_kind ASC, scope_id ASC, created_at ASC').map(aliasRow);
    },

    countAliases({ scope }) {
      return Number(one('SELECT COUNT(*) AS n FROM subject_aliases WHERE scope_kind = ? AND scope_id = ?',
        scope.kind, scope.id ?? '').n);
    },

    /**
     * 写别名。先入为主：已存在且 overwrite=false 时抛 ALIAS_EXISTS（带上现有指向）；
     * 指向完全相同则视为幂等（exists:true, changed:false），不报错。
     */
    setAlias({ scope, alias, subjectKind, subjectId, note = '', createdBy = 'owner', overwrite = false, personKey = null }) {
      const at = iso();
      return tx(() => {
        const existing = one('SELECT * FROM subject_aliases WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
          scope.kind, scope.id ?? '', String(alias));
        const key = personKey ? String(personKey) : null;
        // 规范化等价：先入为主也要认「同一个称呼的不同写法」。
        // 否则 "丛雨" 与 "丛雨 " 会成为两个键，同一个人（或两个人都）认领同一个外号。
        if (!existing) {
          const want = aliasKeyOf(alias);
          const twin = all('SELECT * FROM subject_aliases WHERE scope_kind = ? AND scope_id = ?',
            scope.kind, scope.id ?? '').find(row => aliasKeyOf(row.alias) === want);
          if (twin) {
            const sameTwin = twin.subject_kind === subjectKind && String(twin.subject_id) === String(subjectId)
              && (twin.person_key ?? null) === key;
            if (sameTwin) return { ...aliasRow(twin), exists: true, changed: false };
            throw Object.assign(new Error(`别名「${alias}」已被占用：${twin.subject_kind}:${twin.subject_id}`), {
              code: 'ALIAS_EXISTS', status: 409, existing: aliasRow(twin),
            });
          }
        }
        const same = existing && existing.subject_kind === subjectKind && String(existing.subject_id) === String(subjectId)
          && (existing.person_key ?? null) === key;
        if (existing && same) return { ...aliasRow(existing), exists: true, changed: false };
        if (existing && !overwrite) {
          throw Object.assign(new Error(`别名「${alias}」已被占用：${existing.subject_kind}:${existing.subject_id}`), {
            code: 'ALIAS_EXISTS', status: 409,
            existing: aliasRow(existing)
          });
        }
        if (existing) {
          run(`UPDATE subject_aliases SET subject_kind = ?, subject_id = ?, person_key = ?, note = ?, created_by = ? WHERE scope_kind = ? AND scope_id = ? AND alias = ?`,
            subjectKind, String(subjectId), key, String(note ?? ''), String(createdBy), scope.kind, scope.id ?? '', String(alias));
          return { ...aliasRow(one('SELECT * FROM subject_aliases WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
            scope.kind, scope.id ?? '', String(alias))), exists: true, changed: true };
        }
        run(`INSERT INTO subject_aliases (scope_kind, scope_id, alias, subject_kind, subject_id, person_key, note, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        scope.kind, scope.id ?? '', String(alias), subjectKind, String(subjectId), key, String(note ?? ''), String(createdBy), at);
        return { ...aliasRow(one('SELECT * FROM subject_aliases WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
          scope.kind, scope.id ?? '', String(alias))), exists: false, changed: true };
      });
    },

    deleteAlias({ scope, alias }) {
      return tx(() => {
        const existing = api.getAlias({ scope, alias });
        if (!existing) return null;
        run('DELETE FROM subject_aliases WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
          scope.kind, scope.id ?? '', String(alias));
        return existing;
      });
    },

    // ── 主体（person）：跨平台同一个人 ─────────────────────────────────
    // 别名仍然一对一指向某个身份；person_key 把同一人的多个身份/多个外号归到一起。
    // 旧数据 person_key 为 null 时保持原行为；查询侧按需展开 identities。
    listSubjects() {
      return all('SELECT * FROM subjects ORDER BY created_at ASC').map(row => ({
        ...subjectRow(row),
        identities: all('SELECT * FROM subject_identities WHERE subject_id = ? ORDER BY kind, external_id', row.subject_id).map(identityRow)
      }));
    },

    getSubject(subjectId) {
      const row = one('SELECT * FROM subjects WHERE subject_id = ?', String(subjectId));
      if (!row) return null;
      return {
        ...subjectRow(row),
        identities: all('SELECT * FROM subject_identities WHERE subject_id = ? ORDER BY kind, external_id', row.subject_id).map(identityRow)
      };
    },

    setSubject({ subjectId = null, displayName } = {}) {
      const name = String(displayName ?? '').trim();
      if (!name) throw Object.assign(new Error('主体名称不能为空'), { code: 'SUBJECT_INVALID', status: 400 });
      const at = iso();
      return tx(() => {
        const id = subjectId ? String(subjectId) : `subj_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        if (one('SELECT 1 AS ok FROM subjects WHERE subject_id = ?', id)) {
          run('UPDATE subjects SET display_name = ?, updated_at = ? WHERE subject_id = ?', name, at, id);
        } else {
          run('INSERT INTO subjects (subject_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)', id, name, at, at);
        }
        return api.getSubject(id);
      });
    },

    addIdentity({ subjectId, kind, externalId, label = '', scope = null, source = 'manual' } = {}) {
      const id = String(subjectId ?? '').trim();
      const type = String(kind ?? '').trim();
      const external = String(externalId ?? '').trim();
      if (!id || !type || !external) {
        throw Object.assign(new Error('identity 缺少 subjectId/kind/externalId'), { code: 'IDENTITY_INVALID', status: 400 });
      }
      const at = iso();
      return tx(() => {
        if (!one('SELECT 1 AS ok FROM subjects WHERE subject_id = ?', id)) {
          throw Object.assign(new Error(`主体不存在：${id}`), { code: 'SUBJECT_NOT_FOUND', status: 404 });
        }
        run(`INSERT INTO subject_identities (subject_id, kind, external_id, label, scope_kind, scope_id, source, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(subject_id, kind, external_id) DO UPDATE SET
            label = excluded.label, scope_kind = excluded.scope_kind, scope_id = excluded.scope_id, source = excluded.source`,
        id, type, external, String(label ?? ''), scope?.kind ?? 'owner', scope?.id ?? '', String(source ?? 'manual'), at);
        return identityRow(one('SELECT * FROM subject_identities WHERE subject_id = ? AND kind = ? AND external_id = ?',
          id, type, external));
      });
    },

    removeIdentity({ subjectId, kind, externalId } = {}) {
      return tx(() => {
        const result = run('DELETE FROM subject_identities WHERE subject_id = ? AND kind = ? AND external_id = ?',
          String(subjectId ?? ''), String(kind ?? ''), String(externalId ?? ''));
        return { removed: Number(result?.changes ?? 0) > 0 };
      });
    },

    linkAlias({ scope, alias, subjectId = null } = {}) {
      return tx(() => {
        const existing = one('SELECT * FROM subject_aliases WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
          scope.kind, scope.id ?? '', String(alias));
        if (!existing) return null;
        run('UPDATE subject_aliases SET person_key = ? WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
          subjectId ? String(subjectId) : null, scope.kind, scope.id ?? '', String(alias));
        return aliasRow(one('SELECT * FROM subject_aliases WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
          scope.kind, scope.id ?? '', String(alias)));
      });
    },

    subjectForAlias({ scope, alias }) {
      const row = one('SELECT person_key FROM subject_aliases WHERE scope_kind = ? AND scope_id = ? AND alias = ?',
        scope.kind, scope.id ?? '', String(alias));
      return row?.person_key ? api.getSubject(row.person_key) : null;
    },

    findSubjectByIdentity({ kind, externalId }) {
      const row = one('SELECT subject_id FROM subject_identities WHERE kind = ? AND external_id = ? ORDER BY created_at ASC LIMIT 1',
        String(kind ?? ''), String(externalId ?? ''));
      return row ? api.getSubject(row.subject_id) : null;
    },

    // ── N1：订阅 ↔ 主体关联 ────────────────────────────────────────────
    // 一条订阅可以有多个主体（D0=C）。v1 生产数据每条订阅一行，多主体语义在 N1 不启用；
    // 判定侧遇到多主体时只允许 Owner 做主体级动作（access.js 的 MULTI_SUBJECT_REQUIRES_OWNER）。
    listSubjectLinks(subscriptionId) {
      return all('SELECT * FROM subscription_subjects WHERE subscription_id = ? ORDER BY created_at ASC, id ASC',
        String(subscriptionId ?? '')).map(subjectLinkRow);
    },

    addSubjectLink({ subscriptionId, subjectId, relation = 'about', createdBy = 'owner' } = {}) {
      const sub = String(subscriptionId ?? '').trim();
      const subject = String(subjectId ?? '').trim();
      if (!sub || !subject) {
        throw Object.assign(new Error('subject link 缺少 subscriptionId/subjectId'), { code: 'SUBJECT_LINK_INVALID', status: 400 });
      }
      return tx(() => {
        const existing = one('SELECT * FROM subscription_subjects WHERE subscription_id = ? AND subject_id = ?', sub, subject);
        if (existing) return subjectLinkRow(existing);
        const id = `subl_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        run(`INSERT INTO subscription_subjects (id, subscription_id, subject_id, relation, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`, id, sub, subject, String(relation || 'about'), String(createdBy || 'owner'), iso());
        return subjectLinkRow(one('SELECT * FROM subscription_subjects WHERE id = ?', id));
      });
    },

    removeSubjectLink({ subscriptionId, subjectId } = {}) {
      return tx(() => {
        const pair = one('SELECT id FROM subscription_subjects WHERE subscription_id = ? AND subject_id = ?',
          String(subscriptionId ?? ''), String(subjectId ?? ''));
        if (!pair) return { removed: false };
        // 身份基础没了，挂在这一对上的授权不能留着（fail-closed）。
        run("DELETE FROM subscription_acl WHERE resource_kind = 'subject' AND resource_id = ?", pair.id);
        run('DELETE FROM subscription_subjects WHERE id = ?', pair.id);
        return { removed: true };
      });
    },

    // ── N1：管理授权（ACL）──────────────────────────────────────────────
    listAcl({ personId = null, subscriptionId = null, includeRevoked = false } = {}) {
      const where = [];
      const params = [];
      if (personId) { where.push('person_id = ?'); params.push(String(personId)); }
      if (!includeRevoked) where.push("state = 'active'");
      let rows = all(`SELECT * FROM subscription_acl ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY granted_at DESC, id DESC`, ...params);
      if (subscriptionId) {
        const pairIds = new Set(api.listSubjectLinks(subscriptionId).map(pair => pair.id));
        rows = rows.filter(row => row.resource_kind === 'subscription'
          ? String(row.resource_id) === String(subscriptionId)
          : pairIds.has(String(row.resource_id)));
      }
      return rows.map(aclRow);
    },

    getAcl(id) {
      return aclRow(one('SELECT * FROM subscription_acl WHERE id = ?', String(id ?? '')));
    },

    /**
     * 授权：同一 (person, 资源) 上已有 active 行时**合并动作**（幂等），否则新建。
     * 审计与写入同事务；account 是授权时的账号快照（platform + uid），只做漂移提示，不参与放行。
     */
    upsertAcl({ resourceKind, resourceId, personId, actions = [], actor = 'owner', account = null, subscriptionId = '' } = {}) {
      const kind = String(resourceKind ?? '');
      const resource = String(resourceId ?? '');
      const person = String(personId ?? '');
      if (!['subscription', 'subject'].includes(kind) || !resource || !person) {
        throw Object.assign(new Error('ACL 缺少 resourceKind/resourceId/personId'), { code: 'ACL_INVALID', status: 400 });
      }
      const wanted = [...new Set((Array.isArray(actions) ? actions : []).map(String).filter(Boolean))];
      if (!wanted.length) throw Object.assign(new Error('ACL 动作不能为空'), { code: 'ACL_INVALID', status: 400 });
      const targetSubscription = String(subscriptionId || (kind === 'subscription' ? resource : ''));
      const at = iso();
      return tx(() => {
        const existing = one(`SELECT * FROM subscription_acl
          WHERE resource_kind = ? AND resource_id = ? AND person_id = ? AND state = 'active'`, kind, resource, person);
        if (existing) {
          const before = aclRow(existing).actions;
          const merged = [...new Set([...before, ...wanted])];
          run('UPDATE subscription_acl SET actions_json = ? WHERE id = ?', JSON.stringify(merged), existing.id);
          writeLifecycle({
            action: 'grant', actor, subscriptionId: targetSubscription,
            detail: { aclId: existing.id, personId: person, actions: merged, mergedFrom: before, resourceKind: kind, resourceId: resource }
          });
          return aclRow(one('SELECT * FROM subscription_acl WHERE id = ?', existing.id));
        }
        const id = `acl_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        run(`INSERT INTO subscription_acl
          (id, resource_kind, resource_id, person_id, actions_json, state, granted_by, granted_at,
           account_platform, account_uid, account_snapshot_at)
          VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
        id, kind, resource, person, JSON.stringify(wanted), String(actor ?? 'owner'), at,
        account?.platform ?? null, account?.uid ?? null, account ? at : null);
        writeLifecycle({
          action: 'grant', actor, subscriptionId: targetSubscription,
          detail: { aclId: id, personId: person, actions: wanted, resourceKind: kind, resourceId: resource }
        });
        return aclRow(one('SELECT * FROM subscription_acl WHERE id = ?', id));
      });
    },

    revokeAcl({ id, actor = 'owner' } = {}) {
      const at = iso();
      return tx(() => {
        const existing = one('SELECT * FROM subscription_acl WHERE id = ?', String(id ?? ''));
        if (!existing) throw Object.assign(new Error(`授权不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        if (existing.state === 'revoked') return aclRow(existing);
        run("UPDATE subscription_acl SET state = 'revoked', revoked_at = ? WHERE id = ?", at, existing.id);
        const pair = existing.resource_kind === 'subject'
          ? one('SELECT subscription_id FROM subscription_subjects WHERE id = ?', existing.resource_id)
          : null;
        writeLifecycle({
          action: 'revoke', actor,
          subscriptionId: existing.resource_kind === 'subscription' ? existing.resource_id : (pair?.subscription_id ?? ''),
          detail: { aclId: existing.id, personId: existing.person_id, actions: aclRow(existing).actions,
            resourceKind: existing.resource_kind, resourceId: existing.resource_id }
        });
        return aclRow(one('SELECT * FROM subscription_acl WHERE id = ?', existing.id));
      });
    },

    // ── N5a：收件人同意 ────────────────────────────────────────────────
    listRecipients({ subscriptionId = null, personId = null, includeRevoked = false } = {}) {
      const where = [];
      const args = [];
      if (subscriptionId) { where.push('subscription_id = ?'); args.push(String(subscriptionId)); }
      if (personId) { where.push('person_id = ?'); args.push(String(personId)); }
      if (!includeRevoked) where.push("state = 'active'");
      const sql = `SELECT * FROM notify_recipients ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC, id DESC`;
      return all(sql, ...args).map(recipientRow);
    },

    /** 本人开启/Owner 邀请：同一 (订阅, person) 只保留一行；再次开启会清掉 revoked_at。 */
    upsertRecipient({ subscriptionId, personId, targetId, targetKind = 'personal', source = 'self', actor = 'self' } = {}) {
      const sub = String(subscriptionId ?? '');
      const person = String(personId ?? '');
      const target = String(targetId ?? '');
      if (!sub || !person || !target) {
        throw Object.assign(new Error('收件人缺少 subscriptionId/personId/targetId'), { code: 'RECIPIENT_INVALID', status: 400 });
      }
      const at = iso();
      return tx(() => {
        const existing = one('SELECT * FROM notify_recipients WHERE subscription_id = ? AND person_id = ?', sub, person);
        if (existing) {
          run(`UPDATE notify_recipients SET state = 'active', target_kind = ?, target_id = ?, source = ?,
            granted_by = ?, granted_at = ?, revoked_at = NULL, updated_at = ? WHERE id = ?`,
          String(targetKind), target, String(source), String(actor), at, at, existing.id);
          return recipientRow(one('SELECT * FROM notify_recipients WHERE id = ?', existing.id));
        }
        const id = `rcp_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        run(`INSERT INTO notify_recipients
          (id, subscription_id, person_id, target_kind, target_id, state, source, granted_by, granted_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
        id, sub, person, String(targetKind), target, String(source), String(actor), at, at, at);
        return recipientRow(one('SELECT * FROM notify_recipients WHERE id = ?', id));
      });
    },

    revokeRecipient({ subscriptionId = null, personId = null, id = null, actor = 'self' } = {}) {
      const at = iso();
      return tx(() => {
        const row = id
          ? one('SELECT * FROM notify_recipients WHERE id = ?', String(id))
          : one('SELECT * FROM notify_recipients WHERE subscription_id = ? AND person_id = ?',
            String(subscriptionId ?? ''), String(personId ?? ''));
        if (!row) return null;
        run("UPDATE notify_recipients SET state = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?", at, at, row.id);
        return recipientRow(one('SELECT * FROM notify_recipients WHERE id = ?', row.id));
      });
    },

    /** 创建。ID 已存在时抛 CONFLICT（调用方负责转成 409）。 */
    create({ definition, origin = {}, nextCheckAt, scope = null, actorId = 'owner', guard = null }) {
      const at = iso();
      return tx(() => {
        if (guard) guard();
        const exists = one('SELECT id FROM subscriptions WHERE id = ?', definition.id);
        if (exists) throw Object.assign(new Error(`订阅已存在：${definition.id}`), { code: 'CONFLICT', status: 409 });
        run(`INSERT INTO subscriptions
          (id, schema_version, revision, name, kind, enabled, config_json, next_check_at,
           last_check_at, last_success_at, last_error, consecutive_failures, origin_json,
           scope_kind, scope_id, actor_id, schedule_mode, created_at, updated_at)
          VALUES (?, ?, 1, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?)`,
        definition.id, definition.schemaVersion, definition.name, definition.kind, definition.enabled ? 1 : 0,
        JSON.stringify(definition), nextCheckAt, JSON.stringify(origin),
        scope?.kind ?? 'owner', scope?.id ?? '', String(actorId ?? 'owner'),
        definition.schedule?.mode === 'on-demand' ? 'on-demand' : 'scheduled', at, at);
        // P0：revision 1 的完整定义快照。历史 revision 不补造；这是新订阅的起点。
        writeRevision(definition.id, 1, JSON.stringify(definition), at);
        definition.sources.forEach((source, index) => {
          run(`INSERT INTO sources (id, subscription_id, source_index, adapter, url, fetch_key, not_modified_count, fetch_count)
            VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
          sourceId(definition.id, index), definition.id, index, source.adapter,
          source.url ?? source.repo ?? String(source.appId ?? source.roomId ?? ''), sourceKeyOf(source));
        });
        // 创建动作记进账本：即使之后删掉订阅，"今天建了几条"仍然算得出来。
        run('INSERT INTO scope_audit (scope_kind, scope_id, actor_id, action, at) VALUES (?, ?, ?, ?, ?)',
          scope?.kind ?? 'owner', scope?.id ?? '', String(actorId ?? 'owner'), 'create', at);
        // Phase 4：生命周期审计与创建同事务。
        writeLifecycle({ action: 'create', actor: actorId, subscriptionId: definition.id, scope, after: 1, detail: definitionSummary(definition) });
        return api.get(definition.id);
      });
    },

    /** 更新：必须带期望 revision（乐观锁）。返回更新后的行。 */
    update({ id, definition, expectedRevision, nextCheckAt, actor = 'owner', audit = true }) {
      const at = iso();
      return tx(() => {
        const current = one('SELECT revision, config_json, scope_kind, scope_id, enabled FROM subscriptions WHERE id = ?', id);
        if (!current) throw Object.assign(new Error(`订阅不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== current.revision) {
          throw Object.assign(new Error('revision 冲突'), { code: 'REVISION_CONFLICT', status: 409, currentRevision: current.revision });
        }
        const nextConfigJson = JSON.stringify(definition);
        run(`UPDATE subscriptions SET revision = revision + 1, name = ?, kind = ?, enabled = ?, config_json = ?,
          schedule_mode = ?, next_check_at = ?, updated_at = ? WHERE id = ?`,
        definition.name, definition.kind, definition.enabled ? 1 : 0, nextConfigJson,
        definition.schedule?.mode === 'on-demand' ? 'on-demand' : 'scheduled',
        nextCheckAt ?? api.get(id)?.nextCheckAt ?? at, at, id);
        // P0：只有定义实际变化才追加 revision 快照；仅启停/排程变化不重复写。
        if (String(current.config_json ?? '') !== nextConfigJson) {
          writeRevision(id, Number(current.revision) + 1, nextConfigJson, at);
        }
        syncSources(definition);
        if (!definition.enabled) cancelDelivery('SELECT ?', [id], 'CANCELLED_ON_POLICY');
        // Phase 4：暂停/恢复/普通更新都留审计（同事务）。
        const wasEnabled = Number(current.enabled) === 1;
        const nowEnabled = definition.enabled !== false;
        const action = wasEnabled !== nowEnabled ? (nowEnabled ? 'resume' : 'pause') : 'update';
        let beforeDefinition = null;
        try { beforeDefinition = JSON.parse(current.config_json ?? '{}'); } catch { beforeDefinition = null; }
        if (audit) {
          writeLifecycle({
            action, actor, subscriptionId: id,
            scope: { kind: current.scope_kind, id: current.scope_id },
            before: current.revision, after: current.revision + 1,
            detail: { before: definitionSummary(beforeDefinition), after: definitionSummary(definition) }
          });
        }
        return api.get(id);
      });
    },

    /**
     * N5：软删除。保留行、源、主体关联、ACL 与收件同意，停调度、取消未发投递；
     * 恢复后原配置与授权都回来（已 revoked 的授权不会复活）。
     */
    softDelete(id, { actor = 'owner' } = {}) {
      return tx(() => {
        const existing = one('SELECT id, revision, config_json, scope_kind, scope_id, enabled, deleted_at FROM subscriptions WHERE id = ?', String(id));
        if (!existing) throw Object.assign(new Error(`订阅不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        if (existing.deleted_at) return { deleted: false, alreadyDeleted: true, deletedAt: existing.deleted_at };
        const at = iso();
        cancelDelivery('SELECT ?', [String(id)], 'CANCELLED_ON_DELETE');
        let definition = null;
        try { definition = JSON.parse(existing.config_json ?? '{}'); } catch { definition = null; }
        run("UPDATE subscriptions SET deleted_at = ?, enabled = 0, next_check_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
          at, at, at, String(id));
        writeLifecycle({
          action: 'delete', actor, subscriptionId: String(id),
          scope: { kind: existing.scope_kind, id: existing.scope_id },
          before: existing.revision, after: existing.revision + 1,
          detail: { ...(definition ? definitionSummary(definition) : {}), softDelete: true, deletedAt: at }
        });
        return { deleted: true, deletedAt: at };
      });
    },

    /** N5：恢复软删除。只清 deleted_at 并重新启用；不补发历史事件。 */
    restore(id, { actor = 'owner', guard = null } = {}) {
      return tx(() => {
        const existing = one('SELECT id, revision, scope_kind, scope_id, actor_id, deleted_at FROM subscriptions WHERE id = ?', String(id));
        if (!existing) throw Object.assign(new Error(`订阅不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        if (!existing.deleted_at) return { restored: false, alreadyActive: true };
        if (guard) guard();
        const at = iso();
        run('UPDATE subscriptions SET deleted_at = NULL, enabled = 1, next_check_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
          at, at, String(id));
        writeLifecycle({
          action: 'resume', actor, subscriptionId: String(id),
          scope: { kind: existing.scope_kind, id: existing.scope_id },
          before: existing.revision, after: existing.revision + 1,
          detail: { restored: true, deletedAt: existing.deleted_at }
        });
        return { restored: true, subscription: api.get(id) };
      });
    },

    // ── N5：诊断漏斗（只读）────────────────────────────────────────────
    // 一条事件从"检测到"到"发出去"经过的每一道闸，分别有多少条、卡在哪。
    deliveryFunnel({ subscriptionId = null } = {}) {
      const where = subscriptionId ? 'WHERE subscription_id = ?' : '';
      const args = subscriptionId ? [String(subscriptionId)] : [];
      // P0：delivery 结论优先于 create 结论；历史行没有 delivery 列时回退到 create。
      const rows = all(`SELECT status, COALESCE(delivery_decision_code, decision_code) AS decision_code,
        eligible, COUNT(*) AS c FROM events ${where}
        GROUP BY status, COALESCE(delivery_decision_code, decision_code), eligible`, ...args);
      const byStatus = {};
      const byCode = {};
      let eligible = 0;
      for (const row of rows) {
        byStatus[row.status] = (byStatus[row.status] ?? 0) + Number(row.c);
        const code = row.decision_code ?? 'LEGACY_UNKNOWN';
        byCode[code] = (byCode[code] ?? 0) + Number(row.c);
        if (Number(row.eligible) === 1) eligible += Number(row.c);
      }
      const total = Object.values(byStatus).reduce((sum, n) => sum + n, 0);
      return { subscriptionId, total, eligible, byStatus, byCode };
    },

    /**
     * P3 四问之"最近发了多少"：只做计数，不读事件正文。
     * - current：当前各状态条数（与漏斗同口径）
     * - notifiedSince：窗口内**确认送达**的条数（按 notified_at，不用 detected_at，避免把旧事件折进日报后算漏）
     * - lastNotifiedAt：最近一次确认送达时刻
     */
    sentSummary({ subscriptionId, since }) {
      const id = String(subscriptionId);
      const statusRows = all('SELECT status, COUNT(*) AS c FROM events WHERE subscription_id = ? GROUP BY status', id);
      const current = {};
      for (const row of statusRows) current[row.status] = Number(row.c);
      const notified = one(`SELECT COUNT(*) AS c, MAX(notified_at) AS last FROM events
        WHERE subscription_id = ? AND notified_at IS NOT NULL AND notified_at >= ?`, id, String(since));
      return {
        current,
        notifiedSince: Number(notified?.c) || 0,
        lastNotifiedAt: notified?.last ?? null,
        lastKnownTotal: Object.values(current).reduce((sum, n) => sum + n, 0)
      };
    },

    /**
     * P3 补充：某天"谁收到了什么"（只读）。按事件回执里的目标聚合，不读事件正文。
     * 返回的 title/url 是元数据；payload/正文一律不出现。
     */
    receivedSince({ since, until, limit = 500 }) {
      const rows = all(`SELECT e.id, e.subscription_id, e.type, e.title, e.url, e.notified_at,
          e.delivery_receipt, s.name, s.scope_kind, s.scope_id
        FROM events e JOIN subscriptions s ON s.id = e.subscription_id
        WHERE e.notified_at IS NOT NULL AND e.notified_at >= ? AND e.notified_at < ?
        ORDER BY e.notified_at DESC LIMIT ?`, String(since), String(until), Math.max(1, Number(limit) || 500));
      return rows.map(row => {
        let receipt = null;
        try { receipt = JSON.parse(row.delivery_receipt ?? 'null'); } catch { receipt = null; }
        return {
          id: row.id,
          subscriptionId: row.subscription_id,
          name: row.name,
          scope: { kind: row.scope_kind ?? 'owner', id: row.scope_id ?? '' },
          type: row.type,
          title: row.title ?? '',
          url: row.url ?? '',
          deliveredAt: row.notified_at,
          receipt
        };
      });
    },

    remove(id, { actor = 'owner' } = {}) {
      return tx(() => {
        const existing = one('SELECT id, revision, config_json, scope_kind, scope_id FROM subscriptions WHERE id = ?', id);
        if (!existing) throw Object.assign(new Error(`订阅不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        // 先取消未开始的投递（同事务内），再写审计，最后删行：任何一步失败都整体回滚。
        cancelDelivery('SELECT ?', [id], 'CANCELLED_ON_DELETE');
        let definition = null;
        try { definition = JSON.parse(existing.config_json ?? '{}'); } catch { definition = null; }
        writeLifecycle({
          action: 'delete', actor, subscriptionId: id,
          scope: { kind: existing.scope_kind, id: existing.scope_id },
          before: existing.revision, after: null, detail: definitionSummary(definition)
        });
        run('DELETE FROM sources WHERE subscription_id = ?', id);
        // 本地资料是订阅的派生数据（非历史事件），硬删除时一并清理。
        run('DELETE FROM content_items WHERE subscription_id = ?', id);
        // 期限是订阅的作用域状态（不是历史），跟着订阅一起删；事件仍保留。
        run('DELETE FROM deadlines WHERE subscription_id = ?', id);
        // N1：主体关联与它上面的授权随订阅一起删（硬删除语义；软删除是 N5）。
        run(`DELETE FROM subscription_acl WHERE resource_kind = 'subject' AND resource_id IN
          (SELECT id FROM subscription_subjects WHERE subscription_id = ?)`, id);
        run("DELETE FROM subscription_acl WHERE resource_kind = 'subscription' AND resource_id = ?", id);
        run('DELETE FROM subscription_subjects WHERE subscription_id = ?', id);
        run('DELETE FROM subscriptions WHERE id = ?', id);
        // P0：硬删除时清掉 revision 快照，避免同一 id 重建后 revision 1 命中旧定义。
        // 软删除保留快照；历史事件读取不到定义时显式返回 null，不近似补造。
        run('DELETE FROM subscription_revisions WHERE subscription_id = ?', id);
        // 事件保留（按 id 仍可查 90 天），只把订阅侧指针清掉
        return true;
      });
    },

    /** 调度：取到期且启用的订阅。 */
    due(limit = 8, after = null) {
      const continuation = after ? 'AND (next_check_at, id) > (?, ?)' : '';
      const args = after ? [after.nextCheckAt, after.id, limit] : [limit];
      return all(`SELECT * FROM subscriptions WHERE enabled = 1 AND deleted_at IS NULL AND schedule_mode != 'on-demand' AND next_check_at <= ?
        ${continuation} ORDER BY next_check_at, id LIMIT ?`, iso(), ...args).map(rowToSubscription);
    },

    nextDueAt() {
      const row = one(`SELECT MIN(next_check_at) AS next FROM subscriptions
        WHERE enabled = 1 AND deleted_at IS NULL AND schedule_mode != 'on-demand'`);
      return row?.next ?? null;
    },

    /**
     * 抓取复用：找一条"同一个源、最近成功抓过"的 sources 行（排除自己）。
     * 返回 { sourceId, lastOkAt }，由 service 去读它的最新快照并跳过网络请求。
     * 只在同 adapter + 同目标 + 同出口（fetch_key）且 last_ok_at 足够新时命中。
     */
    findFreshFetchSource({ fetchKey, excludeSourceId = null, sinceIso }) {
      if (!fetchKey || !sinceIso) return null;
      const row = one(`SELECT id, last_ok_at FROM sources
        WHERE fetch_key = ? AND id <> ? AND last_ok_at IS NOT NULL AND last_ok_at >= ?
        ORDER BY last_ok_at DESC LIMIT 1`,
      String(fetchKey), String(excludeSourceId ?? ''), String(sinceIso));
      return row ? { sourceId: row.id, lastOkAt: row.last_ok_at } : null;
    },

    /**
     * 只改下一次检查时间：不动 revision、不动 updated_at。
     * 排程时刻由 service 写回，调度器仅在检查未推进时兜底。
     */
    setNextCheckAt({ id, nextCheckAt, nextNormalCheckAt }) {
      if (nextNormalCheckAt === undefined) {
        run('UPDATE subscriptions SET next_check_at = ? WHERE id = ?', nextCheckAt, id);
        return;
      }
      run('UPDATE subscriptions SET next_check_at = ?, next_normal_check_at = ? WHERE id = ?',
        nextCheckAt, nextNormalCheckAt ?? null, id);
    },

    /**
     * 一次检查结束后的订阅级状态。
     *
     * ok=true：成功 —— 刷新 last_success_at、清零连续失败、清掉 last_error。
     * anomaly=true 且没有 error：响应可疑但没有抓取失败（S2-S1 · D2）——
     *   **只**推进 last_check_at / next_check_at；不刷新 last_success_at、
     *   不清零 consecutive_failures、不覆盖 last_error。
     *   这样 health 不会把"站点改版/风控"读成"刚刚抓取成功"，
     *   同时保留既有失败计数，让下一次调度仍按真实失败次数退避。
     * 其余（有 error）：失败 —— 递增失败计数并记录 last_error。
     *
     * nextCheckAt 只作为兼容入参保留：正常检查由 service 用 schedule-policy 统一写回
     * （`setNextCheckAt`），这里不再默认覆写排程，避免出现第二个写点。
     */
    markChecked({ id, at = iso(), nextCheckAt = null, ok, error = null, anomaly = false }) {
      const setNext = nextCheckAt ? ', next_check_at = ?' : '';
      const nextArgs = nextCheckAt ? [nextCheckAt] : [];
      if (ok) {
        run(`UPDATE subscriptions SET last_check_at = ?, last_success_at = ?, last_error = NULL,
          consecutive_failures = 0${setNext} WHERE id = ?`, at, at, ...nextArgs, id);
      } else if (anomaly && !error) {
        run(`UPDATE subscriptions SET last_check_at = ?${setNext} WHERE id = ?`, at, ...nextArgs, id);
      } else {
        run(`UPDATE subscriptions SET last_check_at = ?, last_error = ?, consecutive_failures = consecutive_failures + 1${setNext} WHERE id = ?`,
          at, String(error ?? '检查失败'), ...nextArgs, id);
      }
    },

    setEnabled(id, enabled, { actor = 'owner' } = {}) {
      const at = iso();
      return tx(() => {
        const current = one('SELECT revision, scope_kind, scope_id FROM subscriptions WHERE id = ?', id);
        if (!current) throw Object.assign(new Error(`订阅不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        // 人工恢复时清掉自动退役原因：否则诊断页会一直显示"自动暂停"，而它已经重新在跑。
        run(`UPDATE subscriptions SET enabled = ?, revision = revision + 1, updated_at = ?,
          auto_paused_reason = CASE WHEN ? = 1 THEN NULL ELSE auto_paused_reason END,
          auto_paused_at = CASE WHEN ? = 1 THEN NULL ELSE auto_paused_at END
          WHERE id = ?`, enabled ? 1 : 0, at, enabled ? 1 : 0, enabled ? 1 : 0, id);
        if (!enabled) cancelDelivery('SELECT ?', [id], 'CANCELLED_ON_POLICY');
        // 用户显式恢复：清掉 Source 隔离，允许下一轮立即重试；用户暂停不清。
        if (enabled) {
          run(`UPDATE sources SET health_state = NULL, quarantine_reason = NULL, quarantine_at = NULL,
            next_probe_at = NULL, probe_attempts = 0, anomaly_alerted_at = NULL
            WHERE subscription_id = ? AND health_state IN ('quarantined', 'dead')`, id);
        }
        // Phase 4：暂停/恢复同样留审计（同事务）。
        writeLifecycle({
          action: enabled ? 'resume' : 'pause', actor, subscriptionId: id,
          scope: { kind: current.scope_kind, id: current.scope_id },
          before: current.revision, after: current.revision + 1, detail: { enabled: Boolean(enabled) }
        });
        return api.get(id);
      });
    },

    /**
     * P2 余项：发起人退群后把群订阅归属转给 Owner。
     * 只改 actor_id（归属），不动 ACL、不删订阅、不改配置；留 lifecycle 审计。
     */
    transferOwnership({ id, toActorId = 'owner', actor = 'system', basis = 'creator-left-group' }) {
      const at = iso();
      return tx(() => {
        const current = one('SELECT revision, actor_id, scope_kind, scope_id FROM subscriptions WHERE id = ?', id);
        if (!current) throw Object.assign(new Error(`订阅不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        if (String(current.actor_id) === String(toActorId)) return api.get(id);
        run('UPDATE subscriptions SET actor_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
          String(toActorId), at, id);
        writeLifecycle({
          action: 'owner_takeover', actor, subscriptionId: id,
          scope: { kind: current.scope_kind, id: current.scope_id },
          before: current.revision, after: current.revision + 1,
          detail: { from: current.actor_id, to: String(toActorId), basis }
        });
        return api.get(id);
      });
    },

    // ── 源状态 ────────────────────────────────────────────────────────────
    getSource(id) {
      const row = one('SELECT * FROM sources WHERE id = ?', id);
      return row ? rowToSource(row) : null;
    },

    listSources(subscriptionId) {
      return all('SELECT * FROM sources WHERE subscription_id = ? ORDER BY source_index ASC', subscriptionId)
        .map(row => api.getSource(row.id));
    },

    markRebasePending({ sourceId }) {
      run('UPDATE sources SET rebase_pending = 1 WHERE id = ?', sourceId);
    },

    clearRebasePending({ sourceId }) {
      run('UPDATE sources SET rebase_pending = 0 WHERE id = ?', sourceId);
    },

    /** 维护口：清掉条件请求头，让下一次检查强制拿 200（用于一次性回填本地资料）。 */
    clearConditions({ sourceId: sid }) {
      run('UPDATE sources SET etag = NULL, last_modified = NULL WHERE id = ?', sid);
    },

    recordFetch({ sourceId, notModified = false, etag = null, lastModified = null, anomaly = null, reused = false, snapshotId = null }) {
      const at = iso();
      // 语义三态严格分开：
      //   anomaly  = 响应可疑：不覆盖快照、不计无变化，不清零失败，不改变 DEAD/隔离来源状态；
      //   reused   = 复用别人已抓到的快照：不是本来源真实成功，不能清异常/隔离/失败/成功快照时间；
      //   fresh    = 真实成功响应（含 304）：刷新 last_ok_at、清除失败与异常/隔离，推进成功快照时间；
      //             304 没有新快照（snapshotId=null），不得把 last_success_snapshot_at 清空。
      return tx(() => {
        if (anomaly) {
          run(`UPDATE sources SET fetch_count = fetch_count + 1,
            etag = COALESCE(?, etag), last_modified = COALESCE(?, last_modified),
            anomaly_state = ?,
            anomaly_streak = anomaly_streak + 1,
            anomaly_since = COALESCE(anomaly_since, ?),
            health_state = CASE WHEN health_state IN ('quarantined', 'dead') THEN health_state ELSE 'degraded' END,
            last_attempt_at = ?, last_attempt_result = 'anomaly', last_attempt_code = ?
            WHERE id = ?`,
          etag, lastModified, String(anomaly), at, at, String(anomaly), sourceId);
          return;
        }
        if (reused) {
          // 复用只记录"尝试过复用"，不把别的源的结果伪装成自己的真实成功。
          run(`UPDATE sources SET fetch_count = fetch_count + 1,
            etag = COALESCE(?, etag), last_modified = COALESCE(?, last_modified),
            last_attempt_at = ?, last_attempt_result = 'reused', last_attempt_code = NULL
            WHERE id = ?`,
          etag, lastModified, at, sourceId);
          return;
        }
        run(`UPDATE sources SET fetch_count = fetch_count + 1,
          not_modified_count = not_modified_count + ?,
          etag = COALESCE(?, etag), last_modified = COALESCE(?, last_modified),
          last_ok_at = ?,
          anomaly_state = NULL,
          consecutive_failures = 0, failing_since = NULL,
          anomaly_streak = 0, anomaly_since = NULL,
          health_state = 'active',
          quarantine_reason = NULL, quarantine_at = NULL,
          next_probe_at = NULL, probe_attempts = 0,
          last_attempt_at = ?, last_attempt_result = 'ok', last_attempt_code = NULL,
          last_success_snapshot_at = COALESCE(?, last_success_snapshot_at),
          anomaly_alerted_at = NULL
          WHERE id = ?`,
        notModified ? 1 : 0, etag, lastModified, at, at, snapshotId, sourceId);
      });
    },

    /** 一次失败：计数 +1，并在**首次**失败时记下连续失败的起点（P2 自动退役按天判定用）。 */
    recordFailure({ sourceId, at = null, code = null, etag = null }) {
      const stamp = at ?? iso();
      run(`UPDATE sources SET fetch_count = fetch_count + 1,
        consecutive_failures = consecutive_failures + 1,
        failing_since = COALESCE(failing_since, ?),
        etag = COALESCE(?, etag),
        health_state = CASE WHEN health_state IN ('quarantined', 'dead') THEN health_state ELSE 'degraded' END,
        last_attempt_at = ?, last_attempt_result = 'error', last_attempt_code = ?
        WHERE id = ?`, stamp, etag, stamp, code, sourceId);
    },

    /** WP2b：anomaly 告警去重标记。同一段异常只提醒一次；真实成功由 recordFetch 清零。 */
    markAnomalyAlerted({ sourceId, at = null }) {
      run('UPDATE sources SET anomaly_alerted_at = ? WHERE id = ?', at ?? iso(), sourceId);
    },

    /** WP2b：隔离超期转 DEAD —— 不再自动探测，等 Owner 处理（手动检查仍可试）。 */
    markSourceDead({ sourceId, reason = 'AUTO_PAUSED_SOURCE_DEAD', at = null }) {
      const stamp = at ?? iso();
      return tx(() => {
        run(`UPDATE sources SET health_state = 'dead', next_probe_at = NULL,
          quarantine_reason = ?, last_attempt_at = ?, last_attempt_result = 'error', last_attempt_code = ?
          WHERE id = ?`, String(reason), stamp, String(reason), sourceId);
        const row = one(`SELECT s.subscription_id, sub.scope_kind, sub.scope_id, sub.revision
          FROM sources s JOIN subscriptions sub ON sub.id = s.subscription_id
          WHERE s.id = ?`, sourceId);
        if (row) {
          writeLifecycle({
            action: 'source_dead', actor: 'system', subscriptionId: row.subscription_id,
            scope: { kind: row.scope_kind, id: row.scope_id },
            before: row.revision, after: row.revision,
            detail: { code: String(reason), sourceId }
          });
        }
      });
    },

    /** Source 级隔离：不碰订阅 enabled；到 next_probe_at 才允许再次探测。 */
    quarantineSource({ sourceId, reason, at = null, nextProbeAt = null, code = null }) {
      const stamp = at ?? iso();
      return tx(() => {
        run(`UPDATE sources SET health_state = 'quarantined',
          quarantine_reason = ?,
          quarantine_at = CASE WHEN health_state = 'quarantined' AND quarantine_at IS NOT NULL THEN quarantine_at ELSE ? END,
          next_probe_at = ?,
          probe_attempts = CASE WHEN health_state = 'quarantined' THEN probe_attempts + 1 ELSE 0 END,
          last_attempt_at = ?, last_attempt_result = 'error', last_attempt_code = ?
          WHERE id = ?`, String(reason), stamp, nextProbeAt, stamp, code ?? String(reason), sourceId);
        const row = one(`SELECT s.subscription_id, sub.scope_kind, sub.scope_id, sub.revision
          FROM sources s JOIN subscriptions sub ON sub.id = s.subscription_id
          WHERE s.id = ?`, sourceId);
        if (row) {
          writeLifecycle({
            action: 'source_quarantine', actor: 'system', subscriptionId: row.subscription_id,
            scope: { kind: row.scope_kind, id: row.scope_id },
            before: row.revision, after: row.revision,
            detail: { code: String(reason), reason: String(reason), errorCode: code ?? null, sourceId }
          });
        }
      });
    },

    /** 下一次需要探测的 Source 时刻（没有隔离源时返回 null）。 */
    nextSourceProbeAt(subscriptionId) {
      const row = one(`SELECT MIN(next_probe_at) AS next FROM sources
        WHERE subscription_id = ? AND health_state = 'quarantined' AND next_probe_at IS NOT NULL`,
      subscriptionId);
      return row?.next ?? null;
    },

    clearSourceQuarantine(subscriptionId) {
      run(`UPDATE sources SET health_state = NULL, quarantine_reason = NULL, quarantine_at = NULL,
        next_probe_at = NULL, probe_attempts = 0, anomaly_alerted_at = NULL
        WHERE subscription_id = ? AND health_state IN ('quarantined', 'dead')`, subscriptionId);
    },

    /**
     * P2 最小版：自动退役 = 只暂停。原因码写进订阅行（诊断可直接读），
     * 同时留一条 lifecycle（action='auto_pause'），并把在途投递按"策略变化"取消。
     * 已经停用的订阅不重复写；恢复只能人工 resume。
     */
    autoPause({ id, code, sourceId = null, actor = 'system', at = null }) {
      const stamp = at ?? iso();
      return tx(() => {
        const current = one('SELECT revision, scope_kind, scope_id, enabled FROM subscriptions WHERE id = ?', id);
        if (!current) throw Object.assign(new Error(`订阅不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        if (!Number(current.enabled)) return api.get(id);
        run(`UPDATE subscriptions SET enabled = 0, revision = revision + 1, updated_at = ?,
          auto_paused_reason = ?, auto_paused_at = ? WHERE id = ?`,
        stamp, String(code), stamp, id);
        cancelDelivery('SELECT ?', [id], 'CANCELLED_ON_POLICY');
        writeLifecycle({
          action: 'auto_pause', actor, subscriptionId: id,
          scope: { kind: current.scope_kind, id: current.scope_id },
          before: current.revision, after: current.revision + 1,
          detail: { code: String(code), sourceId }
        });
        return api.get(id);
      });
    },

    // ── 快照 ──────────────────────────────────────────────────────────────
    /** 按 id 取快照元数据（P2 Trace 用；不返回 body/blocks 正文）。 */
    getSnapshot(id) {
      const row = one('SELECT id, source_id, taken_at, normalize_version, content_hash, blocks_json FROM snapshots WHERE id = ?', String(id));
      if (!row) return null;
      let blocks = [];
      try { blocks = JSON.parse(row.blocks_json ?? '[]'); } catch { blocks = []; }
      return {
        id: row.id,
        sourceId: row.source_id,
        takenAt: row.taken_at,
        normalizeVersion: row.normalize_version,
        contentHash: row.content_hash,
        blockCount: Array.isArray(blocks) ? blocks.length : 0
      };
    },

    latestSnapshot(sourceId) {
      const row = one('SELECT * FROM snapshots WHERE source_id = ? ORDER BY taken_at DESC LIMIT 1', sourceId);
      if (!row) return null;
      return {
        id: row.id, sourceId: row.source_id, takenAt: row.taken_at,
        normalizeVersion: row.normalize_version, body: row.body,
        blocks: JSON.parse(row.blocks_json), contentHash: row.content_hash
      };
    },

    saveSnapshot({ sourceId, body, blocks, normalizeVersion = 1 }) {
      const id = `snap_${randomUUID()}`;
      const hash = createHash('sha1').update(blocks.map(b => b.hash).join('|')).digest('hex');
      // 同一来源同一毫秒内完成两次检查（脚本/测试/极快手动重查）不能让 UNIQUE(source_id, taken_at)
      // 把已抓到的结果丢掉：时间戳仍单调递增 1ms，保持快照历史顺序。
      let takenAt = iso();
      const latest = one('SELECT taken_at FROM snapshots WHERE source_id = ? ORDER BY taken_at DESC LIMIT 1', sourceId);
      if (latest?.taken_at && String(takenAt) <= String(latest.taken_at)) {
        const nextMs = Date.parse(latest.taken_at) + 1;
        if (Number.isFinite(nextMs)) takenAt = new Date(nextMs).toISOString();
      }
      run(`INSERT INTO snapshots (id, source_id, taken_at, normalize_version, body, blocks_json, content_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, sourceId, takenAt, normalizeVersion, body, JSON.stringify(blocks), hash);
      pruneSnapshots(sourceId);
      return { id, contentHash: hash };
    },

    // ── 本地资料（content_items）────────────────────────────────────────
    /**
     * 把一次抓取到的条目写入本地资料表，供跨刷新查询与增量统计。
     *
     * 语义：
     *  - 新 key：插入，revision=1；
     *  - 同 content_hash：只推进 last_seen_at（不新增行、不改 revision）；
     *  - hash 变化：原位更新并 revision+1（first_seen_at 不动）；
     *  - 本次窗口没出现的旧条目**不动**：BF6/RSS/新闻都只取最近 N 条，
     *    缺失不等于删除，删除要由来源明确给出（目前没有来源这样做）。
     */
    upsertItems({ subscriptionId, sourceId: sid, adapter = '', items = [], seenAt = null } = {}) {
      const at = seenAt ?? iso();
      const list = (Array.isArray(items) ? items : [])
        .map(normalizeContentItem)
        .filter(Boolean);
      if (!list.length) return { inserted: 0, updated: 0, unchanged: 0, total: 0 };
      return tx(() => {
        let inserted = 0;
        let updated = 0;
        let unchanged = 0;
        for (const item of list) {
          const hash = contentItemHash(item);
          const existing = one('SELECT content_hash FROM content_items WHERE source_id = ? AND item_key = ?', sid, item.key);
          if (!existing) {
            run(`INSERT INTO content_items (source_id, item_key, subscription_id, adapter, kind, title, url,
              published_at, text, data_json, content_hash, revision, first_seen_at, last_seen_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
            sid, item.key, subscriptionId, adapter, item.kind, item.title, item.url,
            item.publishedAt, item.text, item.dataJson, hash, at, at, at);
            inserted += 1;
          } else if (existing.content_hash === hash) {
            run('UPDATE content_items SET last_seen_at = ? WHERE source_id = ? AND item_key = ?', at, sid, item.key);
            unchanged += 1;
          } else {
            run(`UPDATE content_items SET adapter = ?, kind = ?, title = ?, url = ?, published_at = ?, text = ?,
              data_json = ?, content_hash = ?, revision = revision + 1, last_seen_at = ?, updated_at = ?
              WHERE source_id = ? AND item_key = ?`,
            adapter, item.kind, item.title, item.url, item.publishedAt, item.text,
            item.dataJson, hash, at, at, sid, item.key);
            updated += 1;
          }
        }
        pruneContentItems(sid);
        return { inserted, updated, unchanged, total: list.length };
      });
    },

    listItems({ subscriptionId = '', sourceId: sid = '', kind = '', since = null, limit = 20, offset = 0, withData = false } = {}) {
      const where = [];
      const args = [];
      if (subscriptionId) { where.push('subscription_id = ?'); args.push(String(subscriptionId)); }
      if (sid) { where.push('source_id = ?'); args.push(String(sid)); }
      if (kind) { where.push('kind = ?'); args.push(String(kind)); }
      if (since) { where.push('COALESCE(published_at, updated_at) >= ?'); args.push(String(since)); }
      const max = Math.min(5000, Math.max(1, Number(limit) || 20));
      const skip = Math.min(5000, Math.max(0, Number(offset) || 0));
      const rows = all(`SELECT * FROM content_items
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY COALESCE(published_at, updated_at) DESC LIMIT ? OFFSET ?`, ...args, max, skip);
      return rows.map(row => rowToContentItem(row, { withData }));
    },

    getItem({ sourceId: sid, itemKey }) {
      const row = one('SELECT * FROM content_items WHERE source_id = ? AND item_key = ?', String(sid), String(itemKey));
      return row ? rowToContentItem(row, { withData: true }) : null;
    },

    countItems({ subscriptionId = '', sourceId: sid = '' } = {}) {
      const where = [];
      const args = [];
      if (subscriptionId) { where.push('subscription_id = ?'); args.push(String(subscriptionId)); }
      if (sid) { where.push('source_id = ?'); args.push(String(sid)); }
      const row = one(`SELECT COUNT(*) AS n FROM content_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`, ...args);
      return Number(row?.n ?? 0);
    },

    // ── 期限（deadline）─────────────────────────────────────────────────
    /** 某条订阅当前生效的期限；removed 的默认不返回（由调用方显式要）。 */
    listDeadlines({ subscriptionId, sourceId = null, status = 'active' } = {}) {
      const rows = status
        ? all('SELECT * FROM deadlines WHERE subscription_id = ? AND status = ? ORDER BY start_at ASC', subscriptionId, status)
        : all('SELECT * FROM deadlines WHERE subscription_id = ? ORDER BY start_at ASC', subscriptionId);
      return rows
        .filter(row => !sourceId || row.source_id === sourceId)
        .map(rowToDeadline);
    },

    getDeadline({ subscriptionId, deadlineId }) {
      const row = one('SELECT * FROM deadlines WHERE subscription_id = ? AND deadline_id = ?', subscriptionId, deadlineId);
      return row ? rowToDeadline(row) : null;
    },

    /** 写入/更新一条期限；first_seen_at 只在首次出现时落值（提前量用它判断"建订阅前就过了的档位"）。 */
    upsertDeadline({ subscriptionId, sourceId, deadlineId, title = '', startAt, startLocal = '', timezone = '', status = 'active', firstSeenAt = null }) {
      return tx(() => {
        const existing = one('SELECT * FROM deadlines WHERE subscription_id = ? AND deadline_id = ?', subscriptionId, deadlineId);
        if (!existing) {
          run(`INSERT INTO deadlines (subscription_id, source_id, deadline_id, title, start_at, start_local, timezone, status, first_seen_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          subscriptionId, sourceId, deadlineId, title, startAt, startLocal, timezone, status, firstSeenAt ?? iso(), iso());
          return { created: true, previous: null, row: api.getDeadline({ subscriptionId, deadlineId }) };
        }
        run(`UPDATE deadlines SET source_id = ?, title = ?, start_at = ?, start_local = ?, timezone = ?, status = ?, updated_at = ?
          WHERE subscription_id = ? AND deadline_id = ?`,
        sourceId, title, startAt, startLocal, timezone, status, iso(), subscriptionId, deadlineId);
        return { created: false, previous: rowToDeadline(existing), row: api.getDeadline({ subscriptionId, deadlineId }) };
      });
    },

    markDeadlineRemoved({ subscriptionId, deadlineId }) {
      run("UPDATE deadlines SET status = 'removed', updated_at = ? WHERE subscription_id = ? AND deadline_id = ?", iso(), subscriptionId, deadlineId);
    },

    /** 源被换掉/删掉时清掉它的期限，避免旧锚点以"消失"的形式刷一批 DEADLINE_REMOVED。 */
    deleteDeadlinesForSource(sourceId) {
      run('DELETE FROM deadlines WHERE source_id = ?', sourceId);
    },

    /** 抽取规则本身变了：所有期限身份都不可比，整条订阅的期限一起重来。 */
    deleteDeadlines(subscriptionId) {
      run('DELETE FROM deadlines WHERE subscription_id = ?', subscriptionId);
    },

    countDeadlines(subscriptionId) {
      return Number(one('SELECT COUNT(*) AS n FROM deadlines WHERE subscription_id = ?', subscriptionId).n);
    },

    // ── 事件 ──────────────────────────────────────────────────────────────
    /** 写入事件；dedupe_key 命中已有记录时不写，返回 { created:false, event }。 */
    insertEvent({ subscriptionId, sourceId = null, type, title = '', url = '', payload = {}, priority = 50,
      status = 'pending', analysis = null, traceId = null, dedupeKey, deliveryTypes = null, producer = null,
      decision = null, modelMode = null, analysisDeadline = null, legacy = false, eligible = null,
      snapshotId = null, runId = null, subscriptionRevision = null, fetchId = null,
      schemaVersion = null, eventKinds = null }) {
      return tx(() => {
        // S1 Phase 6 · D1：订阅存在性与事件写入在**同一个 BEGIN IMMEDIATE 事务**里校验。
        // remove() 也走 tx()，同一连接/同一写锁下二者串行：
        //   - 插入先提交 → remove 的 cancelDelivery 能看到 pending/sending 并取消；
        //   - 删除先提交 → 这里的 api.get 读不到行，迟到插入直接失败（不再产生孤儿事件）。
        // 覆盖内容事件、状态事件、期限事件：三者都只经由本函数落库。
        const subscription = api.get(subscriptionId);
        if (!subscription) return { created: false, reason: 'subscription-deleted', event: null };
        // 旧行兼容（producer=NULL → 按类型兜底为结构性）只允许显式回放/迁移路径使用，
        // 否则直接写一条 STATE_FLIPPED 就能拿到"模型不可否决"的豁免。
        if (!producer && !legacy && STRUCTURAL_TYPES.includes(String(type))) {
          return { created: false, reason: 'producer-required', event: null };
        }
        const existing = one('SELECT * FROM events WHERE dedupe_key = ?', dedupeKey);
        if (existing) return { created: false, event: rowToEvent(existing) };
        const id = `evt_${randomUUID()}`;
        const sub = subscription;
        const policy = sub && api.getScopePolicy(sub.scope);
        // 通知形态以资格判定的结论为准（订阅级 notify.mode 已在 eligibility 解析）；
        // 没有 decision 的旧调用方（离线脚本/历史测试）才按作用域推导。
        const notify = decision?.notify
          ?? (sub?.scope.kind === 'owner' ? 'immediate' : (policy?.notify ?? 'none'));
        const immediate = notify === 'immediate' || notify === 'qq-immediate';
        // Phase 3 起，生产入口会传 decision（资格判定结果），status 由它决定；
        // 只有没传 decision 的旧调用方（离线脚本/历史测试）才沿用类型白名单改写。
        if (!decision && status === 'pending' && (sub?.enabled === false || (deliveryTypes
          && (notify === 'none' || (immediate && deliveryTypes.length && !deliveryTypes.includes(type)))))) status = 'stored';
        const decisionJson = decision ? JSON.stringify(decision) : null;
        // P0：事件产生时的订阅 revision。调用方通常显式传，缺省时取当前行（同一事务内读取）。
        const revision = subscriptionRevision === null || subscriptionRevision === undefined
          ? (sub?.revision ?? null) : Number(subscriptionRevision);
        run(`INSERT INTO events (id, subscription_id, source_id, type, detected_at, title, url,
          payload_json, analysis, priority, status, trace_id, dedupe_key, notify, notify_version, event_scope_kind, producer,
          decision_json, decision_code, model_mode, analysis_deadline, capability_version, eligible,
          snapshot_id, run_id, subscription_revision, fetch_id, schema_version, event_kinds)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, subscriptionId, sourceId, type, iso(), title, url, JSON.stringify(payload), analysis,
        priority, status, traceId, dedupeKey, notify, policy?.version ?? 0, sub?.scope.kind ?? null, producer,
        decisionJson, decision?.code ?? null, modelMode, analysisDeadline, decision?.capabilityVersion ?? null,
        eligible === null ? null : (eligible ? 1 : 0),
        snapshotId ?? null, runId ?? null, revision, fetchId ?? null,
        schemaVersion === null ? null : Number(schemaVersion),
        Array.isArray(eventKinds) && eventKinds.length ? JSON.stringify(eventKinds.map(String)) : null);
        return { created: true, event: rowToEvent(one('SELECT * FROM events WHERE id = ?', id)) };
      });
    },

    /**
     * 返回 { items, total }：items 供接口消费，total 供调用方判断是否还有更多。
     * 传 scope 时过滤下推到 SQL（JOIN subscriptions）：不能"取最近 N 条再按前缀过滤"，
     * 否则本群事件排不进全局前 N 时会静默漏掉。
     * 注意：事件在订阅删除后仍保留 90 天，JOIN 后这些事件对 scope 查询不可见（有意的）。
     */
    listEvents({ subscriptionId = null, status = '', sinceIso = null, limit = 50, offset = 0, scope = null, excludePersonal = false } = {}) {
      const scoped = Boolean(scope && scope.kind);
      const where = [];
      const args = [];
      const column = name => (scoped ? `e.${name}` : name);
      if (scoped) { where.push('s.scope_kind = ?', 's.scope_id = ?'); args.push(scope.kind, scope.id ?? ''); }
      if (excludePersonal) where.push(`COALESCE(${column('event_scope_kind')}, '') <> 'personal'`);
      if (subscriptionId) { where.push(`${column('subscription_id')} = ?`); args.push(subscriptionId); }
      if (status) { where.push(`${column('status')} = ?`); args.push(status); }
      if (sinceIso) { where.push(`${column('detected_at')} >= ?`); args.push(String(sinceIso)); }
      const from = scoped ? 'events e JOIN subscriptions s ON s.id = e.subscription_id AND s.deleted_at IS NULL' : 'events';
      const select = scoped ? 'e.*' : '*';
      const order = scoped ? 'e.detected_at DESC' : 'detected_at DESC';
      const filter = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      const skip = Math.min(5000, Math.max(0, Number(offset) || 0));
      const items = all(`SELECT ${select} FROM ${from}${filter} ORDER BY ${order} LIMIT ? OFFSET ?`,
        ...args, Math.min(Math.max(Number(limit) || 50, 1), 500), skip).map(rowToEvent);
      const total = Number(one(`SELECT COUNT(*) AS n FROM ${from}${filter}`, ...args)?.n ?? 0);
      return { items, total };
    },

    countEventsSince({ subscriptionId, sinceIso }) {
      const row = one('SELECT COUNT(*) AS n FROM events WHERE subscription_id = ? AND detected_at >= ?', subscriptionId, sinceIso);
      return Number(row?.n ?? 0);
    },

    /** N2：配额只数"本来会通知"的事件（eligible=1）；历史行 eligible 为 NULL，不计入。 */
    countNotifiableSince({ subscriptionId, sinceIso }) {
      const row = one('SELECT COUNT(*) AS n FROM events WHERE subscription_id = ? AND eligible = 1 AND detected_at >= ?',
        subscriptionId, sinceIso);
      return Number(row?.n ?? 0);
    },

    // ── 分析层（P4）：待分析的事件、写回分析结果 ────────────────────────
    /**
     * 取还没分析过的 pending 事件（分析层消费者用）。
     * excludeTypes：结构性事件（期限到点/改期）不该让模型打分——既费钱，
     * 又可能因为"不感兴趣"把一条该发的提醒压成 suppressed。
     */
    listUnanalyzed({ limit = 5, excludeTypes = [] } = {}) {
      const excluded = Array.isArray(excludeTypes) ? excludeTypes.filter(Boolean).map(String) : [];
      const filter = excluded.length
        ? ` AND type NOT IN (${excluded.map(() => '?').join(', ')})`
        : '';
      return all(`SELECT * FROM events WHERE status = 'pending' AND analysis IS NULL${filter}
        ORDER BY priority DESC, detected_at ASC LIMIT ?`,
      ...excluded, Math.min(Math.max(Number(limit) || 5, 1), 50)).map(rowToEvent);
    },

    listExpiredAnalysis({ nowIso, fallbackBefore }) {
      return all(`SELECT * FROM events WHERE status = 'pending' AND analysis IS NULL
        AND (analysis_deadline <= ? OR (analysis_deadline IS NULL AND detected_at <= ?))
        ORDER BY COALESCE(analysis_deadline, detected_at), id LIMIT 50`, nowIso, fallbackBefore).map(rowToEvent);
    },

    setAnalysis({ id, analysis }) {
      run('UPDATE events SET analysis = ? WHERE id = ?', analysis === null ? null : JSON.stringify(analysis), id);
    },

    /**
     * 分析结果 + 状态判定：同事务提交（S1 Phase 1 · R7）。
     *
     * 旧实现是两条独立 UPDATE（先 setAnalysis 再无条件 setStatus）。分析消费者在 await
     * 模型期间，事件可能已被认领（sending）、已发送（notified）或结果不明（unknown）；
     * 晚到的判定会把状态直接改成 suppressed，覆盖真实投递事实——这是可复现的缺陷，
     * 不是理论风险（`test/subscriptions-r7.mjs` 的 12 条用例在旧实现上 10 条红）。
     *
     * 规则：
     *   - 分析结果总是落库：它是对"那一刻内容"的判断，丢掉比留下更糟；
     *   - 状态只允许 `expectStatus → suppressed`，且 attempts 必须与读到时一致（CAS token）；
     *   - 结构性事件永不被压制（模型只能增强摘要）；
     *   - 条件不满足时不抛错、不覆盖，只写 `analysis._deferred` 证据。
     *
     * 为什么用 attempts 而不是 notify_version：后者是**作用域策略版本**，与事件修订无关
     * （见 doc/重构/subscription-s1/S1-RACE-REVIEW.md §0.2），不能借用。
     */
    applyAnalysis({ id, analysis = null, verdict = null, expectStatus = 'pending', expectedAttempts = null, structural = false, at = null } = {}) {
      const stamp = at ?? iso();
      return tx(() => {
        const current = one('SELECT * FROM events WHERE id = ?', id);
        if (!current) return { updated: false, reason: 'not-found' };
        const action = verdict?.action === 'suppress' ? 'suppress' : 'keep';
        const reason = verdict?.reason ?? null;
        const writable = action === 'suppress' && !structural;
        const sameStatus = current.status === expectStatus;
        const hasExpected = expectedAttempts !== null && expectedAttempts !== undefined;
        const sameAttempts = !hasExpected || Number(current.attempts ?? 0) === Number(expectedAttempts);
        const deferred = writable && !(sameStatus && sameAttempts)
          ? {
            code: 'MODEL_GATE_DEFERRED', reason, at: stamp,
            statusBefore: current.status, attemptsBefore: Number(current.attempts ?? 0)
          }
          : null;
        const stored = analysis && typeof analysis === 'object' ? { ...analysis } : (analysis ?? null);
        if (stored && deferred) stored._deferred = deferred;
        run('UPDATE events SET analysis = ? WHERE id = ?', stored === null ? null : JSON.stringify(stored), id);
        // Phase 3：正式决策证据。历史行只有 analysis._deferred 由 Phase 1 写入；
        // 这里同时写 decision_json，读取方以 decision_json 优先（决策记录 §5）。
        if (deferred) {
          let previous = {};
          try { previous = current.decision_json ? JSON.parse(current.decision_json) : {}; } catch { previous = {}; }
          run('UPDATE events SET decision_json = ?, decision_code = ? WHERE id = ?',
            JSON.stringify({
              ...previous, stage: 'analysis', code: deferred.code, at: stamp, reason,
              statusBefore: deferred.statusBefore, attemptsBefore: deferred.attemptsBefore
            }), deferred.code, id);
        }
        if (!writable) return { updated: false, reason: structural ? 'structural-protected' : 'keep', statusBefore: current.status };
        if (deferred) return { updated: false, reason: 'status-changed', statusBefore: current.status, deferred };
        const attempts = hasExpected ? expectedAttempts : current.attempts;
        const written = run('UPDATE events SET status = ? WHERE id = ? AND status = ? AND attempts = ?',
          'suppressed', id, expectStatus, attempts);
        if (written.changes !== 1) return { updated: false, reason: 'cas-failed', statusBefore: current.status };
        // Phase 5：模型拒绝也要留下可聚合的原因码。此前只把状态改成 suppressed，
        // decision_code 仍停在创建期的 NOTIFY_OK/ANALYSIS_PENDING，导致 why/报表把
        // "模型拒绝"误读成"有通知路径但没发"。
        let previous = {};
        try { previous = current.decision_json ? JSON.parse(current.decision_json) : {}; } catch { previous = {}; }
        run('UPDATE events SET decision_json = ?, decision_code = ? WHERE id = ?',
          JSON.stringify({
            ...previous, stage: 'analysis', code: 'MODEL_GATE_DROP', at: stamp, reason,
            score: analysis?.score ?? null, keep: analysis?.keep ?? null
          }), 'MODEL_GATE_DROP', id);
        return { updated: true, status: 'suppressed', reason };
      });
    },

    /**
     * 分析侧终态化（预算耗尽 / 等待超时 / 连续失败）。
     * 只允许从 expectStatus（默认 pending）迁移；CAS 失败不覆盖投递侧写入的状态。
     */
    finalizePending({ id, status = 'stored', code, expectStatus = 'pending', detail = null, at = null } = {}) {
      const stamp = at ?? iso();
      return tx(() => {
        const current = one('SELECT * FROM events WHERE id = ?', id);
        if (!current) return { updated: false, reason: 'not-found' };
        if (current.status !== expectStatus) return { updated: false, reason: 'status-changed', statusBefore: current.status };
        let previous = {};
        try { previous = current.decision_json ? JSON.parse(current.decision_json) : {}; } catch { previous = {}; }
        const record = { ...previous, stage: 'analysis', code: String(code), at: stamp, ...(detail ?? {}) };
        const written = run(`UPDATE events SET status = ?, decision_code = ?, decision_json = ? WHERE id = ? AND status = ?`,
          String(status), String(code), JSON.stringify(record), id, expectStatus);
        if (written.changes !== 1) return { updated: false, reason: 'cas-failed', statusBefore: current.status };
        return { updated: true, status: String(status), code: String(code) };
      });
    },

    /** 记录一次分析失败；返回累计次数（只在仍处于 expectStatus 时累加）。 */
    recordAnalysisAttempt({ id, expectStatus = 'pending' } = {}) {
      return tx(() => {
        const current = one('SELECT * FROM events WHERE id = ?', id);
        if (!current) return { updated: false, attempts: 0, reason: 'not-found' };
        if (current.status !== expectStatus) {
          return { updated: false, attempts: Number(current.analysis_attempts ?? 0), reason: 'status-changed' };
        }
        const attempts = Number(current.analysis_attempts ?? 0) + 1;
        const written = run('UPDATE events SET analysis_attempts = ? WHERE id = ? AND status = ?', attempts, id, expectStatus);
        return { updated: written.changes === 1, attempts };
      });
    },

    countAnalyzedSince({ sinceIso, subscriptionId = null }) {
      const row = subscriptionId
        ? one(`SELECT COUNT(*) AS n FROM events WHERE analysis IS NOT NULL AND json_extract(analysis, '$.skipped') IS NOT 1 AND detected_at >= ? AND subscription_id = ?`,
          sinceIso, String(subscriptionId))
        : one(`SELECT COUNT(*) AS n FROM events WHERE analysis IS NOT NULL AND json_extract(analysis, '$.skipped') IS NOT 1 AND detected_at >= ?`, sinceIso);
      return Number(row?.n ?? 0);
    },

    // ── 运行记录 ──────────────────────────────────────────────────────────
    recordRun({ id = null, subscriptionId, sourceId = null, startedAt, result, httpStatus = null, bytes = null,
      durationMs = null, errorCode = null, errorMessage = null, trigger = null, fetchId = null }) {
      // P0：调用方可以先拿 runId 再写事件，保证 event.run_id 与 runs.id 是同一个值。
      const runId = id ?? `run_${randomUUID()}`;
      run(`INSERT INTO runs (id, subscription_id, source_id, started_at, ended_at, result,
        http_status, bytes, duration_ms, error_code, error_message, trigger, fetch_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      runId, subscriptionId, sourceId, startedAt, iso(), result,
      httpStatus, bytes, durationMs, errorCode, errorMessage, trigger, fetchId);
      return runId;
    },

    getRun(id) {
      const row = one('SELECT * FROM runs WHERE id = ?', String(id));
      return row ? rowToRun(row) : null;
    },

    listRuns(subscriptionId, limit = 50) {
      return all('SELECT * FROM runs WHERE subscription_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
        subscriptionId, Math.min(Math.max(Number(limit) || 50, 1), 500)).map(rowToRun);
    },

    /** 最近一次运行（订阅级，可按源过滤）。只读，供 Owner 诊断用。 */
    latestRun({ subscriptionId, sourceId = null } = {}) {
      const row = sourceId
        ? one('SELECT * FROM runs WHERE subscription_id = ? AND source_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1',
          subscriptionId, String(sourceId))
        : one('SELECT * FROM runs WHERE subscription_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1', subscriptionId);
      return row ? rowToRun(row) : null;
    },

    /**
     * 全部源状态（批量读取，避免总览 N+1）。
     * 刻意不返回 etag / last_modified：那是适配器的内部状态（可能含 buvid/指纹），不属于健康展示。
     */
    allSources() {
      return all('SELECT * FROM sources ORDER BY subscription_id ASC, source_index ASC').map(row => ({
        ...rowToSource(row),
        sourceId: row.id,
        fetchKey: row.fetch_key
      }));
    },

    /** 每条订阅的最近一次运行（一次查询给 id，再一次 IN 取行；不随订阅数线性增加）。 */
    latestRuns() {
      const ids = all(`SELECT (SELECT r.id FROM runs r
          WHERE r.subscription_id = s.id ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1) AS latest_id
        FROM subscriptions s`).map(row => row.latest_id).filter(Boolean);
      if (!ids.length) return new Map();
      const rows = all(`SELECT * FROM runs WHERE id IN (${ids.map(() => '?').join(', ')})`, ...ids).map(rowToRun);
      const byId = new Map(rows.map(run => [run.id, run]));
      const out = new Map();
      for (const id of ids) {
        const run = byId.get(id);
        if (run) out.set(run.subscriptionId, run);
      }
      return out;
    },

    /** 每条订阅的最近一次事件（同上：固定两条 SQL，不随订阅数增加查询次数）。 */
    latestEvents() {
      const ids = all(`SELECT (SELECT e.id FROM events e
          WHERE e.subscription_id = s.id ORDER BY e.detected_at DESC, e.rowid DESC LIMIT 1) AS latest_id
        FROM subscriptions s`).map(row => row.latest_id).filter(Boolean);
      if (!ids.length) return new Map();
      const rows = all(`SELECT * FROM events WHERE id IN (${ids.map(() => '?').join(', ')})`, ...ids).map(rowToEvent);
      const byId = new Map(rows.map(event => [event.id, event]));
      const out = new Map();
      for (const id of ids) {
        const event = byId.get(id);
        if (event) out.set(event.subscriptionId, event);
      }
      return out;
    },

    /**
     * 运行记录聚合（成本与噪声报告用）。比把 runs 全拉回 JS 再聚合便宜得多，
     * 也不会被 listRuns 的 500 条上限截断（60s 档一天就有 1440 条）。
     */
    runStats({ subscriptionId = '', sinceIso = null } = {}) {
      const where = [];
      const args = [];
      if (subscriptionId) { where.push('subscription_id = ?'); args.push(subscriptionId); }
      if (sinceIso) { where.push('started_at >= ?'); args.push(sinceIso); }
      const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      const byResult = all(`SELECT result, COUNT(*) AS c, SUM(COALESCE(bytes, 0)) AS b,
        SUM(COALESCE(duration_ms, 0)) AS ms FROM runs${clause} GROUP BY result`, ...args);
      const errors = all(`SELECT error_code, COUNT(*) AS c FROM runs${clause ? `${clause} AND` : ' WHERE'} error_code IS NOT NULL
        GROUP BY error_code ORDER BY c DESC`, ...args);
      // 可疑原因（empty-response / risk-control / selector-miss…）：用来观察限流与站点改版
      const anomalies = all(`SELECT error_message, COUNT(*) AS c FROM runs${clause ? `${clause} AND` : ' WHERE'} result = 'anomaly'
        GROUP BY error_message ORDER BY c DESC`, ...args);
      return {
        byResult: Object.fromEntries(byResult.map(row => [row.result, {
          count: Number(row.c ?? 0), bytes: Number(row.b ?? 0), durationMs: Number(row.ms ?? 0)
        }])),
        errors: errors.map(row => ({ code: row.error_code, count: Number(row.c ?? 0) })),
        anomalies: anomalies.map(row => ({ kind: row.error_message ?? 'unknown', count: Number(row.c ?? 0) }))
      };
    },

    /** 全局维护：按保留期清理快照/运行/事件/投递内容快照。启动时与每 6 小时各一次。 */
    prune() {
      const cutoffRuns = new Date(now().getTime() - RETENTION.runsDays * 86400000).toISOString();
      const cutoffEvents = new Date(now().getTime() - RETENTION.eventsDays * 86400000).toISOString();
      const cutoffDeliverySnapshots = new Date(now().getTime() - RETENTION.deliverySnapshotsDays * 86400000).toISOString();
      return tx(() => {
        const removedRuns = Number(run('DELETE FROM runs WHERE started_at < ?', cutoffRuns).changes ?? 0);
        // Phase 4：未完成投递（pending/sending/unknown）不得仅因期限被清理，
        // 否则会丢掉"还没确认结果"的事件，也让 Owner 失去诊断线索。
        const removedEvents = Number(run(`DELETE FROM events WHERE detected_at < ? AND status NOT IN ('pending', 'sending', 'unknown')`, cutoffEvents).changes ?? 0);
        // 投递内容快照：删除过期且未被任何事件引用的行。仍被未决/延迟重试/取消留档事件
        // 引用（含共享引用）的快照保留；分批清理，重复执行幂等。
        let removedDeliverySnapshots = 0;
        for (;;) {
          const removed = Number(run(`DELETE FROM delivery_snapshots WHERE id IN (
            SELECT d.id FROM delivery_snapshots d
            WHERE d.created_at < ?
              AND NOT EXISTS (SELECT 1 FROM events e WHERE e.delivery_snapshot_id = d.id)
            LIMIT ?)`, cutoffDeliverySnapshots, RETENTION.pruneBatchSize).changes ?? 0);
          removedDeliverySnapshots += removed;
          if (removed < RETENTION.pruneBatchSize) break;
        }
        // Phase 6：清理动作本身要留审计（只记计数，不记正文；DATA-REVIEW §5.4）。
        // 无实际删除时不写审计行，避免空转轮询把 lifecycle 表写大。
        if (removedEvents > 0 || removedRuns > 0 || removedDeliverySnapshots > 0) {
          writeLifecycle({
            action: 'prune', actor: 'system', subscriptionId: '',
            detail: {
              events: removedEvents, runs: removedRuns, deliverySnapshots: removedDeliverySnapshots,
              cutoffEvents, cutoffRuns, cutoffDeliverySnapshots,
            }
          });
        }
        return true;
      });
    },

    // ── 投递认领（P1）─────────────────────────────────────────────────────
    /**
     * 认领待发事件：priority 高优先、时间老的优先。
     *
     * 认领是把 status 置 'sending' 并写 claimed_at；这防的是"同一进程两轮 tick 重叠"
     * 与"多实例同时发"。租约到期（默认 5 分钟）后视为 unknown —— 见 expireClaims。
     *
     * 作用域过滤（写了 scopeKind / scopes 时走 JOIN）：
     *   - 逐条投递只认领 Owner 作用域（scopeKind='owner'），群事件永远不会被逐条发出；
     *   - 日报按 Owner 批准过的群作用域列表认领（scopes）。
     * 不传过滤条件时行为不变（存储层测试与历史调用方依赖这一点）。
     */
    claimPending({ limit = 5, requireAnalysis = false, scopeKind = null, scopes = null, types = null,
      analysisExemptTypes = null, notify = null, modes = null, digest = null, gateCheck = null } = {}) {
      const at = iso();
      const scopeList = Array.isArray(scopes) ? scopes.filter(item => item?.kind) : [];
      const modeList = Array.isArray(modes) ? modes.map(String).filter(Boolean) : [];
      const typeList = Array.isArray(types) ? types.filter(Boolean).map(String) : [];
      const exemptList = Array.isArray(analysisExemptTypes) ? analysisExemptTypes.filter(Boolean).map(String) : [];
      const scoped = Boolean(notify || scopeKind) || scopeList.length > 0 || modeList.length > 0;
      return tx(() => {
        if ((Array.isArray(scopes) && !scopeList.length) || (digest && !digest.check(api.getState(digest.key)))) return [];
        const where = [];
        const args = [];
        const column = name => (scoped ? `e.${name}` : name);
        where.push(`${column('status')} = 'pending'`);
        if (notify) {
          where.push('s.enabled = 1', 'e.delivery_cancelled = 0',
            '(e.retry_at IS NULL OR e.retry_at <= ?)',
            'COALESCE(e.notify_version, 0) = COALESCE(p.notify_version, 0)');
          args.push(at);
          if (notify === 'immediate') {
            where.push("(e.notify = 'immediate' OR e.notify IS NULL)");
          } else if (notify === 'qq-immediate') {
            // P1：即时车道接受 qq-immediate，以及显式开启 allow_immediate 的 qq-digest 群。
            where.push('(p.notify = ? OR (p.notify = ? AND p.allow_immediate = 1))');
            args.push('qq-immediate', 'qq-digest');
            where.push('e.notify = ?');
            args.push('qq-immediate');
          } else if (notify === 'owner-digest') {
            where.push('p.notify = ?', '(e.notify = ? OR e.notify IS NULL)');
            args.push(notify, notify);
          } else {
            where.push('p.notify = ?', 'e.notify = ?');
            args.push(notify, notify);
          }
        }
        // 订阅级通知形态：daily/weekly 的事件按 s.config_json.notify.mode 认领，
        // 不再依赖 scope_policies（Owner 没有策略行，群策略也可能仍是 qq-immediate）。
        if (modeList.length) {
          where.push('s.enabled = 1', 'e.delivery_cancelled = 0', '(e.retry_at IS NULL OR e.retry_at <= ?)', "e.notify = 'digest'");
          args.push(at);
          where.push(`json_extract(s.config_json, '$.notify.mode') IN (${modeList.map(() => '?').join(', ')})`);
          args.push(...modeList);
        }
        if (requireAnalysis) {
          // 即时性事件（如开播）不等分析：模型打分慢，还可能把"开播"判成低分压掉。
          if (exemptList.length) {
            where.push(`(${column('analysis')} IS NOT NULL OR ${column('type')} IN (${exemptList.map(() => '?').join(', ')}))`);
            args.push(...exemptList);
          } else {
            where.push(`${column('analysis')} IS NOT NULL`);
          }
        }
        if (typeList.length) {
          where.push(`${column('type')} IN (${typeList.map(() => '?').join(', ')})`);
          args.push(...typeList);
        }
        // Phase 3：按事件自己的模型模式决定"要不要等分析"。
        // 由调用方给 gateCheck（用同一套 classifyEvent/eligibility 判定），
        // 这样历史行（model_mode=NULL）也能按当前配置得到正确结论；
        // STRUCTURAL 写入时就是 enrich/none，永远不会被门禁挡住。

        if (scopeKind) { where.push('s.scope_kind = ?'); args.push(String(scopeKind)); }
        if (scopeList.length) {
          where.push(`(${scopeList.map(() => '(s.scope_kind = ? AND s.scope_id = ?)').join(' OR ')})`);
          for (const item of scopeList) args.push(item.kind, item.id ?? '');
        }
        const from = scoped ? `events e JOIN subscriptions s ON s.id = e.subscription_id
          ${notify ? 'LEFT JOIN scope_policies p ON p.scope_kind = s.scope_kind AND p.scope_id = s.scope_id' : ''}` : 'events';
        const select = scoped ? 'e.*, s.scope_kind AS sub_scope_kind, s.scope_id AS sub_scope_id' : '*';
        const order = `${column('priority')} DESC, ${column('detected_at')} ASC`;
        const rows = all(`SELECT ${select} FROM ${from} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`,
          ...args, Math.max(1, Math.min(Number(limit) || 5, 50)));
        const claimed = [];
        for (const row of rows) {
          // 模型门禁/资格复核：返回 true/'wait' 表示"现在不能发"（留在 pending），
          // 返回 { action:'cancel', code } 表示"已经没资格"（转 stored + 原因码）——两者都不认领。
          if (typeof gateCheck === 'function') {
            const verdict = gateCheck(rowToEvent(row));
            if (verdict === true || verdict === 'wait') continue;
            if (verdict && typeof verdict === 'object' && verdict.action === 'cancel') {
              const code = String(verdict.code ?? 'CANCELLED_ON_POLICY');
              // P0：认领前取消也是 delivery 结论，单独落列，不覆盖 create 判定。
              run(`UPDATE events SET status = 'stored', delivery_decision_code = ?, delivery_decision_json = ?
                WHERE id = ? AND status = 'pending'`,
              code,
              JSON.stringify({
                version: 1, stage: 'delivery', code, eligible: false,
                state: 'cancelled', reason: verdict.reason ?? null, at
              }),
              row.id);
              continue;
            }
          }
          // 新 attempt 初始化本次尝试状态：旧 fence_at / retry_at 不得继承到新认领；
          // attempts 是事件级单调尝试序号，人工重发也不回退，避免旧 Worker 与新尝试撞号。
          // 自动重试预算由 delivery_decision_json.attemptBase 独立记账，不靠 attempts 归零。
          // 只更新仍为 pending 且未取消的行，失败则跳过（不覆盖并发状态）。
          const written = run(`UPDATE events SET status = 'sending', claimed_at = ?, attempts = attempts + 1,
            fence_at = NULL, retry_at = NULL WHERE id = ? AND status = 'pending' AND delivery_cancelled = 0`,
          at, row.id);
          if (Number(written?.changes) !== 1) continue;
          const event = rowToEvent(one('SELECT * FROM events WHERE id = ?', row.id));
          // 认领结果带上作用域：日报要按群分组，调用方不必再查一次订阅表。
          if (scoped) event.scope = { kind: row.sub_scope_kind, id: row.sub_scope_id };
          claimed.push(event);
        }
        if (digest && claimed.length) {
          api.setState(digest.key, { lastSentDay: digest.day, lastAttemptAt: at, token: digest.token });
        }
        return claimed;
      });
    },

    /**
     * 日报/周报的溢出计数与折叠（2026-12-07）。
     * 认领到上限后，剩下的 pending 不再留到下一次（否则每天都在追赶），
     * 而是计入当日汇总的"另有 N 条"，并在发送确认后归档为 stored + FOLDED_INTO_DIGEST。
     */
    countPendingDigest({ scopes = null, modes = null, notify = null } = {}) {
      return tx(() => countPendingRows(scopes, modes, notify));
    },

    foldPendingDigest({ scopes = null, modes = null, notify = null, limit = 500, code = 'FOLDED_INTO_DIGEST' } = {}) {
      return tx(() => {
        const scopeList = Array.isArray(scopes) ? scopes.filter(item => item?.kind) : [];
        const modeList = Array.isArray(modes) ? modes.map(String).filter(Boolean) : [];
        if (!scopeList.length) return 0;
        const where = ["e.status = 'pending'", 's.enabled = 1', 'e.delivery_cancelled = 0'];
        const args = [];
        where.push(`(${scopeList.map(() => '(s.scope_kind = ? AND s.scope_id = ?)').join(' OR ')})`);
        for (const item of scopeList) args.push(item.kind, item.id ?? '');
        if (modeList.length) {
          where.push(`json_extract(s.config_json, '$.notify.mode') IN (${modeList.map(() => '?').join(', ')})`);
          args.push(...modeList);
          where.push("e.notify = 'digest'");
        } else if (notify) {
          where.push('e.notify = ?');
          args.push(String(notify));
        }
        const rows = all(`SELECT e.id FROM events e JOIN subscriptions s ON s.id = e.subscription_id
          WHERE ${where.join(' AND ')} ORDER BY e.priority DESC, e.detected_at ASC LIMIT ?`,
        ...args, Math.max(1, Math.min(Number(limit) || 500, 2000)));
        if (!rows.length) return 0;
        const at = iso();
        let folded = 0;
        for (const row of rows) {
          const written = run(`UPDATE events SET status = 'stored', delivery_decision_code = ?,
            delivery_decision_json = json_object(
              'version', 1, 'stage', 'delivery', 'code', ?, 'eligible', 0,
              'state', 'folded', 'folded', 1, 'at', ?
            )
            WHERE id = ? AND status = 'pending'`, code, code, at, row.id);
          folded += written.changes === 1 ? 1 : 0;
        }
        return folded;
      });
    },

    canSubmitDelivery(event, notify) {
      const current = api.getEvent(event.id);
      return current?.status === 'sending' && current.attempts === event.attempts
        && !current.deliveryCancelled && deliveryIsCurrent(current, notify);
    },

    /**
     * 落投递结果。
     * outcome: 'notified'（已发出）| 'retry'（可重试，回到 pending）| 'failed'（终态失败）| 'unknown'（结果不明，不自动重发）
     */
    /** 发送授权栅栏：只在"仍是被认领的那一次尝试"时写时间戳（Phase 4）。 */
    markFence({ id, attempts = null, at = null } = {}) {
      const stamp = at ?? iso();
      // 同一 sending attempt 已有有效 fence 时不得清除/覆盖（保留最早授权时刻）。
      const written = attempts === null || attempts === undefined
        ? run(`UPDATE events SET fence_at = COALESCE(fence_at, ?) WHERE id = ? AND status = 'sending' AND delivery_cancelled = 0`, stamp, id)
        : run(`UPDATE events SET fence_at = COALESCE(fence_at, ?) WHERE id = ? AND status = 'sending' AND attempts = ? AND delivery_cancelled = 0`,
          stamp, id, attempts);
      const fenced = written.changes === 1;
      const current = fenced ? one('SELECT fence_at FROM events WHERE id = ?', id) : null;
      return { fenced, at: current?.fence_at ?? stamp };
    },

    /**
     * 生命周期审计（只读）：诊断"这条订阅最近被谁改过/暂停过/改过策略"。
     * 写入口在 writeLifecycle（同事务）；这里只给为什么没推提供变更证据。
     */
    listLifecycle({ subscriptionId = null, scope = null, limit = 10 } = {}) {
      const where = [];
      const args = [];
      if (subscriptionId) { where.push('subscription_id = ?'); args.push(String(subscriptionId)); }
      if (scope?.kind) { where.push('scope_kind = ?', 'scope_id = ?'); args.push(scope.kind, scope.id ?? ''); }
      const filter = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      return all(`SELECT * FROM subscription_lifecycle${filter} ORDER BY id DESC LIMIT ?`,
        ...args, Math.min(Math.max(Number(limit) || 10, 1), 100)).map(row => ({
        at: row.at,
        action: row.action,
        actor: row.actor,
        subscriptionId: row.subscription_id,
        scope: { kind: row.scope_kind, id: row.scope_id },
        revisionBefore: row.revision_before,
        revisionAfter: row.revision_after,
        detail: row.detail_json ? (() => { try { return JSON.parse(row.detail_json); } catch { return null; } })() : null
      }));
    },

    /**
     * 运维口：只清理尚未开始投递的 pending 积压（只记录不推送阶段）。
     * 不得把 sending / unknown / failed / notified 改写成 notified：
     * 那不是投递确认，也不是人工对账；走 delivery 决策列写入稳定原因。
     */
    markNotified({ ids = [], actor = 'owner', at = null } = {}) {
      const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
      if (!list.length) return { marked: 0 };
      const stamp = at ?? iso();
      return tx(() => {
        let marked = 0;
        for (const id of list) {
          const decision = {
            version: 1, stage: 'delivery', code: 'DELIVERY_DISABLED', eligible: false,
            state: 'stored', reason: 'manual-mark-notified', actor, at: stamp
          };
          const written = run(`UPDATE events SET status = 'stored', notified_at = NULL,
            delivery_decision_json = ?, delivery_decision_code = 'DELIVERY_DISABLED',
            delivery_receipt = ?, claimed_at = NULL, fence_at = NULL, retry_at = NULL
            WHERE id = ? AND status = 'pending' AND delivery_cancelled = 0`,
          JSON.stringify(decision), JSON.stringify({ state: 'stored', reason: 'manual-mark-notified', actor, at: stamp }), id);
          marked += Number(written?.changes) || 0;
        }
        return { marked };
      });
    },

    /** P3：Test Delivery 审计（真实发送，不改事件状态与回执）。 */
    recordTestDelivery({ eventId, subscriptionId, scope = null, target = '', outcome = null } = {}) {
      writeLifecycle({
        action: 'test_delivery', actor: 'owner', subscriptionId: String(subscriptionId ?? ''),
        scope, detail: {
          eventId: String(eventId ?? ''), target: String(target ?? ''),
          state: outcome?.state ?? null, reason: outcome?.reason ?? null,
          messageIds: Array.isArray(outcome?.messageIds) ? outcome.messageIds : []
        }
      });
      return true;
    },

    /** 未完成投递的规模与最老年龄（Owner 诊断用，只读）。 */
    unfinishedStats({ now: at = null } = {}) {      const atMs = at ? Date.parse(at) : now().getTime();
      const rows = all(`SELECT status, COUNT(*) AS n, MIN(claimed_at) AS oldest_claimed, MIN(detected_at) AS oldest
        FROM events WHERE status IN ('pending', 'sending', 'unknown') GROUP BY status`);
      const byStatus = Object.fromEntries(rows.map(row => [row.status, Number(row.n)]));
      const oldest = rows.map(row => row.oldest_claimed ?? row.oldest).filter(Boolean).sort()[0] ?? null;
      return {
        pending: byStatus.pending ?? 0,
        sending: byStatus.sending ?? 0,
        unknown: byStatus.unknown ?? 0,
        total: (byStatus.pending ?? 0) + (byStatus.sending ?? 0) + (byStatus.unknown ?? 0),
        oldestAt: oldest,
        oldestAgeSec: oldest ? Math.max(0, Math.round((atMs - Date.parse(oldest)) / 1000)) : null
      };
    },

    // ── P1：投递内容快照（发送前写入；结果仍在 receipt）──────────────────
    createDeliverySnapshot({
      chatKey, kind, eventIds = [], subscriptionIds = [], contentText = null, markdownSource = null,
      pageCount = null, pageRanges = null, pageManifest = null, linkText = null, overflowCount = 0,
      renderVersion = null, state = 'prepared', at = null
    }) {
      const id = `dsnap_${randomUUID()}`;
      const createdAt = at ?? iso();
      run(`INSERT INTO delivery_snapshots
        (id, created_at, chat_key, kind, state, reason, message_ids_json, event_ids_json, subscription_ids_json,
         content_text, markdown_source, page_count, page_ranges_json, page_manifest_json, link_text, overflow_count, render_version)
        VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, createdAt, String(chatKey ?? ''), String(kind ?? 'text'), String(state ?? 'prepared'),
      JSON.stringify(Array.isArray(eventIds) ? eventIds : []),
      JSON.stringify(Array.isArray(subscriptionIds) ? subscriptionIds : []),
      contentText === null || contentText === undefined ? null : String(contentText),
      markdownSource === null || markdownSource === undefined ? null : String(markdownSource),
      pageCount === null || pageCount === undefined ? null : Number(pageCount),
      pageRanges === null || pageRanges === undefined ? null : JSON.stringify(pageRanges),
      pageManifest === null || pageManifest === undefined ? null : JSON.stringify(pageManifest),
      linkText === null || linkText === undefined ? null : String(linkText),
      Math.max(0, Number(overflowCount) || 0),
      renderVersion === null || renderVersion === undefined ? null : String(renderVersion));
      return { id, createdAt };
    },

    updateDeliverySnapshot({ id, state, reason = null, messageIds = [] } = {}) {
      run(`UPDATE delivery_snapshots SET state = ?, reason = ?, message_ids_json = ? WHERE id = ?`,
        String(state ?? 'unknown'), reason === null || reason === undefined ? null : String(reason),
        JSON.stringify((Array.isArray(messageIds) ? messageIds : []).filter(Boolean)), String(id));
      return api.getDeliverySnapshot(id);
    },

    getDeliverySnapshot(id) {
      const row = one('SELECT * FROM delivery_snapshots WHERE id = ?', String(id));
      return row ? rowToDeliverySnapshot(row) : null;
    },

    /** 只读投递历史：按目标/时间窗口查内容快照；不参与调度、不参与认领。 */
    listDeliverySnapshots({ chatKey = null, since = null, until = null, limit = 50 } = {}) {
      const where = [];
      const args = [];
      if (chatKey) { where.push('chat_key = ?'); args.push(String(chatKey)); }
      if (since) { where.push('created_at >= ?'); args.push(String(since)); }
      if (until) { where.push('created_at < ?'); args.push(String(until)); }
      const filter = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      return all(`SELECT * FROM delivery_snapshots${filter} ORDER BY created_at DESC LIMIT ?`,
        ...args, Math.min(Math.max(Number(limit) || 50, 1), 500)).map(rowToDeliverySnapshot);
    },

    recordDelivery({ id, outcome, error = null, claim = null, notify = null, receipt = null, retryAt = null, snapshotId = null, deliveryDecision = null, decision = null }) {
      const at = iso();
      const requestedOutcome = outcome;
      if (claim && outcome === 'retry' && !api.canSubmitDelivery(claim, notify)) {
        outcome = 'stored';
      }
      const status = outcome === 'retry' ? 'pending' : outcome;
      const evidence = receipt
        ? { ...(typeof receipt === 'object' ? receipt : { reason: receipt }), ...(snapshotId ? { snapshotId } : {}) }
        : (error ? { reason: error, ...(snapshotId ? { snapshotId } : {}) } : (snapshotId ? { snapshotId } : null));
      // 投递决策与状态共用一次 CAS，旧 worker 不得覆盖新决策。兼容旧调用方的 decision。
      const delivery = deliveryDecision ?? decision;
      // 人工重发后的重试预算起点属于事件级持久化元数据，普通回执写入不得把它丢掉。
      const previousBase = delivery ? attemptBaseOfDecision(one('SELECT delivery_decision_json FROM events WHERE id = ?', id)?.delivery_decision_json) : 0;
      const decisionPayload = delivery && typeof delivery === 'object' && !Array.isArray(delivery)
        ? (previousBase > 0 && delivery.attemptBase === undefined ? { ...delivery, attemptBase: previousBase } : delivery)
        : delivery;
      const written = run(`UPDATE events SET status = ?, notified_at = COALESCE(?, notified_at), claimed_at = NULL,
        fence_at = CASE WHEN ? = 'pending' THEN NULL ELSE fence_at END,
        delivery_receipt = ?, retry_at = ?, delivery_snapshot_id = ?
        ${delivery ? ', delivery_decision_json = ?, delivery_decision_code = ?' : ''}
        WHERE id = ? ${claim ? "AND status = 'sending' AND attempts = ?" : ''}`,
      status, status === 'notified' ? at : null, status, evidence ? JSON.stringify(evidence) : null,
      status === 'pending' ? retryAt : null, snapshotId ?? null,
      ...(delivery ? [JSON.stringify(decisionPayload), delivery.code == null ? null : String(delivery.code)] : []),
      id, ...(claim ? [claim.attempts] : []));
      // Phase 4：过期 Worker 的晚到回执不得覆盖新认领；证据单独留存，状态保持现状。
      if (claim && written.changes === 0) {
        const current = one('SELECT status, attempts FROM events WHERE id = ?', id);
        run('UPDATE events SET receipt_late = ? WHERE id = ?',
          JSON.stringify({
            state: requestedOutcome, at, receipt: evidence,
            claimedAttempts: claim.attempts, currentAttempts: current?.attempts ?? null,
            currentStatus: current?.status ?? null
          }), id);
      }
      return api.getEvent(id);
    },

    /**
     * P1：Unknown 人工对账。只允许 unknown 事件；动作全部写审计。
     * - mark-delivered：人工确认已送达 → notified
     * - mark-failed：人工确认未送达 → failed
     * - resend：显式重发 → pending（重置 attempts，等下一轮投递）
     * 刷新页面不会触发这里；只有显式调用。
     */
    reconcileUnknown({ id, action, actor = 'owner', note = null, at = null } = {}) {
      const stamp = at ?? iso();
      const verb = String(action ?? '');
      if (!['mark-delivered', 'mark-failed', 'resend'].includes(verb)) {
        throw Object.assign(new Error(`未知对账动作：${verb}`), { code: 'INVALID_VALUE', status: 400 });
      }
      return tx(() => {
        const current = one('SELECT * FROM events WHERE id = ?', String(id));
        if (!current) throw Object.assign(new Error(`事件不存在：${id}`), { code: 'NOT_FOUND', status: 404 });
        if (current.status !== 'unknown') {
          throw Object.assign(new Error(`只有 unknown 事件可以对账（当前 ${current.status}）`), {
            code: 'EVENT_NOT_UNKNOWN', status: 409, currentStatus: current.status
          });
        }
        const sub = one('SELECT scope_kind, scope_id FROM subscriptions WHERE id = ?', current.subscription_id);
        let previous = {};
        try { previous = current.delivery_receipt ? JSON.parse(current.delivery_receipt) : {}; } catch { previous = {}; }
        let delivery = {};
        try { delivery = current.delivery_decision_json ? JSON.parse(current.delivery_decision_json) : {}; } catch { delivery = {}; }
        let status; let notifiedAt = current.notified_at; let attempts = Number(current.attempts ?? 0);
        let retryAt = current.retry_at; let cancelled = Number(current.delivery_cancelled ?? 0);
        let receipt;
        let code; let state;
        if (verb === 'mark-delivered') {
          status = 'notified'; notifiedAt = stamp; code = 'MANUAL_MARK_DELIVERED'; state = 'sent';
          receipt = { ...previous, state: 'sent', reason: 'manual-mark-delivered', reconciledAt: stamp, actor, note };
        } else if (verb === 'mark-failed') {
          status = 'failed'; code = 'MANUAL_MARK_FAILED'; state = 'failed';
          receipt = { ...previous, state: 'failed', reason: 'manual-mark-failed', reconciledAt: stamp, actor, note };
        } else {
          status = 'pending'; code = 'MANUAL_RESEND'; state = 'retry';
          // 人工重发保留单调 attempts（旧 Worker 的迟到结果不能撞上新尝试），
          // 只把自动重试预算起点重置到当前尝试序号。
          attempts = Number(current.attempts ?? 0);
          retryAt = null; cancelled = 0; notifiedAt = null;
          receipt = { ...previous, state: 'pending', reason: 'manual-resend', reconciledAt: stamp, actor, note };
        }
        const decision = {
          ...delivery, version: 1, stage: 'delivery', code, eligible: status === 'pending' || status === 'notified',
          at: stamp, state, reason: receipt.reason,
          ...(verb === 'resend' ? { attemptBase: Number(current.attempts ?? 0) } : {}),
          reconciled: { action: verb, actor, at: stamp, note }
        };
        const written = run(`UPDATE events SET status = ?, notified_at = ?, claimed_at = NULL, retry_at = ?,
          fence_at = CASE WHEN ? = 'pending' THEN NULL ELSE fence_at END,
          attempts = ?, delivery_cancelled = ?, delivery_receipt = ?, delivery_decision_json = ?, delivery_decision_code = ?
          WHERE id = ? AND status = 'unknown'`,
        status, notifiedAt, retryAt, status, attempts, cancelled, JSON.stringify(receipt), JSON.stringify(decision), code, String(id));
        if (written.changes !== 1) {
          throw Object.assign(new Error('事件状态已变化，请刷新后重试'), { code: 'EVENT_STATE_CHANGED', status: 409 });
        }
        writeLifecycle({
          action: 'unknown_reconcile', actor, subscriptionId: current.subscription_id,
          scope: { kind: sub?.scope_kind ?? 'owner', id: sub?.scope_id ?? '' },
          detail: { eventId: String(id), action: verb, previousStatus: 'unknown', status, note }
        });
        return api.getEvent(id);
      });
    },

    settleDelivery(records, digest = null) {
      return tx(() => {
        const settled = records.map(record => api.recordDelivery(record));
        if (digest && api.getState(digest.key)?.token === digest.token && digest.release) {
          api.setState(digest.key, { lastAttemptAt: iso() });
        }
        return settled;
      });
    },

    /**
     * 回收超出租约仍停在 'sending' 的事件：结果不明，标 unknown。
     * 对齐项目既有交付语义（deduped/partial/unknown 不自动重发），不在这里重试。
     */
    expireClaims({ leaseMs = 300000 } = {}) {
      const cutoff = new Date(now().getTime() - Math.max(60000, Number(leaseMs) || 300000)).toISOString();
      const stamp = iso();
      // Phase 6：租约回收也写稳定原因码（契约 M5）。
      // Gate 1B / O2-B：区分 Fence 前后——
      //   fence_at 有值 = 已把发送交给传输层，结果不明 → CLAIM_EXPIRED；
      //   fence_at 为空 = 认领后从未取得授权栅栏（从未提交发送）→ CLAIM_EXPIRED_UNFENCED。
      // 两者都保持 UNKNOWN、都不自动重发（真实状态优先；宁可少发一次，不重复发）。
      // 取消证据（delivery_cancelled / cancelAfterFence / preSendBlocked）必须保留并与过期原因共存。
      return tx(() => {
        const rows = all(`SELECT * FROM events
          WHERE status = 'sending' AND claimed_at IS NOT NULL AND claimed_at < ?`, cutoff);
        let expired = 0;
        for (const row of rows) {
          const fenced = row.fence_at !== null && row.fence_at !== undefined;
          const cancelled = Number(row.delivery_cancelled ?? 0) === 1;
          const cancelAfterFence = cancelled && fenced;
          const code = fenced ? 'CLAIM_EXPIRED' : 'CLAIM_EXPIRED_UNFENCED';
          let previous = {};
          try {
            previous = row.delivery_decision_json ? JSON.parse(row.delivery_decision_json) : {};
          } catch { previous = {}; }
          const decision = {
            ...previous,
            version: previous.version ?? 1,
            stage: 'delivery',
            code,
            eligible: false,
            state: 'unknown',
            reason: 'claim-expired',
            cancelled,
            at: stamp
          };
          if (cancelAfterFence) decision.cancelAfterFence = true;
          else delete decision.cancelAfterFence;
          if (cancelled && !fenced) decision.preSendBlocked = true;
          else delete decision.preSendBlocked;
          const receipt = {
            state: 'unknown', reason: 'claim-expired',
            ...(cancelled ? { cancelled: true } : {}),
            ...(cancelAfterFence ? { cancelAfterFence: true } : {})
          };
          const written = run(`UPDATE events SET status = 'unknown', claimed_at = NULL,
            delivery_decision_code = ?, delivery_decision_json = ?, delivery_receipt = ?
            WHERE id = ? AND status = 'sending' AND claimed_at = ? AND attempts = ?`,
          code, JSON.stringify(decision), JSON.stringify(receipt),
          row.id, row.claimed_at, row.attempts);
          expired += Number(written?.changes) || 0;
        }
        return expired;
      });
    },

    getEvent(id) {
      const row = one('SELECT * FROM events WHERE id = ?', id);
      // 行不存在时返回 null（例如已被 prune 清理）：调用方不该为了"不存在"吃 TypeError。
      return row ? rowToEvent(row) : null;
    },

    countByStatus() {
      const rows = all('SELECT status, COUNT(*) AS n FROM events GROUP BY status');
      return Object.fromEntries(rows.map(row => [row.status, Number(row.n)]));
    },

    _handle: handle,
    _db: db
  };

  function rowToDeadline(row) {
    return {
      subscriptionId: row.subscription_id,
      sourceId: row.source_id,
      deadlineId: row.deadline_id,
      title: row.title ?? '',
      startAt: row.start_at,
      startLocal: row.start_local ?? '',
      timezone: row.timezone ?? '',
      status: row.status,
      firstSeenAt: row.first_seen_at,
      updatedAt: row.updated_at
    };
  }

  function rowToRun(row) {
    if (!row) return null;
    return {
      id: row.id,
      subscriptionId: row.subscription_id,
      sourceId: row.source_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      result: row.result,
      httpStatus: row.http_status,
      bytes: row.bytes,
      durationMs: row.duration_ms,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      trigger: row.trigger,
      fetchId: row.fetch_id
    };
  }

  function rowToDeliverySnapshot(row) {
    if (!row) return null;
    const parse = value => (value ? (() => { try { return JSON.parse(value); } catch { return null; } })() : null);
    return {
      id: row.id,
      createdAt: row.created_at,
      chatKey: row.chat_key,
      kind: row.kind,
      state: row.state,
      reason: row.reason ?? null,
      messageIds: parse(row.message_ids_json) ?? [],
      eventIds: parse(row.event_ids_json) ?? [],
      subscriptionIds: parse(row.subscription_ids_json) ?? [],
      contentText: row.content_text ?? null,
      markdownSource: row.markdown_source ?? null,
      pageCount: row.page_count === null || row.page_count === undefined ? null : Number(row.page_count),
      pageRanges: parse(row.page_ranges_json),
      pageManifest: parse(row.page_manifest_json),
      linkText: row.link_text ?? null,
      overflowCount: Number(row.overflow_count ?? 0),
      renderVersion: row.render_version ?? null
    };
  }

  function rowToContentItem(row, { withData = false } = {}) {
    return {
      sourceId: row.source_id,
      key: row.item_key,
      subscriptionId: row.subscription_id,
      adapter: row.adapter,
      kind: row.kind,
      title: row.title,
      url: row.url,
      publishedAt: row.published_at,
      text: row.text,
      hash: row.content_hash,
      revision: Number(row.revision ?? 1),
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      updatedAt: row.updated_at,
      ...(withData ? { data: safeJson(row.data_json) } : {})
    };
  }

  /** Source 行统一投影：getSource / listSources / allSources 共用，避免健康字段分叉。 */
  function rowToSource(row) {
    if (!row) return null;
    return {
      id: row.id,
      subscriptionId: row.subscription_id,
      sourceIndex: row.source_index,
      adapter: row.adapter,
      url: row.url,
      etag: row.etag,
      lastModified: row.last_modified,
      lastOkAt: row.last_ok_at,
      anomalyState: row.anomaly_state,
      consecutiveFailures: row.consecutive_failures,
      failingSince: row.failing_since ?? null,
      healthState: row.health_state ?? null,
      quarantineReason: row.quarantine_reason ?? null,
      quarantineAt: row.quarantine_at ?? null,
      nextProbeAt: row.next_probe_at ?? null,
      probeAttempts: Number(row.probe_attempts) || 0,
      anomalyStreak: Number(row.anomaly_streak) || 0,
      anomalySince: row.anomaly_since ?? null,
      anomalyAlertedAt: row.anomaly_alerted_at ?? null,
      rebasePending: Number(row.rebase_pending) > 0,
      lastAttemptAt: row.last_attempt_at ?? null,
      lastAttemptResult: row.last_attempt_result ?? null,
      lastAttemptCode: row.last_attempt_code ?? null,
      lastSuccessSnapshotAt: row.last_success_snapshot_at ?? null,
      notModifiedCount: row.not_modified_count,
      fetchCount: row.fetch_count
    };
  }

  function rowToEvent(row) {
    const payload = JSON.parse(row.payload_json ?? '{}');
    const eventKinds = row.event_kinds
      ? (() => { try { return JSON.parse(row.event_kinds); } catch { return null; } })()
      : null;
    return {
      id: row.id,
      subscriptionId: row.subscription_id,
      sourceId: row.source_id,
      type: row.type,
      detectedAt: row.detected_at,
      title: row.title ?? '',
      url: row.url ?? '',
      payload,
      // WP1b 收尾：schema/eventKinds 独立列优先；历史行（NULL）回退 payload 内同名事实。
      schemaVersion: row.schema_version === null || row.schema_version === undefined
        ? (payload?.schemaVersion ?? null) : Number(row.schema_version),
      eventKinds: Array.isArray(eventKinds) ? eventKinds
        : (Array.isArray(payload?.eventKinds) ? payload.eventKinds : []),
      // Phase 2：生产者标记。NULL = Phase 2 之前写入的历史行，读取时走 legacy 兼容规则。
      producer: row.producer ?? null,
      // Phase 3：决策证据与模型权限。NULL = Phase 3 之前的历史行。
      decision: row.decision_json ? (() => { try { return JSON.parse(row.decision_json); } catch { return null; } })() : null,
      decisionCode: row.decision_code ?? null,
      // P0：delivery 阶段证据（发送前复核 + 实际 outcome），与 create 分开。
      deliveryDecision: row.delivery_decision_json
        ? (() => { try { return JSON.parse(row.delivery_decision_json); } catch { return null; } })() : null,
      deliveryDecisionCode: row.delivery_decision_code ?? null,
      // 自动重试预算：人工重发后从 1 重新计；attempts 保持事件级单调序号。
      retryAttempts: Math.max(0, Number(row.attempts ?? 0) - attemptBaseOfDecision(row.delivery_decision_json)),
      // P1：投递内容快照 id（receipt 里也有 snapshotId）。
      deliverySnapshotId: row.delivery_snapshot_id ?? null,
      // P0：事件 → 快照 / Run / 订阅 revision / 真实抓取；历史行为 NULL，不近似补造。
      snapshotId: row.snapshot_id ?? null,
      runId: row.run_id ?? null,
      subscriptionRevision: row.subscription_revision === null || row.subscription_revision === undefined
        ? null : Number(row.subscription_revision),
      fetchId: row.fetch_id ?? null,
      modelMode: row.model_mode ?? null,
      analysisDeadline: row.analysis_deadline ?? null,
      analysisAttempts: Number(row.analysis_attempts ?? 0),
      capabilityVersion: row.capability_version ?? null,
      // N2：创建时资格（1/0）；历史行为 NULL。
      eligible: row.eligible === null || row.eligible === undefined ? null : row.eligible === 1,
      fenceAt: row.fence_at ?? null,
      receiptLate: row.receipt_late ? (() => { try { return JSON.parse(row.receipt_late); } catch { return null; } })() : null,
      analysis: row.analysis ? (() => { try { return JSON.parse(row.analysis); } catch { return null; } })() : null,
      priority: row.priority,
      status: row.status,
      attempts: Number(row.attempts ?? 0),
      claimedAt: row.claimed_at ?? null,
      notify: row.notify ?? null,
      notifyVersion: row.notify_version ?? null,
      deliveryCancelled: row.delivery_cancelled === 1,
      deliveryReceipt: row.delivery_receipt ? JSON.parse(row.delivery_receipt) : null,
      retryAt: row.retry_at ?? null,
      notifiedAt: row.notified_at,
      traceId: row.trace_id
    };
  }

  function syncSources(definition) {
    const existing = all('SELECT * FROM sources WHERE subscription_id = ? ORDER BY source_index ASC', definition.id);
    definition.sources.forEach((source, index) => {
      const value = source.url ?? source.repo ?? String(source.appId ?? source.roomId ?? '');
      const fetchKey = sourceKeyOf(source);
      const contentKey = contentKeyOf(source);
      const slot = existing.find(row => row.source_index === index);
      if (slot) {
        // 同一槽位：换适配器或换目标都复用这一行（sources.id 由订阅 id + 下标决定，不能插入第二行）。
        // 语义变化时清掉旧状态与旧快照，避免拿不可比的块做 diff。
        // 不能只比 adapter/url：mediawiki 的目标在 api+page、同 URL 的 web-html 可能只改
        // selectors，url 都不变；必须比抓取身份（fetch_key）。
        const changed = slot.adapter !== source.adapter
          || String(slot.url ?? '') !== String(value ?? '')
          || String(slot.fetch_key ?? '') !== fetchKey;
        if (changed) {
          run(`UPDATE sources SET adapter = ?, url = ?, fetch_key = ?, content_key = ?, etag = NULL, last_modified = NULL,
            anomaly_state = NULL, last_ok_at = NULL, last_success_snapshot_at = NULL,
            last_attempt_at = NULL, last_attempt_result = NULL, last_attempt_code = NULL,
            consecutive_failures = 0, failing_since = NULL,
            not_modified_count = 0, fetch_count = 0, rebase_pending = 0 WHERE id = ?`,
          source.adapter, value, fetchKey, contentKey, slot.id);
          run('DELETE FROM snapshots WHERE source_id = ?', slot.id);
          // 换源后旧的订阅级失败/成功状态属于旧来源，不能继续用于健康与冷却判定。
          run('UPDATE subscriptions SET last_error = NULL, consecutive_failures = 0, last_success_at = NULL WHERE id = ?',
            definition.id);
        } else if (String(slot.content_key ?? '') !== contentKey) {
          run('UPDATE sources SET content_key = ? WHERE id = ?', contentKey, slot.id);
        }
        // 内容身份真的变了（换玩家/换页面）才清本地资料；limit 变化不清。
        if (slot.content_key && String(slot.content_key) !== contentKey) {
          run('DELETE FROM content_items WHERE source_id = ?', slot.id);
        }
        return;
      }
      run(`INSERT INTO sources (id, subscription_id, source_index, adapter, url, fetch_key, content_key, not_modified_count, fetch_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
      sourceId(definition.id, index), definition.id, index, source.adapter, value, fetchKey, contentKey);
    });
    for (const row of existing) {
      if (row.source_index >= definition.sources.length) {
        run('DELETE FROM sources WHERE id = ?', row.id);
        run('DELETE FROM content_items WHERE source_id = ?', row.id);
      }
    }
  }

  function pruneSnapshots(sourceId) {
    run(`DELETE FROM snapshots WHERE source_id = ? AND id NOT IN (
      SELECT id FROM snapshots WHERE source_id = ? ORDER BY taken_at DESC LIMIT ?)`,
    sourceId, sourceId, RETENTION.snapshotsPerSource);
  }

  /** 每个源最多保留 itemsPerSource 条本地资料（按最后可见时间），超出从最旧开始删。 */
  function pruneContentItems(sourceId) {
    run(`DELETE FROM content_items WHERE source_id = ? AND item_key NOT IN (
      SELECT item_key FROM content_items WHERE source_id = ? ORDER BY last_seen_at DESC, updated_at DESC LIMIT ?)`,
    sourceId, sourceId, RETENTION.itemsPerSource);
  }

  // P0：存量订阅补当前 revision 快照（幂等；已有则跳过）。历史 revision 不补造。
  api.backfillRevisions();
  if (pruneOnOpen) api.prune();
  return api;
}

export function sourceId(subscriptionId, index) {
  return `${subscriptionId}#${index}`;
}
