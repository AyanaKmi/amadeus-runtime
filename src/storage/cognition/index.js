// 认知存储入口（S4）：打开 / 迁移 / 组装仓储与文档后端。
//
// 覆盖的领域：profiles（用户资料 + 个人空间）、growth（成长 + 人格 + 角色 +
// 观察 + 回顾，因为它们在旧实现里是同一个 state.json 的原子事务单元）。
//
// 历史文件导入已随历史实现退出；SQLite 是唯一权威。

import path from 'node:path';
import { openDatabase } from '../db.js';
import { openMigratedStorage, openMigratedStorageSync } from '../open-storage.js';
import { COGNITION_MIGRATIONS, COGNITION_DOMAIN } from './schema.js';
import { CognitionRepository } from './repository.js';
import { SqliteDocumentStore } from './store.js';

export { COGNITION_MIGRATIONS, COGNITION_TABLES, COGNITION_DOMAIN, COGNITION_COLLECTIONS, COGNITION_HISTORY_LIMIT } from './schema.js';
export { CognitionRepository, extractRevision } from './repository.js';
export { SqliteDocumentStore } from './store.js';

function wrap(db, migration, dataDir) {
  const repo = new CognitionRepository(db, { dataDir });
  return {
    backend: 'sqlite',
    db,
    repo,
    migration,
    dbFile: db.file,
    close() { db.close(); },
    /** 开一个文档后端（domain 固定为 'profiles' | 'growth'）。 */
    documentStore(domain, options = {}) {
      return new SqliteDocumentStore({ repository: repo, domain, ...options });
    },
    status() {
      const documents = repo.listDocuments();
      return {
        backend: 'sqlite',
        dbFile: db.file,
        documents: documents.map(doc => ({
          domain: doc.domain, revision: doc.revision, bytes: doc.bytes,
          updatedAt: doc.updatedAt, historyRevisions: doc.historyRevisions,
        })),
        indexRows: repo.indexCount(),
        index: repo.indexStats(),
        journalMode: db.stats().journalMode,
        schema: migration.components,
      };
    },
  };
}

/** 同步打开（应用启动路径：后端选择必须先于任何读写确定）。 */
export function openCognitionStorageSync({ dataDir = null, file = null, now = () => Date.now() } = {}) {
  if (!dataDir && !file) throw new Error('openCognitionStorageSync requires dataDir or file');
  const dir = dataDir ?? path.dirname(file);
  return openMigratedStorageSync({ dataDir: dir, file }, COGNITION_MIGRATIONS, wrap, now);
}

/** 异步打开（测试/工具用）。 */
export async function openCognitionStorage({ dataDir = null, file = null } = {}) {
  if (!dataDir && !file) throw new Error('openCognitionStorage requires dataDir or file');
  return openMigratedStorage({ dataDir, file }, COGNITION_MIGRATIONS, wrap);
}

/** 只读打开（导出/校验用）：要求 schema 已存在，不执行迁移。 */
export function openCognitionStorageReadOnly({ dataDir = null, file = null } = {}) {
  const dbFile = file ?? path.join(dataDir, 'amadeus.db');
  const db = openDatabase({ file: dbFile, readOnly: true, create: false, dataDir: dataDir ?? path.dirname(dbFile) });
  const table = db.prepare("select name from sqlite_master where type='table' and name='cognition_documents'").get();
  if (!table) {
    try { db.close(); } catch { /* 打开失败路径 */ }
    throw new Error('cognition_documents table missing (cognition storage never initialised)');
  }
  return {
    backend: 'sqlite', db, repo: new CognitionRepository(db),
    close() { db.close(); },
  };
}

/** 领域名 → 文档 domain（config 开关与内部域名的唯一映射）。 */
export const COGNITION_DOCUMENTS = Object.freeze([
  COGNITION_DOMAIN.PROFILES,
  COGNITION_DOMAIN.GROWTH,
]);
