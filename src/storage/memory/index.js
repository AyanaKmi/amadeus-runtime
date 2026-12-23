// 用户印象记忆 SQLite 存储入口（S4）。
//
// 只做「连接 + schema 迁移 + 仓储」；历史 JSON 文件后端与导入已退出。

import path from 'node:path';
import { openDatabase } from '../db.js';
import { openMigratedStorage, openMigratedStorageSync } from '../open-storage.js';
import { MEMORY_MIGRATIONS } from './schema.js';
import { MemoryRepository } from './repository.js';

export { MEMORY_MIGRATIONS, MEMORY_TABLES, memberKeyOf, MEMORY_IMPRESSION_LIMIT, MEMORY_CONTENT_LIMIT } from './schema.js';
export { MemoryRepository } from './repository.js';

function wrap(db, migration, dataDir) {
  const repo = new MemoryRepository(db);
  return {
    backend: 'sqlite',
    db,
    repo,
    migration,
    dbFile: db.file,
    close() { db.close(); },
    status() {
      return {
        backend: 'sqlite',
        dbFile: db.file,
        counts: repo.counts(),
        verification: repo.verify(),
        journalMode: db.stats().journalMode,
        schema: migration.components,
      };
    },
  };
}

export function openMemoryStorageSync({ dataDir = null, file = null, now = () => Date.now() } = {}) {
  if (!dataDir && !file) throw new Error('openMemoryStorageSync requires dataDir or file');
  const dir = dataDir ?? path.dirname(file);
  return openMigratedStorageSync({ dataDir: dir, file }, MEMORY_MIGRATIONS, wrap, now);
}

export async function openMemoryStorage({ dataDir = null, file = null } = {}) {
  if (!dataDir && !file) throw new Error('openMemoryStorage requires dataDir or file');
  return openMigratedStorage({ dataDir, file }, MEMORY_MIGRATIONS, wrap);
}

export function openMemoryStorageReadOnly({ dataDir = null, file = null } = {}) {
  const dbFile = file ?? path.join(dataDir, 'amadeus.db');
  const db = openDatabase({ file: dbFile, readOnly: true, create: false, dataDir: dataDir ?? path.dirname(dbFile) });
  const table = db.prepare("select name from sqlite_master where type='table' and name='memory_members'").get();
  if (!table) {
    try { db.close(); } catch { /* 打开失败路径 */ }
    throw new Error('memory_members table missing (memory storage never initialised)');
  }
  return { backend: 'sqlite', db, repo: new MemoryRepository(db), close() { db.close(); } };
}
