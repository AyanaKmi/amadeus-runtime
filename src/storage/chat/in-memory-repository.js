// L4 public in-memory ChatRepository adapter for the migrated original ChatStore.
// Implements the repository contract used by src/bot/chat/store.js without
// SQLite or production data. Return shapes follow the formal SQLite
// ChatRepository so ChatStore can run unchanged against either backend.
function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function normalizeKey(chatKey) {
  const key = String(chatKey ?? '').trim();
  if (!key) throw new Error('INVALID: chatKey');
  return key;
}

function normalizeIds(ids) {
  return (Array.isArray(ids) ? ids : [ids])
    .map(Number)
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

function chatKindOf(chatKey) {
  const value = String(chatKey ?? '');
  if (value.startsWith('group:')) return 'group';
  if (value.startsWith('private:')) return 'private';
  return 'other';
}

const READ_RULE_STATUSES = new Set(['active', 'consumed', 'cancelled', 'expired']);
const READ_RULE_KINDS = new Set(['floor', 'range', 'next']);

function publicRule(rule) {
  return {
    ruleId: rule.ruleId,
    chatKey: rule.chatKey,
    kind: rule.kind,
    payload: clone(rule.payload),
    label: rule.label,
    createdBy: rule.createdBy,
    createdAt: rule.createdAt,
    expiresAt: rule.expiresAt,
    status: rule.status,
    revision: rule.revision,
  };
}

export class InMemoryChatRepository {
  constructor() {
    this.chats = new Map();
    this.outbound = new Map();
    this.readRules = new Map();
    this.maintenanceRuns = new Map();
    this.writeFailures = 0;
    this.lastError = null;
  }

  get backend() { return 'memory'; }

  #ensureState(chatKey, now = Date.now()) {
    const key = normalizeKey(chatKey);
    if (!this.chats.has(key)) {
      this.chats.set(key, {
        chatKey: key,
        nextLocalId: 1,
        messages: [],
        deletionWatermark: 0,
        deletedLocalIds: [],
        lastHumanActivity: null,
        updatedAt: now,
      });
    }
    return this.chats.get(key);
  }

  ensureChat(chatKey, { now = Date.now() } = {}) {
    const created = !this.chats.has(normalizeKey(chatKey));
    this.#ensureState(chatKey, now);
    return { created };
  }

  loadChat(chatKey) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return null;
    const chat = {
      chatKey: state.chatKey,
      nextLocalId: state.nextLocalId,
      messages: clone(state.messages),
    };
    if (state.lastHumanActivity) chat.lastHumanActivity = clone(state.lastHumanActivity);
    if (state.deletionWatermark) chat.deletionWatermark = state.deletionWatermark;
    if (state.deletedLocalIds?.length) chat.deletedLocalIds = clone(state.deletedLocalIds);
    return chat;
  }

  listChatKeys() {
    return [...this.chats.keys()].sort();
  }

  listUnreadChatKeys() {
    const keys = [];
    for (const [chatKey, state] of this.chats) {
      if (state.messages.some((m) => !m.read && !m.self)) keys.push(chatKey);
    }
    return keys.sort();
  }

  hasChat(chatKey) {
    return this.chats.has(normalizeKey(chatKey));
  }

  getChatState(chatKey) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return null;
    return {
      chatKey: state.chatKey,
      kind: chatKindOf(state.chatKey),
      nextLocalId: state.nextLocalId,
      lastHumanId: state.lastHumanActivity?.id ?? null,
      lastHumanAt: state.lastHumanActivity?.at ?? null,
      deletionWatermark: state.deletionWatermark,
      deletedLocalIds: clone(state.deletedLocalIds),
      updatedAt: state.updatedAt,
    };
  }

  appendMessage(chatKey, entry, {
    keepMax = 0, humanActivity = false, now = Date.now(), afterInsert = null, afterTrim = null,
  } = {}) {
    const key = normalizeKey(chatKey);
    const existed = this.chats.has(key);
    const state = this.#ensureState(key, now);
    const previous = {
      nextLocalId: state.nextLocalId,
      messages: state.messages,
      deletionWatermark: state.deletionWatermark,
      deletedLocalIds: state.deletedLocalIds,
      lastHumanActivity: state.lastHumanActivity,
      updatedAt: state.updatedAt,
    };
    try {
      const stored = clone(entry);
      stored.id = state.nextLocalId;
      state.nextLocalId += 1;
      state.messages = [...state.messages, stored];
      const human = Boolean(humanActivity) && !entry?.isPoke;
      if (human) state.lastHumanActivity = { id: stored.id, at: now };
      state.updatedAt = now;
      if (typeof afterInsert === 'function') {
        afterInsert({ chatKey: key, localId: stored.id, at: now });
      }
      const trimmed = [];
      const max = Math.max(0, Number(keepMax) || 0);
      if (max > 0 && state.messages.length > max) {
        const drop = state.messages.slice(0, state.messages.length - max);
        trimmed.push(...drop.map((m) => m.id));
        state.messages = state.messages.slice(-max);
        if (trimmed.length && typeof afterTrim === 'function') {
          afterTrim({ chatKey: key, localIds: trimmed });
        }
      }
      return {
        id: stored.id,
        nextLocalId: state.nextLocalId,
        trimmed,
        at: human ? now : null,
      };
    } catch (error) {
      if (!existed) this.chats.delete(key);
      else Object.assign(state, previous);
      throw error;
    }
  }

  syncNextLocalId(chatKey, minNext, { now = Date.now() } = {}) {
    // Match formal SQL: update only an existing chat row and report whether a
    // row was updated; never create a chat as a side effect of id syncing.
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return { updated: false };
    const next = Math.max(1, Number(minNext) || 1);
    state.nextLocalId = Math.max(state.nextLocalId, next);
    state.updatedAt = now;
    return { updated: true };
  }

  countMessages(chatKey) {
    return this.chats.get(normalizeKey(chatKey))?.messages.length ?? 0;
  }

  maxLocalId(chatKey) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state || !state.messages.length) return 0;
    return state.messages.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);
  }

  markAllUnreadRead(chatKey) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return 0;
    let changed = 0;
    for (const m of state.messages) {
      if (!m.self && !m.read) {
        m.read = true;
        changed += 1;
      }
    }
    return changed;
  }

  markReadByIds(chatKey, ids) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return 0;
    const set = new Set(normalizeIds(ids));
    if (!set.size) return 0;
    let changed = 0;
    for (const m of state.messages) {
      if (set.has(m.id) && !m.read) {
        m.read = true;
        changed += 1;
      }
    }
    return changed;
  }

  markUnreadByIds(chatKey, ids) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return 0;
    const set = new Set(normalizeIds(ids));
    if (!set.size) return 0;
    let changed = 0;
    for (const m of state.messages) {
      if (set.has(m.id) && m.read && !m.self) {
        m.read = false;
        changed += 1;
      }
    }
    return changed;
  }

  recallById(chatKey, id) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return { updated: 0 };
    const localId = Number(id);
    const m = state.messages.find((x) => x.id === localId);
    if (!m) return { updated: 0 };
    m.recalled = true;
    m.read = true;
    return { updated: 1 };
  }

  updateMessageContent(chatKey, id, { text = null, media = null } = {}) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return { updated: 0 };
    const localId = Number(id);
    const m = state.messages.find((x) => x.id === localId);
    if (!m || (text === null && media === null)) return { updated: 0 };
    if (text !== null) m.text = String(text);
    if (media !== null) m.media = clone(media);
    return { updated: 1 };
  }

  #applyDeletionState(state, nextState) {
    if (!nextState) return;
    state.deletionWatermark = Math.max(0, Number(nextState.watermark) || 0);
    state.deletedLocalIds = Array.isArray(nextState.deletedLocalIds)
      ? clone(nextState.deletedLocalIds)
      : [];
  }

  deleteMessages(chatKey, ids, { state: nextState = null, now = Date.now() } = {}) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return { deleted: 0 };
    const set = new Set(normalizeIds(ids));
    const before = state.messages.length;
    state.messages = state.messages.filter((m) => !set.has(m.id));
    this.#applyDeletionState(state, nextState);
    state.updatedAt = now;
    return { deleted: before - state.messages.length };
  }

  clearMessages(chatKey, { state: nextState = null, now = Date.now() } = {}) {
    const state = this.chats.get(normalizeKey(chatKey));
    if (!state) return { deleted: 0 };
    const deleted = state.messages.length;
    state.messages = [];
    this.#applyDeletionState(state, nextState);
    state.updatedAt = now;
    return { deleted };
  }

  recordOutbound({ chatKey, day, source = 'conversation', messages = 1, chars = 0, at = Date.now() } = {}) {
    const key = normalizeKey(chatKey);
    const dayKey = String(day ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) throw new Error('INVALID: day');
    const count = Math.max(0, Math.trunc(Number(messages) || 0));
    const charCount = Math.max(0, Math.trunc(Number(chars) || 0));
    if (!count && !charCount) return this.readOutbound({ chatKey: key, day: dayKey });
    const sourceKey = String(source || 'conversation').slice(0, 80);
    const ledgerKey = `${key}\u0000${dayKey}\u0000${sourceKey}`;
    const current = this.outbound.get(ledgerKey) || {
      chatKey: key, day: dayKey, source: sourceKey, messages: 0, chars: 0, updatedAt: 0,
    };
    current.messages += count;
    current.chars += charCount;
    current.updatedAt = Number(at) || Date.now();
    this.outbound.set(ledgerKey, current);
    return this.readOutbound({ chatKey: key, day: dayKey });
  }

  readOutbound({ chatKey, day } = {}) {
    const key = normalizeKey(chatKey);
    const dayKey = String(day ?? '');
    const rows = [];
    for (const [ledgerKey, row] of this.outbound) {
      if (ledgerKey.startsWith(`${key}\u0000${dayKey}\u0000`)) rows.push(clone(row));
    }
    rows.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
    const totals = rows.reduce((acc, row) => ({
      messages: acc.messages + row.messages,
      chars: acc.chars + row.chars,
    }), { messages: 0, chars: 0 });
    return {
      chatKey: key,
      day: dayKey,
      sources: rows.map((row) => ({
        source: row.source,
        messages: row.messages,
        chars: row.chars,
        updatedAt: row.updatedAt,
      })),
      totals,
    };
  }

  #rules(chatKey, create = false) {
    const key = normalizeKey(chatKey);
    if (!this.readRules.has(key)) {
      if (!create) return [];
      this.readRules.set(key, []);
    }
    return this.readRules.get(key);
  }

  insertReadRule({
    ruleId, chatKey, kind, payload, label = null, createdBy = '', createdAt = Date.now(), expiresAt = null,
  }) {
    const key = normalizeKey(chatKey);
    const id = String(ruleId ?? '').trim();
    if (!id) throw new Error('INVALID: ruleId');
    if (!READ_RULE_KINDS.has(kind)) throw new Error('INVALID: kind');
    const rows = this.#rules(key, true);
    if (rows.some((rule) => rule.ruleId === id)) throw new Error('CONFLICT: ruleId');
    const now = Number(createdAt) || Date.now();
    rows.push({
      ruleId: id,
      chatKey: key,
      kind,
      payload: clone(payload ?? {}),
      label: label == null ? null : String(label).slice(0, 80),
      createdBy: String(createdBy ?? '').slice(0, 64),
      createdAt: now,
      expiresAt: expiresAt == null ? null : Number(expiresAt),
      status: 'active',
      revision: 1,
      updatedAt: now,
    });
    return publicRule(rows[rows.length - 1]);
  }

  getReadRule(chatKey, ruleId) {
    const rule = this.#rules(chatKey).find((row) => row.ruleId === String(ruleId));
    return rule ? publicRule(rule) : null;
  }

  listReadRules(chatKey, { status = 'active' } = {}) {
    const rows = this.#rules(chatKey)
      .filter((rule) => status == null || rule.status === String(status))
      .sort((a, b) => (a.createdAt - b.createdAt));
    return rows.map(publicRule);
  }

  updateReadRuleStatus(chatKey, ruleId, status, { now = Date.now() } = {}) {
    if (!READ_RULE_STATUSES.has(status)) throw new Error('INVALID: status');
    const rule = this.#rules(chatKey).find((row) => row.ruleId === String(ruleId));
    if (!rule) return null;
    rule.status = status;
    rule.updatedAt = Number(now) || Date.now();
    return publicRule(rule);
  }

  clearReadRules(chatKey, { status = 'active', now = Date.now() } = {}) {
    const rows = this.#rules(chatKey);
    const updatedAt = Number(now) || Date.now();
    let cancelled = 0;
    for (const rule of rows) {
      if (rule.status === String(status)) {
        rule.status = 'cancelled';
        rule.updatedAt = updatedAt;
        cancelled += 1;
      }
    }
    return { cancelled };
  }

  deleteReadRules(chatKey) {
    const key = normalizeKey(chatKey);
    const rows = this.readRules.get(key) || [];
    this.readRules.delete(key);
    return { deleted: rows.length };
  }

  startMaintenanceRun({ id, task = 'chat-import', startedAt = Date.now(), cursor = null } = {}) {
    const runId = String(id ?? '');
    if (!runId) throw new Error('INVALID: id');
    if (this.maintenanceRuns.has(runId)) throw new Error(`CONFLICT: maintenance run ${runId}`);
    this.maintenanceRuns.set(runId, {
      id: runId,
      task: String(task ?? 'chat-import'),
      status: 'running',
      startedAt: Number(startedAt) || Date.now(),
      finishedAt: null,
      scanned: 0,
      changed: 0,
      cursor: clone(cursor ?? null),
      errorCode: null,
      dryRun: false,
    });
    return runId;
  }

  finishMaintenanceRun(id, {
    status = 'ok', finishedAt = Date.now(), scanned = null, changed = null, cursor = null, errorCode = null,
  } = {}) {
    const run = this.maintenanceRuns.get(String(id ?? ''));
    if (!run) return { updated: false };
    run.status = String(status);
    run.finishedAt = Number(finishedAt) || Date.now();
    if (scanned !== null && scanned !== undefined) run.scanned = Number(scanned) || 0;
    if (changed !== null && changed !== undefined) run.changed = Number(changed) || 0;
    if (cursor !== null && cursor !== undefined) run.cursor = clone(cursor);
    run.errorCode = errorCode == null ? null : String(errorCode);
    return { updated: true };
  }

  listMaintenanceRuns({ task = 'chat-import', limit = 20 } = {}) {
    const max = Math.max(1, Math.trunc(Number(limit) || 20));
    return [...this.maintenanceRuns.values()]
      .filter((run) => run.task === String(task))
      .sort((a, b) => b.startedAt - a.startedAt || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0))
      .slice(0, max)
      .map((run) => ({
        id: run.id,
        task: run.task,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        scanned: run.scanned,
        changed: run.changed,
        cursor: clone(run.cursor),
        errorCode: run.errorCode,
      }));
  }

  schemaVersion() { return 1; }

  stats() {
    let messages = 0;
    let payloadBytes = 0;
    for (const state of this.chats.values()) {
      messages += state.messages.length;
      for (const m of state.messages) {
        payloadBytes += String(m.text ?? '').length;
        for (const field of ['media', 'reply', 'replyMeta', 'extra']) {
          if (m[field] !== undefined) payloadBytes += JSON.stringify(m[field]).length;
        }
      }
    }
    return { chats: this.chats.size, messages, payloadBytes };
  }
}
