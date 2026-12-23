// L4 public in-memory SessionRepository adapter for the migrated original SessionRegistry.
// Implements the repository contract used by src/bot/chat/sessions.js, including the
// terminal-state write guard, reopen semantics, keyset summary pagination and result
// shapes matching the formal SQLite SessionRepository. No SQLite or production data is touched.
import { matchesSummaryRow } from './summary-filter.js';

const ACTIVE_STATUSES = new Set(['running', 'waiting']);
const TERMINAL_STATUSES = new Set(['done', 'partial', 'noreply', 'error', 'aborted', 'sent', 'cancelled', 'discarded']);

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function statusClassOf(status) {
  const value = String(status ?? '');
  if (ACTIVE_STATUSES.has(value)) return 'active';
  if (TERMINAL_STATUSES.has(value)) return 'terminal';
  return 'unknown';
}

function summaryOf(s) {
  return {
    id: s.id,
    chatKey: s.chatKey,
    startedAt: s.startedAt,
    endedAt: s.endedAt ?? null,
    status: s.status,
    abortedOnBoot: s.abortedOnBoot === true,
    abortReason: s.abortReason ?? '',
    waitUntil: s.waitUntil ?? null,
    activity: s.activity ?? '',
    webSearchCount: s.webSearchCount ?? 0,
    outcome: s.outcome ?? null,
    usage: s.usage ?? null,
    model: s.model ?? '',
    trigger: s.triggerSummary ?? '',
    promptChars: s.promptChars ?? 0,
    rounds: s.rounds ?? 0,
    promptSnapshotId: s.promptSnapshotRef?.snapshotId ?? null,
    promptSnapshotStatus: s.promptSnapshotStatus ?? null,
    compacted: s.compacted === true,
    updatedAt: s.endedAt ?? s.startedAt ?? 0,
    statusClass: statusClassOf(s.status)
  };
}

export class InMemorySessionRepository {
  constructor() {
    this.sessions = new Map();
    this.protected = new Map();
    this.writeFailures = 0;
    this.lastError = null;
  }

  get backend() { return 'memory'; }

  recoverInterrupted({ windowDays = 3, reason = 'boot-recovery' } = {}) {
    return { recovered: [], recoveredCount: 0, remainingActive: 0, windowDays, reason };
  }

  insertSession(session) {
    if (!session?.id) throw new Error('INVALID: session.id');
    const id = String(session.id);
    if (this.sessions.has(id)) throw new Error(`session already exists: ${id}`);
    this.sessions.set(id, clone(session));
    return { inserted: true, sessionId: id, backend: this.backend };
  }

  updateSession(session, { reopen = false } = {}) {
    const id = String(session?.id ?? '');
    const existing = this.sessions.get(id);
    if (!existing) return { updated: false, stale: true, reason: 'missing', sessionId: id };
    if (!reopen && existing.endedAt != null) {
      return {
        updated: false,
        stale: true,
        reason: 'terminal',
        sessionId: id,
        storedStatus: existing.status
      };
    }
    this.sessions.set(id, clone(session));
    return { updated: true, sessionId: id };
  }

  finishSession(session, options = {}) {
    const now = options.now ?? Date.now();
    const endedAt = Number(session?.endedAt) || now;
    const result = this.updateSession({ ...session, endedAt }, options);
    if (result.updated) return result;
    return { ...result, alreadyTerminal: result.reason === 'terminal' };
  }

  reopenSession(session, { now = Date.now() } = {}) {
    const next = clone(session);
    if (next && next.startedAt == null) next.startedAt = now;
    return this.updateSession(next, { reopen: true });
  }

  getSession(id) {
    const row = this.sessions.get(String(id));
    return row ? clone(row) : null;
  }

  getSessionRaw(id) {
    const row = this.sessions.get(String(id));
    return row ? clone(row) : null;
  }

  chatKeyOf(id) {
    return this.sessions.get(String(id))?.chatKey ?? null;
  }

  exists(id) {
    return this.sessions.has(String(id));
  }

  deleteSession(id, { now = Date.now() } = {}) {
    const key = String(id);
    if (!this.sessions.delete(key)) return { deleted: false };
    return { deleted: true, at: now, promptSnapshotId: null };
  }

  deleteSessions(ids, { now = Date.now() } = {}) {
    let deleted = 0;
    for (const id of ids || []) {
      if (this.deleteSession(id, { now }).deleted) deleted += 1;
    }
    return { deleted };
  }

  clearFinished({ keepIds = [] } = {}) {
    const keep = new Set((keepIds || []).map(String));
    const deletedIds = [];
    for (const [id, s] of this.sessions) {
      if (ACTIVE_STATUSES.has(String(s.status)) || keep.has(id)) continue;
      this.sessions.delete(id);
      deletedIds.push(id);
    }
    return { deleted: deletedIds.length, deletedIds, snapshotIds: [] };
  }

  listSummaries({ limit = 100 } = {}) {
    const n = Math.max(1, Math.min(1048576, Math.round(Number(limit) || 100)));
    const rows = [...this.sessions.values()].map(summaryOf);
    rows.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)
      || (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0));
    return rows.slice(0, n);
  }

  listSummariesPage({ limit = 200, before = null, filter = null } = {}) {
    const n = Math.max(1, Math.min(1048576, Math.round(Number(limit) || 200)));
    const rows = [...this.sessions.values()].map(summaryOf);
    const order = (a, b) => (b.startedAt || 0) - (a.startedAt || 0)
      || (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0);
    rows.sort(order);
    let out = rows.filter((row) => matchesSummaryRow(row, filter));
    if (before && typeof before === 'object') {
      out = out.filter((row) => {
        const cmp = (row.startedAt || 0) - (before.startedAt || 0);
        if (cmp !== 0) return cmp < 0;
        return String(row.id) < String(before.id);
      });
    }
    return out.slice(0, n);
  }

  countSummaries({ todayStart = 0, selfKey = '', filter = null } = {}) {
    const rows = [...this.sessions.values()].map(summaryOf);
    const counts = { total: 0, group: 0, private: 0, today: 0, running: 0, filtered: 0 };
    for (const row of rows) {
      counts.total += 1;
      const key = String(row.chatKey || '');
      if (key.startsWith('group:')) counts.group += 1;
      else if (key.startsWith('private:')) counts.private += 1;
      const at = Number(row.endedAt ?? row.startedAt) || 0;
      if (at >= todayStart && !(key.startsWith('private:') && key !== selfKey)) counts.today += 1;
      if (ACTIVE_STATUSES.has(String(row.status))) counts.running += 1;
      if (matchesSummaryRow(row, filter)) counts.filtered += 1;
    }
    return counts;
  }

  listSessionsByChat(chatKey) {
    return [...this.sessions.values()]
      .filter((s) => s.chatKey === chatKey)
      .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
      .map((s) => ({ sessionId: s.id, status: s.status }));
  }

  recentDeliveredInChat(chatKey, since, before, limit = 8) {
    const low = Number(since) || 0;
    const high = before == null ? Infinity : (Number(before) || 0);
    return [...this.sessions.values()]
      .filter((s) => s.chatKey === chatKey
        && ['done', 'partial'].includes(String(s.status))
        && (Number(s.startedAt) || 0) >= low
        && (Number(s.startedAt) || 0) < high)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)
        || (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0))
      .slice(0, Math.max(0, Number(limit) || 8))
      .map(summaryOf);
  }

  listSessionIds() {
    return [...this.sessions.values()]
      .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
      .map((s) => s.id);
  }

  count() {
    return this.sessions.size;
  }

  statusDistribution() {
    const out = {};
    for (const s of this.sessions.values()) {
      const status = String(s.status);
      out[status] = (out[status] || 0) + 1;
    }
    return out;
  }

  applyRetention({ activeIds = [] } = {}) {
    return {
      removed: 0,
      compacted: 0,
      kept: this.sessions.size,
      bytes: 0,
      protected: activeIds.length
    };
  }

  pruneByKeepFiles({ keepFiles = 0, activeIds = [], protectDays = 0, now = Date.now() } = {}) {
    const limit = Math.max(0, Number(keepFiles) || 0);
    if (!limit) return { removed: 0 };
    const rows = [...this.sessions.values()]
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    if (rows.length <= limit) return { removed: 0 };
    const active = new Set((activeIds || []).map(String));
    const protectedIds = this.protectedIds({ now });
    const cutoff = protectDays > 0 ? now - protectDays * 86400000 : 0;
    const remove = rows.slice(limit)
      .filter((row) => !active.has(row.id)
        && !protectedIds.has(row.id)
        && !(cutoff > 0 && (Number(row.startedAt) || 0) >= cutoff))
      .map((row) => row.id);
    for (const id of remove) this.sessions.delete(id);
    return { removed: remove.length, ...(remove.length ? { removedIds: remove } : {}) };
  }

  setProtected(id, protect = true, reason = '', { now = Date.now(), expiresAt = null } = {}) {
    const key = String(id || '').trim();
    if (!key) return false;
    if (!protect) {
      this.protected.delete(key);
      return false;
    }
    this.protected.set(key, {
      reason: String(reason ?? '').slice(0, 200),
      at: now,
      expiresAt: expiresAt == null ? null : Number(expiresAt)
    });
    return true;
  }

  listProtected() {
    const out = {};
    for (const [id, row] of this.protected) out[id] = { reason: row.reason, at: row.at, expiresAt: row.expiresAt };
    return out;
  }

  protectedIds({ now = Date.now() } = {}) {
    const ids = new Set();
    for (const [id, row] of this.protected) {
      if (row.expiresAt == null || row.expiresAt > now) ids.add(id);
    }
    return ids;
  }
}
