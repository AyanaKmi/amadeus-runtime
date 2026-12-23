// Config SQLite 存储入口：打开 / 迁移 / 组装仓储。SQLite 是唯一配置权威。
//
// 启动时不读取 config.json、不执行旧 JSON 导入、不提供 JSON 回退。
// 全新数据目录的默认配置由运行时在确认「新目录」后通过 ConfigRepository.bootstrapSync 建立；
// 本入口自身只负责打开与 schema 迁移。

import path from 'node:path';
import { openDatabase } from '../db.js';
import { openMigratedStorage, openMigratedStorageSync } from '../open-storage.js';
import { CONFIG_MIGRATIONS } from './schema.js';
import { ConfigRepository } from './repository.js';

export { CONFIG_MIGRATIONS, CONFIG_TABLES, CONFIG_SCHEMA_VERSION, CONFIG_ID } from './schema.js';
export { ConfigRepository } from './repository.js';
export { SqliteConfigState } from './state.js';
export {
  collectSecretPaths, redactConfigForRevision, newSecretSalt, secretDigest, configDigest,
} from './secrets.js';

function wrap(db, migration) {
  const repo = new ConfigRepository(db);
  return {
    backend: 'sqlite',
    db,
    repo,
    migration,
    dbFile: db.file,
    close() { db.close(); },
    status() {
      const current = repo.readCurrentRow();
      return {
        backend: 'sqlite',
        dbFile: db.file,
        current: current
          ? { revision: current.revision, seq: current.seq, productionVersion: current.productionVersion,
            origin: current.origin, source: current.source, updatedAt: current.updatedAt,
            secretPaths: (current.secretPaths ?? []).length, payloadBytes: current.payloadBytes }
          : null,
        revisions: repo.countRevisions(),
        integrity: repo.integrityReport(),
        writeFailures: repo.writeFailures,
        lastError: repo.lastError,
        journalMode: db.stats().journalMode,
        schema: migration.components,
      };
    },
  };
}

/** 同步打开（应用启动路径）：配置必须先于任何业务构造确定来源。 */
export function openConfigStorageSync({ dataDir = null, file = null, now = () => Date.now() } = {}) {
  if (!dataDir && !file) throw new Error('openConfigStorageSync requires dataDir or file');
  const dir = dataDir ?? path.dirname(file);
  return openMigratedStorageSync({ dataDir: dir, file }, CONFIG_MIGRATIONS, wrap, now);
}

/** 异步打开（测试/工具用）。 */
export async function openConfigStorage({ dataDir = null, file = null } = {}) {
  if (!dataDir && !file) throw new Error('openConfigStorage requires dataDir or file');
  const dir = dataDir ?? path.dirname(file);
  return openMigratedStorage({ dataDir: dir, file }, CONFIG_MIGRATIONS, wrap);
}

/** 只读打开（导出/校验用）：要求 schema 已存在，不执行迁移。 */
export function openConfigStorageReadOnly({ dataDir = null, file = null } = {}) {
  const dbFile = file ?? path.join(dataDir, 'amadeus.db');
  const dir = dataDir ?? path.dirname(dbFile);
  const db = openDatabase({ file: dbFile, readOnly: true, create: false, dataDir: dir });
  const table = db.prepare("select name from sqlite_master where type='table' and name='config_current'").get();
  if (!table) {
    try { db.close(); } catch { /* 打开失败路径 */ }
    throw new Error('config_current table missing (config storage never initialised)');
  }
  return { backend: 'sqlite', db, repo: new ConfigRepository(db), close() { db.close(); } };
}
