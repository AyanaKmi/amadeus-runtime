// Public ChatStore formal SQLite integration + memory/SQLite contract parity.
// Uses only temporary directories, temporary SQLite files and synthetic data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicChatStore } from '../src/storage/chat/public-store.js';
import { ChatStore } from '../src/bot/chat/store.js';
import { InMemoryChatRepository } from '../src/storage/chat/in-memory-repository.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-chat-public-'));
const results = [];
async function check(name, fn) {
  await fn();
  results.push(name);
  console.log('PASS', name);
}

const T0 = Date.UTC(2026, 11, 22, 4, 0, 0);

function snapshotChat(store, chatKey) {
  const messages = store.recent(chatKey, { limit: 100, includeSelf: true }).map((m) => ({
    id: m.id, mid: m.mid, ts: m.ts, senderId: m.senderId, senderName: m.senderName,
    text: m.text, self: m.self, read: m.read, media: m.media, reply: m.reply,
  }));
  return {
    messages,
    unread: store.unreadCount(chatKey),
    human: store.getHumanActivity(chatKey),
    next: store.peekMaxLocalId(chatKey),
  };
}

function normalizeRule(rule) {
  return {
    ruleId: rule.ruleId,
    chatKey: rule.chatKey,
    kind: rule.kind,
    payload: rule.payload,
    label: rule.label,
    createdBy: rule.createdBy,
    createdAt: rule.createdAt,
    expiresAt: rule.expiresAt,
    status: rule.status,
    revision: rule.revision,
  };
}

function normalizeLedger(ledger) {
  return {
    chatKey: ledger.chatKey,
    day: ledger.day,
    sources: ledger.sources,
    totals: ledger.totals,
  };
}

function normalizeMaintenance(run) {
  return {
    task: run.task, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt,
    scanned: run.scanned, changed: run.changed, cursor: run.cursor, errorCode: run.errorCode,
  };
}

async function exerciseRepository(repo, label) {
  const chatKey = 'group:parity';
  const now = T0;
  assert.equal(repo.backend === 'sqlite' || repo.backend === 'memory', true, label);

  // No-op reads/writes on an unknown chat must not create a chat row/state.
  assert.equal(repo.hasChat('group:missing'), false);
  assert.deepEqual(repo.syncNextLocalId('group:missing', 10, { now }), { updated: false });
  assert.equal(repo.markAllUnreadRead('group:missing'), 0);
  assert.equal(repo.markReadByIds('group:missing', [1]), 0);
  assert.equal(repo.markUnreadByIds('group:missing', [1]), 0);
  assert.deepEqual(repo.recallById('group:missing', 1), { updated: 0 });
  assert.deepEqual(repo.updateMessageContent('group:missing', 1, { text: 'x' }), { updated: 0 });
  assert.deepEqual(repo.deleteMessages('group:missing', [1]), { deleted: 0 });
  assert.deepEqual(repo.clearMessages('group:missing'), { deleted: 0 });
  assert.equal(repo.hasChat('group:missing'), false);

  assert.deepEqual(repo.ensureChat(chatKey, { now }), { created: true });
  assert.deepEqual(repo.ensureChat(chatKey, { now }), { created: false });

  const first = repo.appendMessage(chatKey, {
    mid: 'p1', ts: T0 + 1, senderId: 'u1', senderName: 'A', text: 'first synthetic', self: false, read: false,
    reply: null, media: [], origin: 'conversation',
  }, { humanActivity: true, now: T0 + 1 });
  assert.deepEqual({ id: first.id, nextLocalId: first.nextLocalId, trimmed: first.trimmed, at: first.at },
    { id: 1, nextLocalId: 2, trimmed: [], at: T0 + 1 });
  const second = repo.appendMessage(chatKey, {
    mid: 'p2', ts: T0 + 2, senderId: 'u2', senderName: 'B', text: 'second synthetic', self: false, read: false,
    reply: null, media: [], origin: 'conversation',
  }, { humanActivity: true, now: T0 + 2 });
  assert.equal(second.id, 2);
  const third = repo.appendMessage(chatKey, {
    mid: 'p3', ts: T0 + 3, senderId: 'self', senderName: 'self', text: 'self synthetic', self: true, read: true,
    reply: null, media: [], origin: 'conversation',
  }, { humanActivity: false, now: T0 + 3 });
  assert.equal(third.id, 3);
  assert.equal(third.at, null);

  const state = repo.getChatState(chatKey);
  assert.equal(state.nextLocalId, 4);
  assert.equal(state.kind, 'group');
  assert.equal(state.lastHumanId, 2);
  assert.equal(state.lastHumanAt, T0 + 2);
  const loaded = repo.loadChat(chatKey);
  assert.equal(loaded.messages.length, 3);
  assert.equal(loaded.nextLocalId, 4);
  assert.deepEqual(loaded.lastHumanActivity, { id: 2, at: T0 + 2 });
  assert.equal(repo.countMessages(chatKey), 3);
  assert.equal(repo.maxLocalId(chatKey), 3);
  assert.deepEqual(repo.listChatKeys(), [chatKey]);
  assert.deepEqual(repo.listUnreadChatKeys(), [chatKey]);

  assert.equal(repo.markReadByIds(chatKey, [1]), 1);
  assert.equal(repo.markUnreadByIds(chatKey, [1]), 1);
  assert.equal(repo.markAllUnreadRead(chatKey), 2);
  assert.equal(repo.markUnreadByIds(chatKey, [3]), 0, 'self messages are not unread targets');
  assert.equal(repo.markUnreadByIds(chatKey, [2]), 1);
  assert.deepEqual(repo.listUnreadChatKeys(), [chatKey]);

  assert.deepEqual(repo.recallById(chatKey, 2), { updated: 1 });
  assert.equal(repo.loadChat(chatKey).messages[1].recalled, true);
  assert.deepEqual(repo.updateMessageContent(chatKey, 2, { text: 'edited synthetic', media: [{ kind: 'text' }] }), { updated: 1 });
  assert.equal(repo.loadChat(chatKey).messages[1].text, 'edited synthetic');
  assert.deepEqual(repo.recallById(chatKey, 999), { updated: 0 });

  // Read-rule contract uses soft cancellation, not physical deletion.
  const rule = repo.insertReadRule({
    ruleId: 'rule-1', chatKey, kind: 'floor', payload: { floorTs: T0 + 1 }, label: 'synthetic rule',
    createdBy: 'owner', createdAt: T0 + 4, expiresAt: T0 + 5000,
  });
  assert.equal(rule.status, 'active');
  assert.deepEqual(normalizeRule(repo.getReadRule(chatKey, 'rule-1')), normalizeRule(rule));
  assert.equal(repo.listReadRules(chatKey, { status: 'active' }).length, 1);
  assert.equal(repo.updateReadRuleStatus(chatKey, 'rule-1', 'consumed', { now: T0 + 5 }).status, 'consumed');
  assert.equal(repo.listReadRules(chatKey, { status: 'active' }).length, 0);
  assert.equal(repo.listReadRules(chatKey, { status: null }).length, 1);
  repo.insertReadRule({
    ruleId: 'rule-2', chatKey, kind: 'range', payload: { from: T0, to: T0 + 1 }, createdBy: 'owner', createdAt: T0 + 6,
  });
  assert.deepEqual(repo.clearReadRules(chatKey, { status: 'active', now: T0 + 7 }), { cancelled: 1 });
  assert.equal(repo.getReadRule(chatKey, 'rule-2').status, 'cancelled');
  assert.deepEqual(repo.deleteReadRules(chatKey), { deleted: 2 });
  assert.equal(repo.getReadRule(chatKey, 'rule-1'), null);

  // Outbound ledger aggregates by (chatKey, day, source) and reports totals.
  const ledger1 = repo.recordOutbound({ chatKey, day: '2026-12-22', source: 'conversation', messages: 1, chars: 5, at: T0 + 10 });
  assert.deepEqual(normalizeLedger(ledger1), {
    chatKey, day: '2026-12-22',
    sources: [{ source: 'conversation', messages: 1, chars: 5, updatedAt: T0 + 10 }],
    totals: { messages: 1, chars: 5 },
  });
  repo.recordOutbound({ chatKey, day: '2026-12-22', source: 'conversation', messages: 2, chars: 7, at: T0 + 11 });
  repo.recordOutbound({ chatKey, day: '2026-12-22', source: 'proactive', messages: 1, chars: 3, at: T0 + 12 });
  assert.deepEqual(normalizeLedger(repo.readOutbound({ chatKey, day: '2026-12-22' })), {
    chatKey, day: '2026-12-22',
    sources: [
      { source: 'conversation', messages: 3, chars: 12, updatedAt: T0 + 11 },
      { source: 'proactive', messages: 1, chars: 3, updatedAt: T0 + 12 },
    ],
    totals: { messages: 4, chars: 15 },
  });
  assert.deepEqual(repo.readOutbound({ chatKey, day: '2026-12-23' }), { chatKey, day: '2026-12-23', sources: [], totals: { messages: 0, chars: 0 } });
  assert.throws(() => repo.recordOutbound({ chatKey, day: 'bad-day', messages: 1, chars: 1 }));

  // Explicit deletion watermark / deleted ids round-trip through loadChat.
  assert.deepEqual(repo.deleteMessages(chatKey, [1], {
    state: { watermark: 1, deletedLocalIds: [1] }, now: T0 + 20,
  }), { deleted: 1 });
  const afterDelete = repo.loadChat(chatKey);
  assert.equal(afterDelete.messages.length, 2);
  assert.equal(afterDelete.deletionWatermark, 1);
  assert.deepEqual(afterDelete.deletedLocalIds, [1]);
  assert.deepEqual(repo.deleteMessages(chatKey, [999]), { deleted: 0 });

  // syncNextLocalId only moves forward and only updates existing chat rows.
  assert.deepEqual(repo.syncNextLocalId(chatKey, 3, { now: T0 + 21 }), { updated: true });
  assert.equal(repo.getChatState(chatKey).nextLocalId, 4);
  assert.deepEqual(repo.syncNextLocalId(chatKey, 10, { now: T0 + 22 }), { updated: true });
  assert.equal(repo.getChatState(chatKey).nextLocalId, 10);

  // Maintenance run metadata is a repository contract with matching shapes.
  repo.startMaintenanceRun({ id: `${label}-run-1`, task: 'chat-import', startedAt: T0 + 30, cursor: { page: 1 } });
  assert.deepEqual(repo.finishMaintenanceRun(`${label}-run-1`, {
    status: 'ok', finishedAt: T0 + 31, scanned: 4, changed: 2, cursor: { page: 2 }, errorCode: null,
  }), { updated: true });
  const runs = repo.listMaintenanceRuns({ task: 'chat-import', limit: 5 });
  assert.equal(runs.length, 1);
  assert.deepEqual(normalizeMaintenance(runs[0]), {
    task: 'chat-import', status: 'ok', startedAt: T0 + 30, finishedAt: T0 + 31,
    scanned: 4, changed: 2, cursor: { page: 2 }, errorCode: null,
  });
  assert.deepEqual(repo.finishMaintenanceRun('missing-run'), { updated: false });

  assert.deepEqual(repo.clearMessages(chatKey, { state: { watermark: 9, deletedLocalIds: [] }, now: T0 + 40 }), { deleted: 2 });
  const cleared = repo.loadChat(chatKey);
  assert.deepEqual(cleared.messages, []);
  assert.equal(cleared.deletionWatermark, 9);
  assert.equal(repo.hasChat(chatKey), true, 'clear keeps chat metadata row');
  assert.equal(repo.stats().messages, 0);

  // Trimming to keepMax drops the oldest messages and reports trimmed ids.
  const trimKey = 'private:trim';
  repo.appendMessage(trimKey, { mid: 't1', ts: T0, senderId: 'u', senderName: 'U', text: 'one', self: false, read: false }, { keepMax: 2, now: T0 });
  repo.appendMessage(trimKey, { mid: 't2', ts: T0 + 1, senderId: 'u', senderName: 'U', text: 'two', self: false, read: false }, { keepMax: 2, now: T0 + 1 });
  const trimmed = repo.appendMessage(trimKey, { mid: 't3', ts: T0 + 2, senderId: 'u', senderName: 'U', text: 'three', self: false, read: false }, { keepMax: 2, now: T0 + 2 });
  assert.deepEqual(trimmed.trimmed, [1]);
  assert.equal(repo.countMessages(trimKey), 2);
  assert.equal(repo.maxLocalId(trimKey), 3);
}

try {
  await check('1 public ChatStore defaults to isolated in-memory storage', () => {
    const handle = createPublicChatStore({ maxPerChat: 0, now: () => T0 });
    try {
      assert.equal(handle.backend, 'memory');
      assert.equal(handle.handle, null);
      assert.equal(handle.dbFile, null);
      assert.ok(handle.store instanceof ChatStore);
      assert.ok(handle.repository instanceof InMemoryChatRepository);
      const stopped = [];
      const custom = createPublicChatStore({ maxPerChat: 2, onRemove: (key, ids) => stopped.push([key, ids]) });
      assert.equal(custom.store.maxPerChat, 2);
      const key = 'group:memory-only';
      custom.store.appendIncoming(key, { mid: 'm1', ts: T0, senderId: 'u1', senderName: 'A', text: 'one' });
      custom.store.appendIncoming(key, { mid: 'm2', ts: T0 + 1, senderId: 'u1', senderName: 'A', text: 'two' });
      custom.store.appendIncoming(key, { mid: 'm3', ts: T0 + 2, senderId: 'u1', senderName: 'A', text: 'three' });
      assert.equal(custom.store.recent(key, { limit: 10 }).length, 2);
      const st = custom.status();
      assert.equal(st.backend, 'memory');
      assert.equal(st.closed, false);
      assert.equal(st.stats.messages, 2);
      custom.close();
      custom.close();
      assert.equal(custom.closed, true);
      assert.deepEqual(custom.status(), { backend: 'memory', closed: true });
    } finally {
      handle.close();
    }
  });

  await check('2 SQLite backend requires explicit path, never reads env DATA_DIR', () => {
    const envDir = path.join(tmpRoot, 'env-must-not-be-used');
    const previous = process.env.AMADEUS_DATA_DIR;
    process.env.AMADEUS_DATA_DIR = envDir;
    try {
      assert.throws(() => createPublicChatStore({ backend: 'sqlite' }), (error) => {
        assert.equal(error.code, 'CHAT_STORAGE_PATH_REQUIRED');
        assert.match(error.message, /explicit dataDir or file/);
        return true;
      });
      assert.equal(fs.existsSync(envDir), false, 'env data dir is never auto-created/read');
      assert.throws(() => createPublicChatStore({ backend: 'other' }), (error) => error.code === 'CHAT_STORAGE_INVALID_ARGUMENT');
      assert.throws(() => createPublicChatStore(null), (error) => error.code === 'CHAT_STORAGE_INVALID_ARGUMENT');
      assert.throws(() => createPublicChatStore({ backend: 'sqlite', file: 42 }), (error) => error.code === 'CHAT_STORAGE_INVALID_ARGUMENT');
    } finally {
      if (previous === undefined) delete process.env.AMADEUS_DATA_DIR;
      else process.env.AMADEUS_DATA_DIR = previous;
    }
  });

  await check('3 formal SQLite ChatStore writes, closes and restores after reopen', () => {
    const file = path.join(tmpRoot, 'explicit', 'amadeus.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const handle = createPublicChatStore({ backend: 'sqlite', file, maxPerChat: 0, now: () => T0 });
    const chatKey = 'private:reopen';
    let ledger;
    let ruleId;
    try {
      assert.equal(handle.backend, 'sqlite');
      assert.ok(handle.handle);
      assert.match(String(handle.dbFile), /amadeus\.db$/i);
      assert.equal(fs.existsSync(file), true);
      const status = handle.status();
      assert.equal(status.backend, 'sqlite');
      assert.equal(status.closed, false);
      assert.equal(status.backend, 'sqlite');
      assert.equal(typeof status.messages, 'number');
      assert.equal(status.chats, 0);
      assert.equal(status.schema?.chat, 1);

      const one = handle.store.appendIncoming(chatKey, {
        mid: 'r1', ts: T0, senderId: '20001', senderName: 'Alice', text: 'synthetic persisted message', directText: 'synthetic persisted message',
      });
      assert.equal(one.id, 1);
      const two = handle.store.appendIncoming(chatKey, {
        mid: 'r2', ts: T0 + 500, senderId: '20002', senderName: 'Bob', text: 'synthetic persisted second',
      });
      assert.equal(two.id, 2);
      handle.store.appendSelf(chatKey, { text: 'synthetic persisted reply', ts: T0 + 1000 });
      const dup = handle.store.appendIncoming(chatKey, { mid: 'r1', ts: T0, senderId: '20001', senderName: 'Alice', text: 'duplicate ignored' });
      assert.equal(dup.duplicate, true);
      assert.equal(dup.id, 1);
      assert.equal(handle.store.recent(chatKey, { limit: 10 }).length, 3);
      assert.equal(handle.store.unreadCount(chatKey), 2);

      const rule = handle.store.addReadRule({
        ruleId: 'persisted-rule', chatKey, kind: 'floor', payload: { floorTs: T0 }, label: 'synthetic',
        createdBy: 'owner', createdAt: T0, expiresAt: null,
      });
      ruleId = rule.ruleId;
      assert.equal(rule.status, 'active');
      ledger = handle.store.recordOutbound({ chatKey, source: 'conversation', messages: 2, chars: 9, at: T0 + 2 });
      assert.equal(ledger.totals.messages, 2);
      assert.equal(ledger.totals.chars, 9);
      handle.store.removeByLocalIds(chatKey, [1]);
      assert.equal(handle.store.recent(chatKey, { limit: 10 }).length, 2);
    } finally {
      handle.close();
    }
    assert.equal(handle.closed, true);
    assert.deepEqual(handle.status(), { backend: 'sqlite', closed: true });

    const reopened = createPublicChatStore({ backend: 'sqlite', file, maxPerChat: 0, now: () => T0 + 100 });
    try {
      assert.equal(reopened.backend, 'sqlite');
      const messages = reopened.store.recent(chatKey, { limit: 10, includeSelf: true });
      assert.equal(messages.length, 2);
      assert.deepEqual(messages.map((m) => m.text), ['synthetic persisted second', 'synthetic persisted reply']);
      assert.ok(messages.some((m) => m.text === 'synthetic persisted second'));
      assert.ok(messages.some((m) => m.text === 'synthetic persisted reply'));
      assert.equal(messages.some((m) => m.text === 'synthetic persisted message'), false, 'deleted message stays deleted after reopen');
      const rules = reopened.store.listReadRules(chatKey, { status: 'active' });
      assert.equal(rules.length, 1);
      assert.equal(rules[0].ruleId, ruleId);
      assert.equal(rules[0].kind, 'floor');
      const outbound = reopened.store.readOutbound({ chatKey, at: T0 + 2 });
      assert.equal(outbound.totals.messages, 2);
      const deletedState = reopened.repository.loadChat(chatKey);
      assert.deepEqual(deletedState.deletedLocalIds, [1]);
      assert.equal(reopened.repository.hasChat(chatKey), true);
    } finally {
      reopened.close();
    }
  });

  await check('4 SQLite dataDir opener creates and uses explicit temp directory only', () => {
    const dataDir = path.join(tmpRoot, 'data-dir');
    fs.mkdirSync(dataDir, { recursive: true });
    const handle = createPublicChatStore({ backend: 'sqlite', dataDir, now: () => T0 });
    try {
      assert.equal(handle.backend, 'sqlite');
      assert.equal(fs.existsSync(path.join(dataDir, 'amadeus.db')), true);
      handle.store.appendIncoming('group:dir', { mid: 'd1', ts: T0, senderId: 'u', senderName: 'U', text: 'dir synthetic' });
      assert.equal(handle.store.recent('group:dir', { limit: 5 }).length, 1);
      assert.deepEqual(handle.store.listChats(), ['group:dir']);
    } finally {
      handle.close();
    }
  });

  await check('5 in-memory and formal SQLite repositories share key result contracts', async () => {
    const memRepo = new InMemoryChatRepository();
    await exerciseRepository(memRepo, 'memory');

    const file = path.join(tmpRoot, 'parity', 'amadeus.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const handle = createPublicChatStore({ backend: 'sqlite', file, now: () => T0 });
    try {
      await exerciseRepository(handle.repository, 'sqlite');
    } finally {
      handle.close();
    }

    // Full ChatStore flow parity on the same synthetic sequence.
    const mem = createPublicChatStore({ backend: 'memory', maxPerChat: 0, now: () => T0 });
    const file2 = path.join(tmpRoot, 'parity-flow', 'amadeus.db');
    fs.mkdirSync(path.dirname(file2), { recursive: true });
    const sql = createPublicChatStore({ backend: 'sqlite', file: file2, maxPerChat: 0, now: () => T0 });
    try {
      for (const [label, handle] of [['memory', mem], ['sqlite', sql]]) {
        const key = 'private:flow';
        handle.store.appendIncoming(key, { mid: 'f1', ts: T0, senderId: '30001', senderName: 'S', text: 'flow one', atMe: true });
        handle.store.appendIncoming(key, { mid: 'f2', ts: T0 + 1, senderId: '30001', senderName: 'S', text: 'flow two' });
        handle.store.appendSelf(key, { text: 'flow reply', ts: T0 + 2 });
        assert.equal(handle.store.unreadCount(key), 2, label);
        const drained = handle.store.drainUnread(key);
        assert.equal(drained.length, 2, label);
        assert.equal(handle.store.unreadCount(key), 0, label);
        const snapshot = snapshotChat(handle.store, key);
        assert.deepEqual(snapshot.messages.map((m) => [m.id, m.mid, m.text, m.self, m.read]), [
          [1, 'f1', 'flow one', false, true],
          [2, 'f2', 'flow two', false, true],
          [3, null, 'flow reply', true, true],
        ], label);
        assert.equal(handle.store.clearChat(key), 3, label);
        assert.equal(handle.store.recent(key, { limit: 10 }).length, 0, label);
        assert.equal(handle.store.wasExplicitlyDeleted(key, 3), true, label);
      }
    } finally {
      mem.close();
      sql.close();
    }
  });

  console.log(JSON.stringify({ status: 'PASS', suite: 'chat-sqlite-public', checks: results.length }));
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
