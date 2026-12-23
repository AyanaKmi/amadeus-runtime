#!/usr/bin/env node
// Independent Chat storage reuse example.
//
// Uses only the public package subpath `amadeus-runtime/storage/chat`:
// default in-memory store, plus explicit temporary-file Chat SQLite write,
// close and reopen. Never reads production data/config or default paths.
// Run from the repository root: node examples/chat-storage.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicChatStore } from 'amadeus-runtime/storage/chat';

const CHAT_KEY = 'private:synthetic-user';
const T0 = 1_800_000_000_000;

// 1) Default in-memory mode: isolated state, no database file.
const memory = createPublicChatStore({ maxPerChat: 0 });
try {
  assert.equal(memory.backend, 'memory');
  memory.store.appendIncoming(CHAT_KEY, {
    mid: 'mem-1',
    ts: T0,
    senderId: 'synthetic-user',
    senderName: 'Synthetic User',
    text: 'synthetic memory-only message'
  });
  assert.equal(memory.store.recent(CHAT_KEY, { limit: 5 }).length, 1);
  assert.equal(memory.dbFile, null);
} finally {
  memory.close();
}
assert.equal(memory.closed, true);

// 2) Explicit temporary SQLite mode: write, close, reopen and read back.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadeus-chat-storage-'));
const dbFile = path.join(tempDir, 'amadeus.db');
try {
  let sqlite;
  try {
    sqlite = createPublicChatStore({ backend: 'sqlite', file: dbFile, maxPerChat: 0 });
  } catch (error) {
    if (/node:sqlite is not available/i.test(String(error?.message))) {
      throw new Error(
        'Chat SQLite requires the Node.js built-in node:sqlite module ' +
        '(experimental on some Node.js 22 releases; enable --experimental-sqlite there).'
      );
    }
    throw error;
  }

  const first = sqlite.store.appendIncoming(CHAT_KEY, {
    mid: 'sql-1',
    ts: T0,
    senderId: 'synthetic-user',
    senderName: 'Synthetic User',
    text: 'synthetic persisted question',
    directText: 'synthetic persisted question'
  });
  assert.equal(first.id, 1);
  sqlite.store.appendSelf(CHAT_KEY, {
    text: 'synthetic persisted answer',
    ts: T0 + 1000
  });
  assert.equal(sqlite.store.recent(CHAT_KEY, { limit: 10, includeSelf: true }).length, 2);
  const openedFile = sqlite.dbFile;
  sqlite.close();
  assert.equal(sqlite.closed, true);
  assert.equal(fs.existsSync(dbFile), true);

  const reopened = createPublicChatStore({ backend: 'sqlite', file: openedFile, maxPerChat: 0 });
  try {
    assert.equal(reopened.backend, 'sqlite');
    const messages = reopened.store.recent(CHAT_KEY, { limit: 10, includeSelf: true });
    assert.equal(messages.length, 2);
    assert.equal(messages[0].text, 'synthetic persisted question');
    assert.equal(messages[1].text, 'synthetic persisted answer');
    console.log(
      `CHAT STORAGE REUSE OK: memory=isolated sqlite=persisted reopened=${messages.length}`
    );
  } finally {
    reopened.close();
  }
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
