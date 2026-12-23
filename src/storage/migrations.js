// Schema Migration：按 component 独立版本、内容校验、单事务失败回滚。
//
// 契约（sqlite-schema-design.md §1.5 / docs/design/config-state.md §9）：
// - schema_migrations(component, version) 为唯一版本事实；
// - PRAGMA user_version 只是布局守卫（当前 = 1），不承载领域版本；
// - 新基线身份写入 db_meta.schema_baseline；旧基线数据库（有 >1 迁移记录且无基线）
//   拒绝自动改写并返回 STORAGE_LEGACY_SCHEMA；
// - 数据库版本高于程序已知版本 → SCHEMA_TOO_NEW，不允许降级读写；
// - 每个迁移与它的 schema_migrations 行在同一个事务里。

import { createHash } from 'node:crypto';
import { StorageError, wrapSqliteError } from './errors.js';
import { PRAGMAS } from './db.js';

export const SCHEMA_MIGRATIONS_DDL = `
create table if not exists schema_migrations (
  component text not null,
  version integer not null,
  applied_at integer not null,
  checksum text not null,
  duration_ms integer,
  primary key (component, version)
) strict;
`;

import { SCHEMA_BASELINE, SCHEMA_BASELINE_META_KEY } from './baseline-identity.js';
export { SCHEMA_BASELINE, SCHEMA_BASELINE_META_KEY };

/** 迁移脚本内容 hash（换行归一化，避免 CRLF/LF 差异）。 */
export function migrationChecksum(sql) {
  return createHash('sha256').update(String(sql).replace(/\r\n/g, '\n').trim()).digest('hex');
}

/**
 * 定义一个迁移。SQL 是唯一事实，hash 从 SQL 计算，不手写。
 * 可选 `apply(db)` 用于必须先探测旧 schema 再条件 ALTER 的兼容迁移；
 * 此时 checksum 同时覆盖 sql（描述性基线）与 apply 源码，改动即触发校验失败。
 */
export function defineMigration({ component = 'core', version, id, sql = null, verify = null, apply = null }) {
  if (!Number.isInteger(version) || version < 1) {
    throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'version', version } });
  }
  if (!component || typeof component !== 'string') {
    throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'component', component } });
  }
  if (apply !== null && typeof apply !== 'function') {
    throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'apply', component, version } });
  }
  if (!apply && (!sql || typeof sql !== 'string' || !sql.trim())) {
    throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'sql', component, version } });
  }
  if (apply && sql !== null && (typeof sql !== 'string' || !sql.trim())) {
    throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'sql', component, version } });
  }
  const checksumSource = apply
    ? `${sql ?? ''}\n-- apply --\n${Function.prototype.toString.call(apply)}`
    : sql;
  return Object.freeze({
    component,
    version,
    id: id ?? `${component}:${version}`,
    sql,
    apply,
    checksum: migrationChecksum(checksumSource),
    verify,
  });
}

/** 校验注册表：同 component 的 version 唯一且递增（顺序异常在此暴露）。 */
export function validateRegistry(registry) {
  if (!Array.isArray(registry) || registry.length === 0) {
    throw StorageError('STORAGE_MIGRATION_ORDER', { detail: { reason: 'empty migration registry' } });
  }
  const seen = new Set();
  const maxByComponent = new Map();
  for (const migration of registry) {
    const key = `${migration.component}@${migration.version}`;
    if (seen.has(key)) {
      throw StorageError('STORAGE_MIGRATION_ORDER', { detail: { reason: 'duplicate migration', key } });
    }
    seen.add(key);
    const max = maxByComponent.get(migration.component) ?? 0;
    if (migration.version <= max) {
      throw StorageError('STORAGE_MIGRATION_ORDER', {
        detail: { reason: 'migrations must be registered in ascending version order', component: migration.component, version: migration.version },
      });
    }
    maxByComponent.set(migration.component, migration.version);
  }
  return { components: [...maxByComponent.entries()].map(([component, version]) => ({ component, version })) };
}

function ensureSchemaTable(db) {
  try {
    const exists = db.prepare("select 1 as ok from sqlite_master where type = 'table' and name = 'schema_migrations' limit 1").get();
    if (exists) return;
    db.exec(SCHEMA_MIGRATIONS_DDL);
  } catch (error) {
    throw wrapSqliteError(error, { detail: { phase: 'bootstrap_schema_migrations' } });
  }
}

function userTableNames(db) {
  try {
    return db.prepare(
      "select name from sqlite_master where type='table' and name not like 'sqlite_%'",
    ).all().map(row => String(row.name));
  } catch (error) {
    throw wrapSqliteError(error, { detail: { phase: 'inspect_tables' } });
  }
}

function readBaselineMarker(db) {
  try {
    const row = db.prepare('select value from db_meta where key = ?').get(SCHEMA_BASELINE_META_KEY);
    return row ? String(row.value) : null;
  } catch {
    return null;
  }
}

function markBaseline(db) {
  try {
    db.prepare(
      'insert into db_meta(key, value) values(?, ?) on conflict(key) do nothing',
    ).run(SCHEMA_BASELINE_META_KEY, SCHEMA_BASELINE);
  } catch (error) {
    throw wrapSqliteError(error, { detail: { phase: 'mark_schema_baseline' } });
  }
}

function readApplied(db) {
  try {
    return db.prepare('select component, version, applied_at, checksum, duration_ms from schema_migrations order by component, version').all();
  } catch (error) {
    throw wrapSqliteError(error, { detail: { phase: 'read_schema_migrations' } });
  }
}

/** 已应用的版本集合（供诊断与备份 manifest 使用）。 */
export function readSchemaVersion(db) {
  ensureSchemaTable(db);
  const rows = readApplied(db);
  const components = {};
  for (const row of rows) {
    components[row.component] = Math.max(components[row.component] ?? 0, Number(row.version));
  }
  return { components, migrations: rows.map(row => ({ ...row, version: Number(row.version) })) };
}

/**
 * 执行迁移。幂等：已应用且 checksum 一致时跳过。
 *
 * @returns {Promise<{applied: object[], skipped: number, components: object}>}
 */
export async function migrate(db, { registry, now = () => Date.now() } = {}) {
  const { pending, skipped } = resolvePendingMigrations(db, registry);
  const result = { applied: [], skipped, components: {} };
  for (const migration of pending) {
    const startedAt = now();
    const run = () => applyMigration(db, migration, { now, startedAt });
    try {
      // 每个迁移与它的 schema_migrations 行在同一个事务里。
      await db.tx(run);
    } catch (error) {
      throw migrationFailure(migration, error);
    }
    recordApplied(result, migration);
  }
  return finalizeMigrations(db, result);
}

/**
 * 同步版本（S3b-A）：启动路径需要在构造应用图之前确定 Session 后端，
 * 而构造期不可能 await。校验、事务边界与失败语义与 migrate() 完全相同。
 */
export function migrateSync(db, { registry, now = () => Date.now() } = {}) {
  const { pending, skipped } = resolvePendingMigrations(db, registry);
  const result = { applied: [], skipped, components: {} };
  for (const migration of pending) {
    const startedAt = now();
    const run = () => applyMigration(db, migration, { now, startedAt });
    try {
      db.txSync(run);
    } catch (error) {
      throw migrationFailure(migration, error);
    }
    recordApplied(result, migration);
  }
  return finalizeMigrations(db, result);
}

function applyMigration(db, migration, { now, startedAt }) {
  if (typeof migration.apply === 'function') migration.apply(db, { now, startedAt });
  else db.exec(migration.sql);
  if (migration.verify) migration.verify(db);
  db.prepare(
    'insert into schema_migrations(component, version, applied_at, checksum, duration_ms) values(?, ?, ?, ?, ?)',
  ).run(migration.component, migration.version, now(), migration.checksum, now() - startedAt);
}

function recordApplied(result, migration) {
  result.applied.push({ component: migration.component, version: migration.version, id: migration.id });
  result.components[migration.component] = migration.version;
}

function finalizeMigrations(db, result) {
  const final = readSchemaVersion(db);
  result.components = final.components;
  // 校验与迁移通过后才写入基线身份与会话打开标记；旧库拒绝路径不产生任何写入。
  if (typeof db.isOpen === 'boolean' && db.isOpen && !db.readOnly) {
    const hasMeta = Boolean(db.prepare("select 1 as ok from sqlite_master where type='table' and name='db_meta'").get());
    if (hasMeta && readBaselineMarker(db) === null) markBaseline(db);
    if (typeof db.markSessionOpen === 'function') db.markSessionOpen();
  }
  return result;
}

/** 校验已应用版本并算出待执行迁移（两种执行路径共用的唯一校验入口）。 */
function resolvePendingMigrations(db, registry) {
  if (!registry) throw StorageError('STORAGE_INVALID_ARGUMENT', { detail: { field: 'registry' } });
  const { components: known } = validateRegistry(registry);

  // ── 写入前身份校验：不创建 schema_migrations、不写 db_meta。 ─────────
  const tablesBefore = userTableNames(db);
  const hasSchemaMigrations = tablesBefore.includes('schema_migrations');
  if (!hasSchemaMigrations) {
    const foreign = tablesBefore.filter(name => name !== 'sqlite_sequence');
    if (foreign.length > 0) {
      throw StorageError('STORAGE_SCHEMA_UNKNOWN', {
        detail: {
          reason: 'non-project database',
          tables: foreign.slice(0, 12),
          hint: '数据库已有未知表且缺少 schema_migrations；拒绝初始化，避免覆盖非本项目数据',
        },
      });
    }
  }
  if (hasSchemaMigrations) {
    const appliedBefore = readApplied(db);
    if (appliedBefore.length > 0) {
      const marker = readBaselineMarker(db);
      if (marker === null) {
        // 旧基线（发行前 31 项迁移）有版本 > 1 的组合迁移；新基线每域从 1 起步。
        if (appliedBefore.some(row => Number(row.version) > 1)) {
          throw StorageError('STORAGE_LEGACY_SCHEMA', {
            detail: {
              reason: 'pre-baseline database',
              components: [...new Set(appliedBefore.map(row => String(row.component)))].slice(0, 20),
              maxVersion: Math.max(...appliedBefore.map(row => Number(row.version))),
              hint: '这是旧基线数据库；新版本拒绝自动改写，请使用全新数据目录并执行一次性选择性导入',
            },
          });
        }
        // 仅含 v1 且无 marker：视为首次基线初始化中断，允许继续补齐 pending。
      } else if (marker !== SCHEMA_BASELINE) {
        throw StorageError('STORAGE_SCHEMA_TOO_NEW', {
          detail: { reason: 'unknown or newer schema baseline', baseline: marker, supported: SCHEMA_BASELINE, hint: '数据库由更新版本的程序创建' },
        });
      }
    }
  }

  // 布局守卫：user_version 高于本程序支持值时拒绝（不允许降级读写）。
  const userVersion = Number(db.prepare('pragma user_version').get().user_version);
  if (userVersion > PRAGMAS.layoutVersion) {
    throw StorageError('STORAGE_SCHEMA_TOO_NEW', {
      detail: { userVersion, supported: PRAGMAS.layoutVersion, hint: '数据库由更新版本的程序创建' },
    });
  }

  ensureSchemaTable(db);
  if (userVersion === 0) db.exec(`pragma user_version=${PRAGMAS.layoutVersion}`);

  const applied = readApplied(db);
  const appliedMap = new Map(applied.map(row => [`${row.component}@${row.version}`, row]));
  const knownMap = new Map(registry.map(m => [`${m.component}@${m.version}`, m]));
  // 同一库可被多个模块按各自 registry 打开：只校验本 registry 覆盖的 component，
  // 其它 component 由各自模块负责（否则 prompt 打开会误判 reminder 的版本）。
  const knownComponents = new Set(registry.map(m => m.component));

  // 1) 数据库中有、程序不认识且版本更高 → 拒绝启动。
  for (const row of applied) {
    if (!knownComponents.has(row.component)) continue;
    const key = `${row.component}@${row.version}`;
    if (knownMap.has(key)) continue;
    const knownMax = known.find(k => k.component === row.component)?.version ?? 0;
    if (Number(row.version) > knownMax) {
      throw StorageError('STORAGE_SCHEMA_TOO_NEW', {
        detail: {
          component: row.component,
          appliedVersion: Number(row.version),
          programVersion: knownMax,
          hint: '程序版本过旧，不允许降级读写',
        },
      });
    }
    // 2) 程序仍在同一版本以下却没有该迁移：执行顺序异常。
    throw StorageError('STORAGE_MIGRATION_ORDER', {
      detail: {
        component: row.component,
        appliedVersion: Number(row.version),
        programVersion: knownMax,
        reason: 'applied migration is missing from the program registry',
      },
    });
  }

  // 3) 已应用迁移的 checksum 必须与当前 SQL 一致（文件被修改即拒绝）。
  for (const row of applied) {
    if (!knownComponents.has(row.component)) continue;
    const migration = knownMap.get(`${row.component}@${row.version}`);
    if (migration.checksum !== row.checksum) {
      throw StorageError('STORAGE_MIGRATION_CHECKSUM', {
        detail: {
          component: row.component,
          version: Number(row.version),
          applied: row.checksum,
          current: migration.checksum,
          hint: '迁移脚本内容与已应用版本不一致；不要修改历史迁移，新增一个版本',
        },
      });
    }
  }

  const pending = registry
    .filter(m => !appliedMap.has(`${m.component}@${m.version}`))
    .sort((a, b) => (a.component === b.component ? a.version - b.version : a.component.localeCompare(b.component)));
  return { pending, skipped: applied.length };
}

function migrationFailure(migration, error) {
  // 事务已回滚：库内既没有该 DDL 也没有 schema_migrations 行。
  return StorageError('STORAGE_MIGRATION_FAILED', {
    detail: {
      component: migration.component,
      version: migration.version,
      id: migration.id,
      reason: error?.message ?? String(error),
      partial: false,
      causeCode: error?.code ?? null,
    },
    cause: error,
  });
}
