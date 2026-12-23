// Active asset manifest for backup/restore (WP10 · G-007 / G-008 / G-014).
//
// Single machine-readable list of every active data authority under dataDir:
// SQLite databases, bootstrap/config files, prompt profile/override files,
// credentials (path rules only — NEVER read or copy contents), reminders,
// telemetry, media/corpus, plugin/runtime state and explicit exclusions.
//
// Consumers: scripts/backup-data.mjs, scripts/restore-data.mjs,
// src/storage/backup.js (single-db manifest + staged multi-asset restore).
// Integrity: sha256-file for files/SQLite, sha256-dir (per-file + aggregate)
// for directories, metadata-only for credential paths.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openDatabase } from './db.js';
import { integrityCheck, tableCounts } from './integrity.js';

export const BACKUP_ASSET_MANIFEST_VERSION = 1;
export const BACKUP_ARCHIVE_SCHEMA_VERSION = 2;
export const STORAGE_BACKUP_PROTOCOL = 'storage-backup/v1';
export const DATA_SNAPSHOT_PROTOCOL = 'data-snapshot/v2';
/** Shared naming rule for online SQLite backups (backup.js + observability inventory). */
export const SINGLE_DB_BACKUP_FILE_PATTERN = /^amadeus-(\d{8}T\d{6,}Z)-(.+)\.db$/;
export const singleDbManifestFile = file => `${file}.json`;

export const ASSET_CATEGORIES = Object.freeze({
  REQUIRED: 'required',
  CONDITIONAL: 'conditional',
  REBUILDABLE: 'rebuildable',
  CACHE: 'cache',
  TEMP: 'temp',
  EXCLUDED: 'excluded',
  OWNER_PENDING: 'owner_pending',
});

export const ASSET_TYPES = Object.freeze({
  SQLITE: 'sqlite',
  FILE: 'file',
  DIRECTORY: 'directory',
  CREDENTIAL_PATH: 'credential-path',
});

export const ASSET_INTEGRITY = Object.freeze({
  SHA256_FILE: 'sha256-file',
  SHA256_DIR: 'sha256-dir',
  METADATA_ONLY: 'metadata-only',
});

const entry = (value) => Object.freeze({
  id: value.id,
  type: value.type,
  pathRules: Object.freeze([...value.pathRules]),
  category: value.category,
  integrity: value.integrity,
  restoreOrder: value.restoreOrder,
  lifecycle: Object.freeze({
    backup: value.lifecycle?.backup ?? 'copy',
    restore: value.lifecycle?.restore ?? 'replace',
    retention: value.lifecycle?.retention ?? 'lifecycle-storage-policy',
    ...(value.lifecycle?.note ? { note: value.lifecycle.note } : {}),
  }),
  backupDefault: value.backupDefault ?? true,
  contentPolicy: value.contentPolicy ?? 'copy',
  description: value.description,
});

export const BACKUP_ASSET_MANIFEST = Object.freeze([
  // ── SQLite authorities ────────────────────────────────────────────────
  entry({
    id: 'amadeus-db', type: ASSET_TYPES.SQLITE, pathRules: ['amadeus.db'],
    category: ASSET_CATEGORIES.REQUIRED, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 10,
    lifecycle: { backup: 'consistent-vacuum-into', restore: 'staged-replace', retention: 'lifecycle-backups', note: 'WAL/SHM are not copied; restore refuses an open/unclean database and clears stale sidecars only after staging succeeds.' },
    description: 'Main SQLite database (sessions, chat, tasks, reminders, config, prompt snapshots, memory, cognition, lineage, media/meta).',
  }),
  entry({
    id: 'subscriptions-db', type: ASSET_TYPES.SQLITE, pathRules: ['subscriptions.db'],
    category: ASSET_CATEGORIES.REQUIRED, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 20,
    lifecycle: { backup: 'consistent-vacuum-into', restore: 'staged-replace', retention: 'lifecycle-backups', note: 'Independent authority; shares migration/transaction primitives but keeps its own file and claim.' },
    description: 'Independent subscriptions SQLite database (definitions, sources, snapshots, events, subjects, ACL).',
  }),
  entry({
    id: 'messagingProvider-databases', type: ASSET_TYPES.SQLITE, pathRules: ['messagingProvider-*.db'],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 30,
    lifecycle: { backup: 'consistent-vacuum-into', restore: 'staged-replace' },
    description: 'Optional messagingProvider sidecar SQLite database files at data root.',
  }),

  // ── Active files / directories ────────────────────────────────────────
  entry({
    id: 'config-bootstrap', type: ASSET_TYPES.FILE, pathRules: ['config.json'],
    category: ASSET_CATEGORIES.REQUIRED, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 40,
    lifecycle: { backup: 'copy', restore: 'staged-replace' },
    description: 'Bootstrap config (storage switches; config values live in amadeus.db config_current when sqlite mode is on).',
  }),
  entry({
    id: 'prompt-profiles', type: ASSET_TYPES.FILE, pathRules: ['prompt/profiles.json'],
    category: ASSET_CATEGORIES.REQUIRED, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 50,
    lifecycle: { backup: 'copy', restore: 'staged-replace' },
    description: 'PromptSet profiles/versions/bindings authority (active file authority).',
  }),
  entry({
    id: 'prompt-overrides', type: ASSET_TYPES.FILE, pathRules: ['prompt-overrides/versions.json'],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 56,
    lifecycle: { backup: 'copy', restore: 'staged-replace' },
    description: 'Prompt override version ring (taskPromptOverrides history).',
  }),
  entry({
    id: 'reminders-legacy', type: ASSET_TYPES.FILE, pathRules: ['reminders.json'],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 60,
    lifecycle: { backup: 'copy', restore: 'staged-replace', note: 'Legacy import source; SQLite reminders remain authoritative after import.' },
    description: 'Legacy reminders.json file (kept for import/reconciliation).',
  }),
  entry({
    id: 'telemetry', type: ASSET_TYPES.FILE, pathRules: ['telemetry.json'],
    category: ASSET_CATEGORIES.REQUIRED, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 65,
    lifecycle: { backup: 'copy', restore: 'staged-replace' },
    description: 'Telemetry installId salt (protected installation identity).',
  }),
  entry({
    id: 'corpus', type: ASSET_TYPES.DIRECTORY, pathRules: ['corpus'],
    category: ASSET_CATEGORIES.REQUIRED, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 70,
    lifecycle: { backup: 'copy', restore: 'staged-replace', note: 'Vector index generations inside corpus are rebuildable; whole directory is preserved as an active knowledge artifact.' },
    description: 'Corpus state/payloads/tombstones and vector index directory.',
  }),
  entry({
    id: 'media-assets', type: ASSET_TYPES.DIRECTORY, pathRules: ['media-assets'],
    category: ASSET_CATEGORIES.REQUIRED, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 75,
    lifecycle: { backup: 'copy', restore: 'staged-replace' },
    description: 'Live media asset bytes referenced by amadeus.db media tables.',
  }),

  // Legacy JSON directories (kept only while present; old backup copied these).
  ...['messages', 'sessions', 'personal-tasks', 'memory', 'profiles', 'growth'].map((name, index) => entry({
    id: `legacy-${name}`, type: ASSET_TYPES.DIRECTORY, pathRules: [name],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 80 + index,
    lifecycle: { backup: 'copy-if-present', restore: 'staged-replace', note: 'Legacy file authority/export directory; absent in current SQLite-first installs.' },
    description: `Legacy ${name} directory (copied when present).`,
  })),

  // Plugin / runtime state and config publications.
  entry({
    id: 'model-config-drafts', type: ASSET_TYPES.DIRECTORY, pathRules: ['model-config-drafts'],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 90,
    lifecycle: { backup: 'copy-if-present', restore: 'staged-replace' },
    description: 'Managed model config drafts.',
  }),
  entry({
    id: 'managed-config-publications', type: ASSET_TYPES.DIRECTORY, pathRules: ['managed-config-publications'],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 91,
    lifecycle: { backup: 'copy-if-present', restore: 'staged-replace' },
    description: 'Managed config publication artifacts (draft/publication authors).',
  }),
  ...['automations', 'bilibili-transcription', 'conversation-task-cards', 'eu5', 'games', 'dsh-fallback',
    'artifacts', 'files', 'runtime-docs', 'needs', 'delegated-artifacts', 'dsh-generation-sessions', 'avtool']
    .map((name, index) => entry({
    id: `plugin-${name}`, type: ASSET_TYPES.DIRECTORY, pathRules: [name],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 92 + index,
    lifecycle: { backup: 'copy-if-present', restore: 'staged-replace' },
    description: `Plugin/runtime state directory ${name}.`,
  })),
  entry({
    id: 'plugin-mcp', type: ASSET_TYPES.DIRECTORY, pathRules: ['mcp'],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 106,
    backupDefault: false, lifecycle: { backup: 'excluded-by-default', restore: 'preserve-existing', note: 'Contains installed executables (~31 MB); Owner approval required before snapshot inclusion.' },
    description: 'MCP runtime/executable directory (listed; not copied by default).',
  }),
  ...['cloud-global-blocklist.json', 'runtime-version.json', 'runtime-validation.json', 'stickers.json',
    'messagingProvider-provisioning.json', 'codex-installation-baseline.json', 'cutover-import-evidence.json',
    'organize-batches.json', 'DEV-RUNTIME.md'].map((name, index) => entry({
    id: `root-${path.basename(name, path.extname(name))}`, type: ASSET_TYPES.FILE, pathRules: [name],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 107 + index,
    lifecycle: { backup: 'copy-if-present', restore: 'staged-replace' },
    description: `Root metadata/state file ${name}.`,
  })),
  entry({
    id: 'telemetry-totals', type: ASSET_TYPES.FILE, pathRules: ['telemetry-totals.json'],
    category: ASSET_CATEGORIES.REBUILDABLE, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 199,
    backupDefault: false, lifecycle: { backup: 'rebuildable', restore: 'preserve-existing' },
    description: 'Derived telemetry totals counter.',
  }),
  entry({
    id: 'usage-today', type: ASSET_TYPES.FILE, pathRules: ['usage-today.json'],
    category: ASSET_CATEGORIES.REBUILDABLE, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 198,
    backupDefault: false, lifecycle: { backup: 'rebuildable', restore: 'preserve-existing' },
    description: 'Derived current-day usage counter.',
  }),

  // Credentials: path rules and metadata only — never read/copy/export content.
  entry({
    id: 'wecom-credentials', type: ASSET_TYPES.CREDENTIAL_PATH, pathRules: ['wecom-credentials.json'],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.METADATA_ONLY, restoreOrder: 110,
    backupDefault: false, contentPolicy: 'never-read',
    lifecycle: { backup: 'path-metadata-only', restore: 'preserve-existing', note: 'Credentials are never read, hashed or copied by snapshots; re-provision/Owner decision required.' },
    description: 'WeCom credentials file path (content protected; path metadata only).',
  }),
  entry({
    id: 'credentials-store', type: ASSET_TYPES.CREDENTIAL_PATH, pathRules: ['credentials/**'],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.METADATA_ONLY, restoreOrder: 111,
    backupDefault: false, contentPolicy: 'never-read',
    lifecycle: { backup: 'path-metadata-only', restore: 'preserve-existing', note: 'Sealed user/instance credentials and policy live here; content never enters snapshots.' },
    description: 'Credentials directory path rules (sealed records, policy, bindings, workflow user keys).',
  }),

  // Conditional evidence artifacts (listed; not copied by default because of size/privacy).
  ...['traces', 'growth-traces', 'diagnostics', 'archive'].map((name, index) => entry({
    id: `evidence-${name}`, type: ASSET_TYPES.DIRECTORY, pathRules: [name],
    category: ASSET_CATEGORIES.CONDITIONAL, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 120 + index,
    backupDefault: false,
    lifecycle: { backup: 'excluded-by-default', restore: 'preserve-existing', note: 'Listed in manifest; include only with explicit owner policy/flag.' },
    description: `Evidence/archive directory ${name} (present in manifest, not copied by default).`,
  })),

  // Derived/cache/temp/excluded/owner-pending declarations.
  entry({
    id: 'usage-days', type: ASSET_TYPES.DIRECTORY, pathRules: ['usage-days'],
    category: ASSET_CATEGORIES.REBUILDABLE, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 200,
    backupDefault: false, lifecycle: { backup: 'rebuildable', restore: 'preserve-existing' },
    description: 'Derived daily usage reports (rebuildable from traces/sessions).',
  }),
  entry({
    id: 'price-feed-cache', type: ASSET_TYPES.FILE, pathRules: ['price-feed-cache.json'],
    category: ASSET_CATEGORIES.CACHE, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 201,
    backupDefault: false, lifecycle: { backup: 'excluded', restore: 'none' },
    description: 'Price feed cache JSON.',
  }),
  entry({
    id: 'session-index-cache', type: ASSET_TYPES.FILE, pathRules: ['session-index-cache.json'],
    category: ASSET_CATEGORIES.CACHE, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 202,
    backupDefault: false, lifecycle: { backup: 'excluded', restore: 'none' },
    description: 'Derived session index cache.',
  }),
  entry({
    id: 'video-cache', type: ASSET_TYPES.DIRECTORY, pathRules: ['video-cache'],
    category: ASSET_CATEGORIES.CACHE, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 203,
    backupDefault: false, lifecycle: { backup: 'excluded', restore: 'none' },
    description: 'Downloaded video cache.',
  }),
  entry({
    id: 'downloads', type: ASSET_TYPES.DIRECTORY, pathRules: ['downloads'],
    category: ASSET_CATEGORIES.CACHE, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 204,
    backupDefault: false, lifecycle: { backup: 'excluded', restore: 'none' },
    description: 'Media download artifacts.',
  }),
  entry({
    id: 'logs', type: ASSET_TYPES.DIRECTORY, pathRules: ['logs'],
    category: ASSET_CATEGORIES.TEMP, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 205,
    backupDefault: false, lifecycle: { backup: 'excluded', restore: 'none' },
    description: 'Runtime logs (temporary).',
  }),
  ...['boot-diag.log', 'server.stdout.log', 'server.stderr.log'].map((name, index) => entry({
    id: `temp-${name.replace(/[^a-z0-9]+/gi, '-')}`, type: ASSET_TYPES.FILE, pathRules: [name],
    category: ASSET_CATEGORIES.TEMP, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 206 + index,
    backupDefault: false, lifecycle: { backup: 'excluded', restore: 'none' },
    description: `Runtime log ${name} (temporary).`,
  })),
  entry({
    id: 'instance-lock', type: ASSET_TYPES.FILE, pathRules: ['amadeus.lock'],
    category: ASSET_CATEGORIES.TEMP, integrity: ASSET_INTEGRITY.SHA256_FILE, restoreOrder: 207,
    backupDefault: false, lifecycle: { backup: 'excluded', restore: 'none' },
    description: 'Runtime instance lock (temporary; never restored).',
  }),
  entry({
    id: 'backups', type: ASSET_TYPES.DIRECTORY, pathRules: ['backups'],
    category: ASSET_CATEGORIES.EXCLUDED, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 300,
    backupDefault: false, lifecycle: { backup: 'excluded', restore: 'none', retention: 'lifecycle-backups' },
    description: 'Historical backup/archive directory (excluded to avoid recursive snapshots).',
  }),
  entry({
    id: 'electron-user-data', type: ASSET_TYPES.DIRECTORY, pathRules: ['electron-user-data', 'electron-ui-user-data', 'external-agent-control'],
    category: ASSET_CATEGORIES.OWNER_PENDING, integrity: ASSET_INTEGRITY.SHA256_DIR, restoreOrder: 301,
    backupDefault: false, lifecycle: { backup: 'owner-pending', restore: 'none', note: 'Client-state directories; OWNER decision required before backup/migration.' },
    description: 'Electron client state / external agent control state (owner decision pending).',
  }),
]);

const VALID_CATEGORIES = new Set(Object.values(ASSET_CATEGORIES));
const VALID_TYPES = new Set(Object.values(ASSET_TYPES));
const VALID_INTEGRITY = new Set(Object.values(ASSET_INTEGRITY));

export function validateBackupAssetManifest(manifest = BACKUP_ASSET_MANIFEST) {
  const issues = [];
  if (!Array.isArray(manifest) || manifest.length === 0) {
    return { ok: false, issues: ['manifest must be a non-empty array'] };
  }
  const ids = new Set();
  for (const item of manifest) {
    const where = item?.id ?? '<missing-id>';
    if (!item || typeof item !== 'object') { issues.push(`${where}: not an object`); continue; }
    if (typeof item.id !== 'string' || !item.id) issues.push(`${where}: invalid id`);
    if (ids.has(item.id)) issues.push(`${where}: duplicate id`);
    ids.add(item.id);
    if (!VALID_TYPES.has(item.type)) issues.push(`${where}: invalid type ${item.type}`);
    if (!Array.isArray(item.pathRules) || item.pathRules.length === 0) issues.push(`${where}: pathRules required`);
    if (!VALID_CATEGORIES.has(item.category)) issues.push(`${where}: invalid category ${item.category}`);
    if (!VALID_INTEGRITY.has(item.integrity)) issues.push(`${where}: invalid integrity ${item.integrity}`);
    if (!Number.isFinite(item.restoreOrder) || item.restoreOrder < 0) issues.push(`${where}: invalid restoreOrder`);
    if (!item.lifecycle || typeof item.lifecycle !== 'object') issues.push(`${where}: lifecycle required`);
    if (!item.description) issues.push(`${where}: description required`);
    if (item.type === ASSET_TYPES.CREDENTIAL_PATH && item.contentPolicy !== 'never-read') {
      issues.push(`${where}: credential asset must use contentPolicy=never-read`);
    }
  }
  return { ok: issues.length === 0, issues, entries: manifest.length };
}

export function assetRuleMatches(pattern, relativePath) {
  const rel = String(relativePath ?? '').replaceAll('\\', '/');
  const rule = String(pattern ?? '').replaceAll('\\', '/');
  if (rule.endsWith('/**')) {
    const prefix = rule.slice(0, -3);
    return rel === prefix || rel.startsWith(`${prefix}/`);
  }
  if (!rule.includes('*')) return rel === rule;
  const escaped = rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*');
  return new RegExp(`^${escaped}$`).test(rel);
}

/** Resolve an entry to concrete paths under dataDir (existence only; never reads content). */
export function resolveAssetInstances(asset, dataDir) {
  const root = path.resolve(String(dataDir ?? '.'));
  const results = [];
  for (const rule of asset.pathRules) {
    const normalizedRule = String(rule).replaceAll('\\', '/');
    const isTreeRule = normalizedRule.endsWith('/**');
    const hasGlob = normalizedRule.includes('*') && !isTreeRule;
    if (hasGlob) {
      const dirPart = path.posix.dirname(normalizedRule);
      const baseDir = dirPart === '.' ? root : path.join(root, dirPart);
      let names = [];
      try { names = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { names = []; }
      for (const direntry of names.sort((a, b) => a.name.localeCompare(b.name))) {
        if (direntry.isDirectory()) continue;
        const rel = dirPart === '.' ? direntry.name : `${dirPart}/${direntry.name}`;
        if (!assetRuleMatches(normalizedRule, rel)) continue;
        const absolute = path.join(root, rel);
        results.push({ relativePath: rel, absolute, exists: true, isDirectory: false });
      }
      if (results.length === 0) {
        results.push({ relativePath: normalizedRule, absolute: path.join(root, normalizedRule), exists: false, isDirectory: false });
      }
      continue;
    }
    const isDirRule = asset.type === ASSET_TYPES.DIRECTORY
      || isTreeRule
      || asset.pathRules.length > 1 && asset.id === 'electron-user-data';
    const relativePath = isTreeRule ? normalizedRule.slice(0, -3) : normalizedRule;
    const absolute = path.join(root, relativePath);
    let exists = false;
    let isDirectory = false;
    try {
      const stat = fs.statSync(absolute);
      exists = true;
      isDirectory = stat.isDirectory();
    } catch { exists = false; }
    if (!isDirRule && exists && isDirectory) {
      // pathRules for root metadata may be a file; keep directory info for verification.
      results.push({ relativePath, absolute, exists, isDirectory: true });
    } else {
      results.push({ relativePath, absolute, exists, isDirectory: exists ? isDirectory : isDirRule });
    }
  }
  return results;
}

/**
 * Resolve manifest to concrete assets. By default selects entries with
 * backupDefault=true and any path that exists (plus credential path metadata).
 */
export function resolveBackupAssets({
  dataDir, categories = null, includeNonDefault = false, includeAll = false,
} = {}) {
  const root = path.resolve(String(dataDir ?? '.'));
  const wanted = categories ? new Set(categories) : null;
  const assets = [];
  for (const asset of BACKUP_ASSET_MANIFEST) {
    if (wanted && !wanted.has(asset.category)) continue;
    const credentialMetadata = asset.contentPolicy === 'never-read';
    if (!includeAll && !includeNonDefault && !asset.backupDefault && !credentialMetadata) {
      // Credential paths remain in the manifest as metadata only; owner/cache
      // assets are included only with explicit includeAll/category selection.
      if (wanted && wanted.has(asset.category)) {
        // explicit category selection: include metadata even if backupDefault=false
      } else {
        continue;
      }
    }
    const instances = resolveAssetInstances(asset, root);
    let emittedAny = false;
    for (const instance of instances) {
      if (!instance.exists && !includeAll && !credentialMetadata && !(wanted && wanted.has(asset.category))) continue;
      assets.push({
        ...asset,
        relativePath: instance.relativePath,
        absolute: instance.absolute,
        exists: instance.exists,
        isDirectory: instance.isDirectory,
      });
      emittedAny = true;
    }
    if (!emittedAny && (includeAll || (wanted && wanted.has(asset.category)))) {
      const instance = instances[0] ?? { relativePath: asset.pathRules[0], absolute: path.join(root, asset.pathRules[0]), exists: false, isDirectory: asset.type === ASSET_TYPES.DIRECTORY };
      assets.push({ ...asset, relativePath: instance.relativePath, absolute: instance.absolute, exists: false, isDirectory: instance.isDirectory });
    }
  }
  return assets.sort((a, b) => (a.restoreOrder - b.restoreOrder) || a.relativePath.localeCompare(b.relativePath));
}

export function sha256File(file) {
  const hash = createHash('sha256');
  const bytes = fs.statSync(file).size;
  // Stream large files to avoid loading multi-GB databases into memory.
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  return { sha256: hash.digest('hex'), bytes };
}

export function sha256Directory(dir) {
  const root = path.resolve(dir);
  const entries = [];
  const walk = (current, prefix) => {
    const list = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of list) {
      const absolute = path.join(current, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) { walk(absolute, rel); continue; }
      if (!item.isFile()) continue;
      const { sha256, bytes } = sha256File(absolute);
      entries.push({ path: rel, bytes, sha256 });
    }
  };
  walk(root, '');
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const hash = createHash('sha256');
  let bytes = 0;
  for (const item of entries) {
    hash.update(`${item.path}\u0000${item.bytes}\u0000${item.sha256}\n`);
    bytes += item.bytes;
  }
  return { sha256: hash.digest('hex'), bytes, files: entries.length, entries };
}

export function inspectSqliteSnapshot(file, { cleanupSidecars = true } = {}) {
  const resolved = path.resolve(file);
  let db = null;
  try {
    db = openDatabase({ file: resolved, readOnly: true, create: false });
    const integrity = integrityCheck(db);
    const counts = tableCounts(db);
    const userVersion = Number(db.prepare('pragma user_version').get().user_version);
    return { ok: integrity.ok, integrity: integrity.result, userVersion, tables: Object.keys(counts).length, counts };
  } finally {
    try { db?.close(); } catch { /* verify handle */ }
    if (cleanupSidecars) {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try { fs.rmSync(`${resolved}${suffix}`, { force: true }); } catch { /* ignore */ }
      }
    }
  }
}

/** Compute manifest record for one concrete asset instance. */
export function describeAssetForManifest(asset, { dataDir = null } = {}) {
  const absolute = asset.absolute ?? (dataDir ? path.join(path.resolve(dataDir), asset.relativePath) : null);
  const base = {
    id: asset.id,
    type: asset.type,
    category: asset.category,
    pathRules: [...asset.pathRules],
    relativePath: asset.relativePath,
    restoreOrder: asset.restoreOrder,
    lifecycle: { ...asset.lifecycle },
    contentPolicy: asset.contentPolicy ?? 'copy',
    present: false,
    backedUp: false,
    integrity: { mode: asset.integrity },
  };
  if (!absolute) return base;
  let exists = false;
  try { exists = fs.existsSync(absolute); } catch { exists = false; }
  if (!exists) return base;

  if (asset.contentPolicy === 'never-read' || asset.integrity === ASSET_INTEGRITY.METADATA_ONLY) {
    // Path metadata only: stat/existence, never open/read bytes.
    let kind = 'file';
    try { kind = fs.statSync(absolute).isDirectory() ? 'directory' : 'file'; } catch { /* absent race */ }
    return { ...base, present: true, backedUp: false, integrity: { mode: ASSET_INTEGRITY.METADATA_ONLY, metadataOnly: true }, kind };
  }

  let stat;
  try { stat = fs.statSync(absolute); } catch { return base; }
  if (stat.isDirectory()) {
    const hashed = sha256Directory(absolute);
    return {
      ...base,
      present: true,
      backedUp: true,
      type: ASSET_TYPES.DIRECTORY,
      kind: 'directory',
      integrity: {
        mode: ASSET_INTEGRITY.SHA256_DIR,
        sha256: hashed.sha256,
        bytes: hashed.bytes,
        files: hashed.files,
        entries: hashed.entries,
      },
    };
  }
  const hashed = sha256File(absolute);
  const record = {
    ...base,
    present: true,
    backedUp: true,
    kind: 'file',
    integrity: {
      mode: asset.type === ASSET_TYPES.SQLITE ? ASSET_INTEGRITY.SHA256_FILE : ASSET_INTEGRITY.SHA256_FILE,
      sha256: hashed.sha256,
      bytes: hashed.bytes,
    },
  };
  if (asset.type === ASSET_TYPES.SQLITE) {
    const sqlite = inspectSqliteSnapshot(absolute);
    record.sqlite = {
      integrity: sqlite.integrity,
      userVersion: sqlite.userVersion,
      tables: sqlite.tables,
      counts: sqlite.counts,
    };
    if (!sqlite.ok) throw new Error(`sqlite integrity_check failed for ${asset.relativePath}: ${sqlite.integrity}`);
  }
  return record;
}

/**
 * Verify a backup snapshot directory against its archive manifest.
 * Strict: every asset marked present/backedUp must exist and match SHA-256;
 * SQLite assets must pass integrity/table count/size checks; credential assets
 * must not have content in the snapshot.
 */
export function verifySnapshotManifest(manifest, { directory, requireAssets = true } = {}) {
  const root = path.resolve(String(directory ?? '.'));
  const problems = [];
  if (!manifest || manifest.schemaVersion !== BACKUP_ARCHIVE_SCHEMA_VERSION) {
    return { ok: false, problems: [`unsupported manifest schemaVersion: ${manifest?.schemaVersion}`], assets: [] };
  }
  if (!Array.isArray(manifest.assets) || (requireAssets && manifest.assets.length === 0)) {
    return { ok: false, problems: ['manifest.assets missing'], assets: [] };
  }
  const checked = [];
  for (const asset of manifest.assets) {
    const rel = String(asset.relativePath ?? '');
    const file = path.join(root, rel);
    if (asset.contentPolicy === 'never-read' || asset.integrity?.mode === ASSET_INTEGRITY.METADATA_ONLY) {
      if (asset.backedUp) problems.push(`${asset.id}: credential/metadata asset must not be backed up`);
      if (fs.existsSync(file) && asset.contentPolicy === 'never-read') {
        problems.push(`${asset.id}: credential content must not exist in snapshot`);
      }
      checked.push({ id: asset.id, relativePath: rel, type: 'metadata-only', ok: true });
      continue;
    }
    if (!asset.present) { checked.push({ id: asset.id, relativePath: rel, type: asset.type, skipped: 'absent-at-backup' }); continue; }
    if (!fs.existsSync(file)) {
      problems.push(`${asset.id}: missing asset ${rel}`);
      checked.push({ id: asset.id, relativePath: rel, type: asset.type, ok: false, reason: 'missing' });
      continue;
    }
    const integrity = asset.integrity ?? {};
    if (asset.type === ASSET_TYPES.DIRECTORY || integrity.mode === ASSET_INTEGRITY.SHA256_DIR) {
      let stat = null;
      try { stat = fs.statSync(file); } catch { stat = null; }
      if (!stat?.isDirectory()) { problems.push(`${asset.id}: expected directory ${rel}`); continue; }
      const hashed = sha256Directory(file);
      const same = hashed.sha256 === integrity.sha256
        && hashed.bytes === integrity.bytes
        && (integrity.files === undefined || hashed.files === integrity.files);
      if (!same) problems.push(`${asset.id}: directory sha256 mismatch (${rel})`);
      let entriesOk = true;
      if (Array.isArray(integrity.entries)) {
        const recorded = new Map(integrity.entries.map(item => [item.path, item]));
        if (hashed.entries.length !== recorded.size) entriesOk = false;
        for (const item of hashed.entries) {
          const expected = recorded.get(item.path);
          if (!expected || expected.sha256 !== item.sha256 || expected.bytes !== item.bytes) { entriesOk = false; break; }
        }
      }
      if (!entriesOk) problems.push(`${asset.id}: directory file digest list mismatch (${rel})`);
      checked.push({ id: asset.id, relativePath: rel, type: 'directory', ok: same && entriesOk, files: hashed.files });
      continue;
    }
    // file / sqlite
    let stat = null;
    try { stat = fs.statSync(file); } catch { stat = null; }
    if (!stat?.isFile()) { problems.push(`${asset.id}: expected file ${rel}`); continue; }
    if (integrity.bytes !== undefined && stat.size !== Number(integrity.bytes)) {
      problems.push(`${asset.id}: size mismatch ${rel} expected ${integrity.bytes} got ${stat.size}`);
    }
    const hashed = sha256File(file);
    if (integrity.sha256 !== hashed.sha256) {
      problems.push(`${asset.id}: sha256 mismatch ${rel}`);
    }
    if (asset.type === ASSET_TYPES.SQLITE) {
      if (hashed.bytes !== integrity.bytes) problems.push(`${asset.id}: sqlite bytes mismatch ${rel}`);
      let info;
      try { info = inspectSqliteSnapshot(file); }
      catch (error) {
        problems.push(`${asset.id}: sqlite open/integrity failed ${rel}: ${error?.message ?? error}`);
        checked.push({ id: asset.id, relativePath: rel, type: 'sqlite', ok: false });
        continue;
      }
      if (info.integrity !== 'ok') problems.push(`${asset.id}: sqlite integrity_check failed (${info.integrity})`);
      if (asset.sqlite) {
        if (asset.sqlite.userVersion !== undefined && info.userVersion !== Number(asset.sqlite.userVersion)) {
          problems.push(`${asset.id}: user_version mismatch expected ${asset.sqlite.userVersion} got ${info.userVersion}`);
        }
        for (const [table, count] of Object.entries(asset.sqlite.counts ?? {})) {
          if (typeof count !== 'number') continue;
          if (Number(info.counts[table]) !== count) {
            problems.push(`${asset.id}: table count mismatch ${table} expected ${count} got ${info.counts[table]}`);
          }
        }
      }
      checked.push({ id: asset.id, relativePath: rel, type: 'sqlite', ok: true, integrity: info.integrity, tables: info.tables, counts: info.counts });
      continue;
    }
    checked.push({ id: asset.id, relativePath: rel, type: asset.type, ok: true, sha256: hashed.sha256, bytes: hashed.bytes });
  }
  return { ok: problems.length === 0, problems, assets: checked };
}

/** Legacy v1 manifest verification (backup-data schemaVersion 1) for read compatibility. */
export function verifyLegacySnapshotManifest(manifest, { directory } = {}) {
  const root = path.resolve(String(directory ?? '.'));
  const problems = [];
  const warnings = ['legacy-manifest-v1: directory/file hash coverage limited to recorded fields'];
  for (const [name, info] of Object.entries(manifest.db ?? {})) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) { problems.push(`missing db ${name}`); continue; }
    let inspected;
    try { inspected = inspectSqliteSnapshot(file); }
    catch (error) { problems.push(`db ${name} open failed: ${error?.message ?? error}`); continue; }
    if (inspected.integrity !== 'ok') problems.push(`db ${name} integrity=${inspected.integrity}`);
    if (info.snapshotBytes !== undefined && fs.statSync(file).size !== info.snapshotBytes) problems.push(`db ${name} size mismatch`);
    if (info.sha256 !== undefined && sha256File(file).sha256 !== info.sha256) problems.push(`db ${name} sha256 mismatch`);
    for (const [table, expected] of Object.entries(info.counts ?? {})) {
      if (typeof expected !== 'number') continue;
      if (Number(inspected.counts[table]) !== expected) problems.push(`db ${name} table ${table} count mismatch`);
    }
  }
  for (const info of manifest.files ?? []) {
    const file = path.join(root, info.name);
    if (!fs.existsSync(file)) { problems.push(`missing file ${info.name}`); continue; }
    if (info.sha256 && sha256File(file).sha256 !== info.sha256) problems.push(`file ${info.name} sha256 mismatch`);
    if (info.bytes !== undefined && fs.statSync(file).size !== info.bytes) problems.push(`file ${info.name} size mismatch`);
  }
  for (const info of manifest.dirs ?? []) {
    const dir = path.join(root, info.name);
    if (!fs.existsSync(dir)) { problems.push(`missing dir ${info.name}`); continue; }
    const hashed = sha256Directory(dir);
    if (info.files !== undefined && hashed.files !== info.files) problems.push(`dir ${info.name} files mismatch`);
    if (info.bytes !== undefined && hashed.bytes !== info.bytes) problems.push(`dir ${info.name} bytes mismatch`);
  }
  return { ok: problems.length === 0, problems, warnings, legacy: true };
}
