import path from 'node:path';
import { openDatabase } from './db.js';
import { migrate, migrateSync } from './migrations.js';
import { CORE_MIGRATIONS } from './migrations/core.js';

function openWritableStorage({ dataDir, file, appVersion = null }) {
  const directory = dataDir ?? path.dirname(path.resolve(file));
  return {
    directory,
    db: openDatabase({ file: file ?? path.join(directory, 'amadeus.db'), dataDir: directory, appVersion })
  };
}

function closeFailedOpen(db) {
  try { db.close({ force: true }); } catch { /* Keep the original startup error. */ }
}

/**
 * Single registry rule for every domain opener: the core component registry is
 * always included before the domain's own migrations, in deterministic order.
 */
export function storageRegistryFor(migrations = []) {
  const domain = Array.isArray(migrations) ? migrations : [migrations];
  return [...CORE_MIGRATIONS, ...domain.filter(Boolean)];
}

/** Shared domain migration entry for callers that already hold a db handle (e.g. app wiring). */
export function migrateDomainStorageSync(db, migrations = [], { now } = {}) {
  return migrateSync(db, { registry: storageRegistryFor(migrations), ...(now ? { now } : {}) });
}

export async function migrateDomainStorage(db, migrations = [], { now } = {}) {
  return migrate(db, { registry: storageRegistryFor(migrations), ...(now ? { now } : {}) });
}

/** Open + migrate any independent storage file and return the db handle (no domain wrap). */
export function openMigratedDatabaseSync(options, migrations = [], { now } = {}) {
  const { db, directory } = openWritableStorage(options ?? {});
  try {
    const migration = migrateSync(db, { registry: storageRegistryFor(migrations), ...(now ? { now } : {}) });
    return { db, directory, migration };
  } catch (error) {
    closeFailedOpen(db);
    throw error;
  }
}

export async function openMigratedDatabase(options, migrations = []) {
  const { db, directory } = openWritableStorage(options ?? {});
  try {
    const migration = await migrate(db, { registry: storageRegistryFor(migrations) });
    return { db, directory, migration };
  } catch (error) {
    closeFailedOpen(db);
    throw error;
  }
}

export function openMigratedStorageSync(options, migrations, wrap, now) {
  const { db, directory } = openWritableStorage(options ?? {});
  // (wrap receives db, migration, directory; same core+domain registry rule)
  try {
    const migration = migrateSync(db, { registry: storageRegistryFor(migrations), now });
    return wrap(db, migration, directory);
  } catch (error) {
    closeFailedOpen(db);
    throw error;
  }
}

export async function openMigratedStorage(options, migrations, wrap) {
  const { db, directory } = openWritableStorage(options ?? {});
  try {
    const migration = await migrate(db, { registry: storageRegistryFor(migrations) });
    return wrap(db, migration, directory);
  } catch (error) {
    closeFailedOpen(db);
    throw error;
  }
}
