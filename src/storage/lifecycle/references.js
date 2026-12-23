// 跨领域引用检查（S5 重点）。
//
// 当前 Schema 只有两条真外键（chat_messages→chats、reminder_occurrences→reminders），
// 其余引用是「软引用」：靠业务代码维护。生命周期判断不能只看状态标签，必须能回答：
//   1) 目标还在不在（ACTIVE / MISSING）；
//   2) 目标是不是已经归档、还能不能恢复（RECOVERABLE）；
//   3) 这条数据是不是真的没人引用（ORPHAN_CANDIDATE）；
//   4) 无法自动判定的（UNDECIDABLE，例如 polymorphic subject、外部 artifact 路径）。
//
// 本模块只做**读取与判定**，不删除任何东西：删除条件在 service.js 里引用这里的结果。

import { prunableEvidenceType } from './retention.js';

export const REFERENCE_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',              // 引用有效，目标存在
  MISSING: 'MISSING',            // 引用缺失目标（悬空引用）
  RECOVERABLE: 'RECOVERABLE',    // 目标在归档/留档里，可恢复
  ORPHAN: 'ORPHAN_CANDIDATE',    // 没有任何引用指向它（清理候选，不直接等于可删）
  UNDECIDABLE: 'UNDECIDABLE',    // 无法自动判定（多态/外部路径/需要人工）
});

function tableExists(db, name) {
  return Boolean(db.prepare("select name from sqlite_master where type='table' and name = ?").get(String(name)));
}

function safeCount(db, sql, params = []) {
  try { return Number(db.prepare(sql).get(...params)?.c ?? 0); } catch { return null; }
}

/**
 * 引用检查清单。每项声明「谁引用谁」以及两侧的判定 SQL。
 * 结果统一是 { id, kind, status, sources, targets, detail }。
 */
export const REFERENCE_CHECKS = Object.freeze([
  {
    id: 'session→prompt-snapshot',
    kind: 'fk-soft',
    from: 'sessions.prompt_snapshot_id',
    to: 'prompt_snapshots.snapshot_id',
    run(db) {
      if (!tableExists(db, 'sessions') || !tableExists(db, 'prompt_snapshots')) return null;
      return {
        referenced: safeCount(db, "select count(*) as c from sessions where prompt_snapshot_id is not null and prompt_snapshot_id <> ''"),
        dangling: safeCount(db, `select count(*) as c from sessions s where s.prompt_snapshot_id is not null and s.prompt_snapshot_id <> ''
          and not exists (select 1 from prompt_snapshots p where p.snapshot_id = s.prompt_snapshot_id)`),
      };
    },
  },
  {
    id: 'prompt-snapshot→session',
    kind: 'fk-soft',
    from: 'prompt_snapshots.session_id',
    to: 'sessions.session_id',
    run(db) {
      if (!tableExists(db, 'sessions') || !tableExists(db, 'prompt_snapshots')) return null;
      return {
        linked: safeCount(db, "select count(*) as c from prompt_snapshots where state = 'linked'"),
        linkedButSessionMissing: safeCount(db, `select count(*) as c from prompt_snapshots p where p.state = 'linked'
          and not exists (select 1 from sessions s where s.session_id = p.session_id)`),
        pending: safeCount(db, "select count(*) as c from prompt_snapshots where state = 'pending'"),
        orphanTagged: safeCount(db, "select count(*) as c from prompt_snapshots where state = 'orphaned'"),
        orphanTaggedButReferenced: safeCount(db, `select count(*) as c from prompt_snapshots p where p.state = 'orphaned'
          and exists (select 1 from sessions s where s.prompt_snapshot_id = p.snapshot_id)`),
      };
    },
  },
  {
    id: 'session→chat',
    kind: 'fk-soft',
    from: 'sessions.chat_key',
    to: 'chats.chat_key',
    run(db) {
      if (!tableExists(db, 'sessions') || !tableExists(db, 'chats')) return null;
      return {
        sessionsWithChat: safeCount(db, "select count(*) as c from sessions s where exists (select 1 from chats c where c.chat_key = s.chat_key)"),
        sessionsWithoutChat: safeCount(db, "select count(*) as c from sessions s where not exists (select 1 from chats c where c.chat_key = s.chat_key)"),
      };
    },
  },
  {
    id: 'session-protection→session',
    kind: 'fk-soft',
    from: 'session_protection.session_id',
    to: 'sessions.session_id',
    run(db) {
      if (!tableExists(db, 'sessions') || !tableExists(db, 'session_protection')) return null;
      return {
        rows: safeCount(db, 'select count(*) as c from session_protection'),
        orphaned: safeCount(db, `select count(*) as c from session_protection sp
          where not exists (select 1 from sessions s where s.session_id = sp.session_id)`),
        expired: safeCount(db, 'select count(*) as c from session_protection where expires_at is not null and expires_at < ?', [Date.now()]),
      };
    },
  },
  {
    id: 'prompt-snapshot→config-revision',
    kind: 'fk-soft',
    from: 'prompt_snapshots.config_revision',
    to: 'config_revisions.rev_id',
    run(db) {
      if (!tableExists(db, 'prompt_snapshots') || !tableExists(db, 'config_revisions')) return null;
      return {
        snapshotsWithRevision: safeCount(db, "select count(*) as c from prompt_snapshots where config_revision is not null and config_revision <> ''"),
        dangling: safeCount(db, `select count(*) as c from prompt_snapshots p where p.config_revision is not null and p.config_revision <> ''
          and p.config_state = 'verified' and not exists (select 1 from config_revisions r where r.rev_id = p.config_revision)`),
      };
    },
  },
  {
    id: 'reminder-occurrence→reminder',
    kind: 'fk-hard',
    from: 'reminder_occurrences.reminder_id',
    to: 'reminders.id',
    run(db) {
      const tables = ['reminder_occurrences', 'reminder_occurrences_v2'].filter(name => tableExists(db, name));
      if (!tables.length || !tableExists(db, 'reminders')) return null;
      let rows = 0, orphaned = 0, active = 0;
      for (const table of tables) {
        rows += safeCount(db, `select count(*) as c from ${table}`) ?? 0;
        orphaned += safeCount(db, `select count(*) as c from ${table} t where not exists (select 1 from reminders r where r.id = t.reminder_id)`) ?? 0;
        active += safeCount(db, `select count(*) as c from ${table} t where not exists (select 1 from reminders r where r.id = t.reminder_id)`) ?? 0;
      }
      return { tables, rows, orphaned, active };
    },
  },
  {
    id: 'delivery-attempt→subject',
    kind: 'polymorphic',
    from: 'delivery_attempts.subject_id',
    to: 'reminders.id | tasks.task_id | artifact',
    run(db) {
      if (!tableExists(db, 'delivery_attempts')) return null;
      const total = safeCount(db, 'select count(*) as c from delivery_attempts') ?? 0;
      const reminderOrphans = tableExists(db, 'reminders')
        ? (safeCount(db, `select count(*) as c from delivery_attempts d where d.subject_kind = 'reminder'
            and not exists (select 1 from reminders r where r.id = d.subject_id)`) ?? 0)
        : null;
      const taskOrphans = tableExists(db, 'tasks')
        ? (safeCount(db, `select count(*) as c from delivery_attempts d where d.subject_kind = 'task_notification'
            and not exists (select 1 from tasks t where t.task_id = d.subject_id)`) ?? 0)
        : null;
      // artifact / trigger 是外部或过程性主体：无法用 SQL 判定，显式标为不可自动判定。
      const undecidable = safeCount(db, "select count(*) as c from delivery_attempts where subject_kind in ('artifact','trigger')") ?? 0;
      return { total, reminderOrphans, taskOrphans, undecidable };
    },
  },
  {
    id: 'memory-impression→member',
    kind: 'fk-soft',
    from: 'memory_impressions(chat_key, member_key)',
    to: 'memory_members(chat_key, member_key)',
    run(db) {
      if (!tableExists(db, 'memory_members') || !tableExists(db, 'memory_impressions')) return null;
      return {
        impressions: safeCount(db, 'select count(*) as c from memory_impressions') ?? 0,
        orphaned: safeCount(db, `select count(*) as c from memory_impressions i where not exists (
          select 1 from memory_members m where m.chat_key = i.chat_key and m.member_key = i.member_key)`) ?? 0,
      };
    },
  },
  // 认知证据的引用判定在 cognitionReferenceAudit 里（需要按证据类型区分
  // 「实体 id」与「内容 fingerprint」，不能只数行）。
]);

/** 执行全部可判定的引用检查（只读）。 */
export function checkReferences(db, { now = Date.now() } = {}) {
  const results = [];
  for (const check of REFERENCE_CHECKS) {
    let detail = null;
    try { detail = check.run(db, now); } catch (error) { detail = { error: String(error?.message ?? error) }; }
    if (detail === null) continue;
    results.push({ id: check.id, kind: check.kind, from: check.from, to: check.to, detail });
  }
  const cognition = cognitionReferenceAudit(db);
  if (cognition) results.push(cognition);
  return {
    checkedAt: now,
    results,
    summary: summarizeReferenceResults(results),
  };
}

/**
 * 认知证据的集合比对：索引里声明的引用目标，是否真的存在于同一文档的集合条目里。
 * 只对能自动判定的类型（evidenceIds / counterEvidenceIds / manifestEntries /
 * supersedesId / replacementId）做判定；外部 locator 归入 UNDECIDABLE。
 *
 * manifestEntries 的 `type` 决定它引用的是哪类记录，也就决定「缺失」该怎么解释。
 * 可退役类型只在 retention.js 声明一次（裁剪端与审计端共用），这里不再写死名单。
 * 缺失的 job 是「按策略退役」（retired），不是断链（missing）；只有 missing 进 errors，
 * 否则生命周期 dryRunSafe 会被历史噪声永久卡死。
 */
export function cognitionReferenceAudit(db, { limit = 20000 } = {}) {
  if (!tableExists(db, 'cognition_index')) return null;
  let rows;
  try {
    rows = db.prepare('select domain, collection, item_id, refs_json from cognition_index limit ?').all(limit);
  } catch { return null; }
  const ids = new Set();
  for (const row of rows) ids.add(`${row.domain}:${row.collection}:${row.item_id}`);
  const missing = [];
  const retired = [];
  let checked = 0;
  let undecidable = 0;
  let derivedEvidence = 0;
  const exists = (domain, collection, id) => ids.has(`${domain}:${collection}:${id}`)
    // 证据可以指向同一文档的其它集合：退让为「任何集合里有这个 id」。
    || rows.some(row => row.domain === domain && row.item_id === String(id));
  // 证据类型 → 是否可以用「实体 id」判定。
  // usage 的 id 是行内容的 fingerprint（见 src/bot/review/evidence.js），
  // 不是存储 id，因此不能靠索引比对，必须归为不可自动判定。
  const DERIVED_EVIDENCE_TYPES = new Set(['usage']);
  for (const row of rows) {
    let refs;
    try { refs = row.refs_json ? JSON.parse(row.refs_json) : null; } catch { refs = null; }
    if (!refs) continue;
    const demands = [];
    for (const key of ['evidenceIds', 'counterEvidenceIds', 'episodeIds', 'insightIds', 'supersedesId', 'replacementId']) {
      const value = refs[key];
      if (value === undefined || value === null) continue;
      for (const id of Array.isArray(value) ? value : [value]) demands.push({ key, id, derived: false });
    }
    for (const entry of Array.isArray(refs.manifestEntries) ? refs.manifestEntries : []) {
      if (!entry?.id) continue;
      demands.push({ key: 'manifest', id: entry.id, derived: DERIVED_EVIDENCE_TYPES.has(String(entry.type ?? '')), type: entry.type ?? null });
    }
    for (const demand of demands) {
      if (demand.derived) { derivedEvidence += 1; continue; }
      checked += 1;
      if (exists(row.domain, row.collection, demand.id)) continue;
      const record = { domain: row.domain, collection: row.collection, itemId: row.item_id, ref: demand.key, type: demand.type ?? null, target: demand.id };
      // 有保留期的出处类记录：缺失按历史退役处理，不阻断清理，也不掩盖内容证据的断链。
      if (prunableEvidenceType(demand.type)) retired.push(record);
      else missing.push(record);
    }
    if (refs.locator) undecidable += 1;
  }
  return {
    id: 'cognition-evidence→cognition-item',
    kind: 'fk-soft',
    from: 'cognition_index.refs_json',
    to: 'cognition_index(collection,item) / 外部资料',
    detail: {
      rows: rows.length,
      refsChecked: checked,
      derivedEvidence,
      missing: missing.length,
      missingSamples: missing.slice(0, 20),
      retired: retired.length,
      retiredSamples: retired.slice(0, 20),
      undecidableLocators: undecidable,
    },
  };
}

/**
 * 哪些计数键代表引用问题，以及严重级别。
 *
 * 刻意用白名单而不是 /orphan/ 之类的正则：
 * - `orphanTagged` / `undecidable` / `sessionsWithoutChat` 只是现状统计
 *   （Session 可以先于 Chat 存在）；
 * - `orphanTaggedButReferenced` 是**标签不一致**（warn）：数据本身安全，
 *   清理判定会按真实引用走，所以不应因此阻断生命周期执行；
 * - `dangling` / `orphaned` 是**错误**（error）：引用目标真的不存在，需要先修数据再清理；
 * - `linkedButSessionMissing` 只是状态标签滞后（warn）：快照没有 Session 引用，
 *   过期后可被生命周期清理，不再阻断其他清理项。
 */
const PROBLEM_KEYS = new Map([
  ['dangling', 'error'],
  ['linkedButSessionMissing', 'warn'],
  ['orphaned', 'error'],
  ['reminderOrphans', 'error'],
  ['taskOrphans', 'error'],
  ['tasksWithMissingBatch', 'error'],
  ['missing', 'error'],
  ['orphanTaggedButReferenced', 'warn'],
]);

/** 汇总：错误（阻断）与警告（提示）分开。`retired` 是有意保留的历史计数，不进入 problems。 */
export function summarizeReferenceResults(results) {
  const problems = [];
  for (const result of results) {
    const detail = result.detail ?? {};
    for (const [key, value] of Object.entries(detail)) {
      if (!PROBLEM_KEYS.has(key)) continue;
      const asNumber = typeof value === 'number' ? value : (Array.isArray(value) ? value.length : 0);
      if (asNumber > 0) problems.push({ check: result.id, key, count: asNumber, severity: PROBLEM_KEYS.get(key) });
    }
  }
  return {
    checks: results.length,
    problems,
    errors: problems.filter(item => item.severity === 'error'),
    warnings: problems.filter(item => item.severity === 'warn'),
  };
}
