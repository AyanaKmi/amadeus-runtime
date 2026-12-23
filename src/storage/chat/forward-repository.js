// 合并转发记录仓储（SQLite，与 ChatStore 同库）。
//
// 职责：
// - 预登记 / 幂等：同一 (chat_key, mid) 只有一行；
// - 快照持久化：规范化 JSON 的 gzip + hash；
// - 失败记录：保留 resid 与错误码，供后续重试；
// - 删除传播：tombstone 后清空快照/摘要/搜索文本，并拒绝再次回源。
//
// 事实所有权：快照与摘要在这里，聊天原文仍在 chat_messages。纯存储层：
// 不做网络请求、不调用模型,也不决定隐私（调用方传入已过滤的节点）。

import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const SUMMARY_SKIPPED = 'skipped';

function sha256(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex');
}

/** summary_json.topics → 字符串数组（坏数据/缺字段一律空）。 */
function topicsOf(summaryJson) {
  try {
    const parsed = typeof summaryJson === 'string' ? JSON.parse(summaryJson) : summaryJson;
    return (Array.isArray(parsed?.topics) ? parsed.topics : []).map((t) => String(t ?? '').trim()).filter(Boolean);
  } catch { return []; }
}

export class ForwardRepository {
  constructor(db, { now = () => Date.now() } = {}) {
    this.db = db;
    this.now = now;
  }

  /** 预登记：远程请求之前先落一行，进程崩溃后可恢复。 */
  upsertPending({ chatKey, mid, resid = null, forwarderName = null } = {}) {
    const now = this.now();
    this.db.prepare(`
      insert into forward_records(chat_key, mid, resid, forwarder_name, fetch_status, snapshot_status, created_at, updated_at)
      values(?, ?, ?, ?, 'pending', 'none', ?, ?)
      on conflict(chat_key, mid) do update set
        resid = coalesce(excluded.resid, forward_records.resid),
        forwarder_name = coalesce(excluded.forwarder_name, forward_records.forwarder_name),
        updated_at = excluded.updated_at
      where forward_records.deleted_at is null
    `).run(String(chatKey), Number(mid), resid == null ? null : String(resid), forwarderName == null ? null : String(forwarderName), now, now);
    return this.get(chatKey, mid);
  }

  get(chatKey, mid) {
    const row = this.db.prepare('select * from forward_records where chat_key = ? and mid = ?')
      .get(String(chatKey), Number(mid));
    return row ?? null;
  }

  /** 批量读取（Prompt 卡片用）：只返回未删除记录。 */
  getMany(chatKey, mids = []) {
    const ids = [...new Set((Array.isArray(mids) ? mids : []).map(Number).filter(Number.isSafeInteger))];
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    return this.db.prepare(`
      select chat_key, mid, fetch_status, snapshot_status, identity_state, identity_matched, identity_checked,
             source_node_total, snapshot_node_count, content_complete, summary_status, summary_text, summary_json,
             deleted_at
      from forward_records
      where chat_key = ? and mid in (${placeholders})
    `).all(String(chatKey), ...ids).filter((row) => row.deleted_at == null);
  }

  /** 读取并解压快照；没有可读快照时返回 null。 */
  getSnapshot(chatKey, mid) {
    const record = this.get(chatKey, mid);
    if (!record || record.deleted_at != null || !record.snapshot_gzip) return null;
    let snapshot = null;
    try {
      snapshot = JSON.parse(gunzipSync(Buffer.from(record.snapshot_gzip)).toString('utf8'));
    } catch {
      return null;
    }
    if (!snapshot || !Array.isArray(snapshot.nodes)) return null;
    return { record, snapshot };
  }

  /**
   * 保存快照。`built` 为 buildForwardSnapshot 的返回值。
   * 已删除的记录不会被写回（tombstone 优先于回源）。
   */
  saveSnapshot({ chatKey, mid, built, retried = false } = {}) {
    if (!built || !built.snapshot) throw new Error('saveSnapshot requires built snapshot');
    const now = this.now();
    const json = built.snapshotJson ?? JSON.stringify(built.snapshot);
    const hash = sha256(json);
    const gzip = gzipSync(Buffer.from(json, 'utf8'));
    const stats = built.stats ?? {};
    const identity = built.identity ?? { state: 'unknown', matched: 0, checked: 0 };
    const participants = JSON.stringify(built.participants ?? []);
    const result = this.db.prepare(`
      update forward_records set
        fetch_status = 'succeeded',
        fetch_attempt_count = fetch_attempt_count + 1,
        fetch_lease_until = null,
        fetch_error_code = null,
        snapshot_status = ?,
        snapshot_gzip = ?,
        snapshot_hash = ?,
        snapshot_schema_version = ?,
        source_node_total = ?,
        snapshot_node_count = ?,
        readable_node_count = ?,
        excluded_node_count = ?,
        truncated_node_count = ?,
        content_complete = ?,
        time_start = ?,
        time_end = ?,
        participant_stats_json = ?,
        identity_state = ?,
        identity_matched = ?,
        identity_checked = ?,
        search_text = ?,
        updated_at = ?
      where chat_key = ? and mid = ? and deleted_at is null
    `).run(
      String(stats.snapshotStatus ?? 'partial'),
      gzip,
      hash,
      Number(built.snapshot.schemaVersion) || 1,
      Number(stats.sourceNodeTotal) || 0,
      Number(stats.snapshotNodeCount) || 0,
      Number(stats.readableNodeCount) || 0,
      Number(stats.excludedNodeCount) || 0,
      Number(stats.truncatedNodeCount) || 0,
      stats.contentComplete ? 1 : 0,
      built.timeStart == null ? null : Number(built.timeStart),
      built.timeEnd == null ? null : Number(built.timeEnd),
      participants,
      String(identity.state ?? 'unknown'),
      Number(identity.matched) || 0,
      Number(identity.checked) || 0,
      built.searchText == null ? null : String(built.searchText),
      now,
      String(chatKey),
      Number(mid),
    );
    if (Number(result?.changes ?? 0) === 0) {
      if (retried) return this.get(chatKey, mid);
      // 预登记行不存在（例如旧数据直接 read_forward）：补一行再写一次。
      this.upsertPending({ chatKey, mid });
      return this.saveSnapshot({ chatKey, mid, built, retried: true });
    }
    return this.get(chatKey, mid);
  }

  markFailed({ chatKey, mid, errorCode = 'fetch-failed' } = {}) {
    const now = this.now();
    this.db.prepare(`
      update forward_records set
        fetch_status = 'failed',
        fetch_attempt_count = fetch_attempt_count + 1,
        fetch_lease_until = null,
        fetch_error_code = ?,
        summary_status = case when summary_status = 'done' then summary_status else 'skipped' end,
        updated_at = ?
      where chat_key = ? and mid = ? and deleted_at is null
    `).run(String(errorCode), now, String(chatKey), Number(mid));
    return this.get(chatKey, mid);
  }

  /** 删除传播：清空派生内容，保留 tombstone 供审计。幂等。 */
  tombstone(chatKey, mid) {
    const now = this.now();
    this.db.prepare(`
      update forward_records set
        deleted_at = coalesce(deleted_at, ?),
        snapshot_gzip = null,
        snapshot_hash = null,
        search_text = null,
        summary_json = null,
        summary_text = null,
        summary_status = ?,
        participant_stats_json = null,
        resid = null,
        updated_at = ?
      where chat_key = ? and mid = ?
    `).run(now, SUMMARY_SKIPPED, now, String(chatKey), Number(mid));
  }

  /** 整个会话删除时调用。 */
  tombstoneChat(chatKey) {
    const now = this.now();
    this.db.prepare(`
      update forward_records set
        deleted_at = coalesce(deleted_at, ?),
        snapshot_gzip = null,
        snapshot_hash = null,
        search_text = null,
        summary_json = null,
        summary_text = null,
        summary_status = ?,
        participant_stats_json = null,
        resid = null,
        updated_at = ?
      where chat_key = ?
    `).run(now, SUMMARY_SKIPPED, now, String(chatKey));
  }

  /** 过期租约回到 pending；进程崩溃后可重新领取。 */
  resetStaleSummaries(now = this.now()) {
    this.db.prepare(`
      update forward_records set
        summary_status = 'pending',
        summary_lease_until = null,
        summary_next_attempt_at = ?,
        updated_at = ?
      where summary_status = 'running' and summary_lease_until is not null and summary_lease_until < ?
    `).run(now, now, now);
  }

  /** 原子领取摘要任务。maxAttempts 含首次（默认 2 = 允许 1 次重试）。 */
  claimSummaries({ limit = 3, leaseMs = 120000, maxAttempts = 2, now = this.now() } = {}) {
    this.resetStaleSummaries(now);
    const rows = this.db.prepare(`
      select chat_key, mid from forward_records
      where summary_status = 'pending'
        and deleted_at is null
        and snapshot_gzip is not null
        and summary_attempt_count < ?
        and (summary_next_attempt_at is null or summary_next_attempt_at <= ?)
      order by created_at asc
      limit ?
    `).all(maxAttempts, now, Math.max(1, Number(limit) || 1));
    const claimed = [];
    for (const row of rows) {
      const result = this.db.prepare(`
        update forward_records set
          summary_status = 'running',
          summary_started_at = ?,
          summary_lease_until = ?,
          summary_attempt_count = summary_attempt_count + 1,
          updated_at = ?
        where chat_key = ? and mid = ? and summary_status = 'pending'
      `).run(now, now + Math.max(1000, Number(leaseMs) || 120000), now, row.chat_key, row.mid);
      if (Number(result?.changes ?? 0) > 0) claimed.push(this.get(row.chat_key, row.mid));
    }
    return claimed;
  }

  saveSummary({ chatKey, mid, summary, text, model = null, promptVersion = null, inputHash = null } = {}) {
    const now = this.now();
    this.db.prepare(`
      update forward_records set
        summary_status = 'done',
        summary_json = ?,
        summary_text = ?,
        summary_model = ?,
        summary_prompt_version = ?,
        summary_input_hash = ?,
        summary_error_code = null,
        summary_lease_until = null,
        summary_next_attempt_at = null,
        updated_at = ?
      where chat_key = ? and mid = ? and deleted_at is null
    `).run(JSON.stringify(summary ?? {}), text == null ? null : String(text), model == null ? null : String(model),
      promptVersion == null ? null : String(promptVersion), inputHash == null ? null : String(inputHash), now,
      String(chatKey), Number(mid));
    return this.get(chatKey, mid);
  }

  failSummary({ chatKey, mid, errorCode = 'summary-failed', retryAt = null, permanent = false } = {}) {
    const now = this.now();
    this.db.prepare(`
      update forward_records set
        summary_status = ?,
        summary_error_code = ?,
        summary_lease_until = null,
        summary_next_attempt_at = ?,
        updated_at = ?
      where chat_key = ? and mid = ? and deleted_at is null
    `).run(permanent ? 'failed' : 'pending', String(errorCode), retryAt == null ? null : Number(retryAt), now,
      String(chatKey), Number(mid));
    return this.get(chatKey, mid);
  }

  skipSummary({ chatKey, mid, reason = 'skipped' } = {}) {
    const now = this.now();
    this.db.prepare(`
      update forward_records set
        summary_status = 'skipped',
        summary_error_code = ?,
        summary_lease_until = null,
        updated_at = ?
      where chat_key = ? and mid = ? and deleted_at is null
    `).run(String(reason), now, String(chatKey), Number(mid));
    return this.get(chatKey, mid);
  }

  /** 今日实际发起的摘要尝试次数（含重试），用于每日额度。 */
  summaryCallsSince(since) {
    const row = this.db.prepare(`
      select coalesce(sum(summary_attempt_count), 0) as calls
      from forward_records
      where summary_started_at is not null and summary_started_at >= ?
    `).get(Number(since) || 0);
    return Number(row?.calls) || 0;
  }

  /** 过期抓取租约回到 pending（进程崩溃恢复）。 */
  resetStaleFetches(now = this.now()) {
    this.db.prepare(`
      update forward_records set
        fetch_status = 'pending',
        fetch_lease_until = null,
        updated_at = ?
      where fetch_status = 'running' and fetch_lease_until is not null and fetch_lease_until < ?
    `).run(now, now);
  }

  /** 领取“还没有快照”的转发，供后台补齐（Readiness 的兜底）。 */
  claimSnapshots({ limit = 1, leaseMs = 120000, now = this.now() } = {}) {
    this.resetStaleFetches(now);
    const rows = this.db.prepare(`
      select chat_key, mid, resid from forward_records
      where snapshot_gzip is null and fetch_status = 'pending' and deleted_at is null
      order by created_at asc limit ?
    `).all(Math.max(1, Number(limit) || 1));
    const claimed = [];
    for (const row of rows) {
      const result = this.db.prepare(`
        update forward_records set
          fetch_status = 'running',
          fetch_started_at = ?,
          fetch_lease_until = ?,
          updated_at = ?
        where chat_key = ? and mid = ? and fetch_status = 'pending'
      `).run(now, now + Math.max(1000, Number(leaseMs) || 120000), now, row.chat_key, row.mid);
      if (Number(result?.changes ?? 0) > 0) claimed.push(row);
    }
    return claimed;
  }

  /**
   * 检索转发记录（`search_messages kind=forward`）。
   * 范围固定：当前 chat_key、未删除（deleted_at is null）、且至少有一个可读来源
   * （search_text / summary_text / summary_json.topics 非空）。
   * 子串匹配（不做分词）：先按 LIKE 预过滤候选行再在 JS 里核对全部词，
   * 比整表扫 500 行省一半时间，且不引入 FTS（unicode61/trigram 都无法命中两字中文）。
   * @returns {Array<{mid,timeStart,summaryStatus,topics,snippet}>}
   */
  searchText(chatKey, query, { limit = 8, before = null, after = null, now = this.now() } = {}) {
    const tokens = (Array.isArray(query) ? query : [query])
      .map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean).slice(0, 6);
    if (!tokens.length) return [];
    const like = (token) => `%${String(token).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const clauses = [];
    const params = [String(chatKey)];
    for (const token of tokens) {
      clauses.push("(search_text like ? escape '\\' or summary_text like ? escape '\\' or summary_json like ? escape '\\')");
      params.push(like(token), like(token), like(token));
    }
    const rows = this.db.prepare(`
      select id, mid, search_text, summary_text, summary_json, summary_status, time_start, time_end
      from forward_records
      where chat_key = ?
        and deleted_at is null
        and (search_text is not null or summary_text is not null or summary_json is not null)
        and ${clauses.join(' and ')}
      order by coalesce(time_end, time_start, updated_at) desc
      limit 500
    `).all(...params);
    const hits = [];
    const lowerBound = Number.isFinite(Number(before)) && before !== null ? Number(before) : null;
    const upperBound = Number.isFinite(Number(after)) && after !== null ? Number(after) : null;
    for (const row of rows) {
      const ts = Number(row.time_end ?? row.time_start) || 0;
      if (lowerBound !== null && ts >= lowerBound) continue;
      if (upperBound !== null && ts <= upperBound) continue;
      const topics = topicsOf(row.summary_json);
      const haystack = [row.summary_text, topics.join(' '), row.search_text]
        .filter((part) => part != null && String(part) !== '').join('\n');
      const lower = haystack.toLowerCase();
      const matched = tokens.filter((token) => lower.includes(token));
      if (matched.length !== tokens.length) continue;
      const at = lower.indexOf(matched[0]);
      const start = Math.max(0, at - 40);
      const end = Math.min(haystack.length, at + Math.max(60, matched[0].length + 40));
      hits.push({
        mid: Number(row.mid),
        timeStart: row.time_start == null ? null : Number(row.time_start),
        summaryStatus: row.summary_status,
        topics: topics.slice(0, 4),
        snippet: `${start > 0 ? '…' : ''}${haystack.slice(start, end).replace(/\s+/g, ' ')}${end < haystack.length ? '…' : ''}`,
      });
      if (hits.length >= Math.max(1, Number(limit) || 8)) break;
    }
    return hits;
  }

  /** 记录里参与检索的摘要主题（摘要缺失时为空）。 */
  topicsOf(chatKey, mid) {
    const row = this.db.prepare('select summary_json from forward_records where chat_key = ? and mid = ? and deleted_at is null')
      .get(String(chatKey), Number(mid));
    return topicsOf(row?.summary_json);
  }

  /** 超过保留期的已删除记录物理清理（tombstone 只保留审计，不保留内容）。 */
  purgeDeleted(chatKey, { before = null } = {}) {
    const cutoff = before == null ? this.now() : Number(before);
    const result = this.db.prepare('delete from forward_records where chat_key = ? and deleted_at is not null and deleted_at <= ?')
      .run(String(chatKey), cutoff);
    return Number(result?.changes ?? 0);
  }

  stats() {
    const row = this.db.prepare(`
      select count(*) as total,
             sum(case when deleted_at is null then 1 else 0 end) as active,
             sum(case when snapshot_gzip is not null and deleted_at is null then 1 else 0 end) as with_snapshot
      from forward_records
    `).get();
    return {
      total: Number(row?.total) || 0,
      active: Number(row?.active) || 0,
      withSnapshot: Number(row?.with_snapshot) || 0,
    };
  }
}
