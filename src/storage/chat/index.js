// Chat SQLite 存储入口：打开 / 迁移 / 组装仓储（S3b-B）。
//
// 只做「连接 + schema 迁移 + 仓储」；历史 JSON 导入已随历史实现退出。

import path from 'node:path';
import { openDatabase } from '../db.js';
import { openMigratedStorage, openMigratedStorageSync } from '../open-storage.js';
import { CHAT_MIGRATIONS } from './schema.js';
import { ChatRepository } from './repository.js';
import { ForwardRepository } from './forward-repository.js';

export { CHAT_MIGRATIONS, CHAT_TABLES, chatKindOf, MESSAGE_COLUMN_KEYS, CHAT_SCHEMA_VERSION } from './schema.js';
export { ChatRepository, messageFromRow, messageRowValues, MESSAGE_PAYLOAD_VERSION } from './repository.js';
export { ForwardRepository } from './forward-repository.js';

function wrap(db, migration, dataDir) {
  const repo = new ChatRepository(db, { dataDir });
  const forwardRepo = new ForwardRepository(db);
  return {
    backend: 'sqlite',
    db,
    repo,
    forwardRepo,
    migration,
    dbFile: db.file,
    close() { db.close(); },
    status() {
      return {
        backend: 'sqlite',
        dbFile: db.file,
        ...repo.stats(),
        writeFailures: repo.writeFailures,
        lastError: repo.lastError,
        journalMode: db.stats().journalMode,
        schema: migration.components,
        runs: repo.listMaintenanceRuns({ limit: 3 }),
      };
    },
  };
}

/** 异步打开（测试/工具用）。 */
export async function openChatStorage({ dataDir = null, file = null } = {}) {
  if (!dataDir && !file) throw new Error('openChatStorage requires dataDir or file');
  return openMigratedStorage({ dataDir, file }, CHAT_MIGRATIONS, wrap);
}

/**
 * 同步打开（应用启动路径）：后端选择必须先于任何写入确定。
 * 停写锁活着时拒绝打开（迁移进行中），失败即启动失败，不回退 JSON。
 */
export function openChatStorageSync({ dataDir = null, file = null, now = () => Date.now() } = {}) {
  if (!dataDir && !file) throw new Error('openChatStorageSync requires dataDir or file');
  const dir = dataDir ?? path.dirname(file);
  return openMigratedStorageSync({ dataDir: dir, file }, CHAT_MIGRATIONS, wrap, now);
}

/** 只读打开（导出/校验用）：要求 schema 已存在，不执行迁移。 */
export function openChatStorageReadOnly({ dataDir = null, file = null } = {}) {
  const dbFile = file ?? path.join(dataDir, 'amadeus.db');
  const db = openDatabase({ file: dbFile, readOnly: true, create: false, dataDir: dataDir ?? path.dirname(dbFile) });
  const table = db.prepare("select name from sqlite_master where type='table' and name='chats'").get();
  if (!table) {
    try { db.close(); } catch { /* 打开失败路径 */ }
    throw new Error('chats table missing (chat storage never initialised)');
  }
  return { backend: 'sqlite', db, repo: new ChatRepository(db, { dataDir: dataDir ?? path.dirname(dbFile) }), forwardRepo: new ForwardRepository(db), close() { db.close(); } };
}
