// 归档文件格式（S5）：删除前先落盘的可恢复副本。
//
// 每次运行一个目录：<dataDir>/<archiveDir>/<runId>/
//   manifest.json          运行级元数据（策略、行数、字节、sha256、完成状态）
//   <item-id>.jsonl        每个清理项一个文件，逐行是原始行的 JSON（含 rowid + 全部列）
//
// 约束：
// - 追加写 + fsync，manifest 最后写；manifest 缺失 = 归档未完成，**不得**据此删除；
// - 行内容是库里的原值（含配置历史里的 effective_json），因此归档目录必须与数据目录
//   同等保护（默认在 data/ 下，受同一访问控制）；
// - restoreArchive 只按 manifest 恢复，按表插入（INSERT OR REPLACE），冲突时报告。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { appendDurableSync, writeDurableFileSync } from '../fs-atomic.js';

export const ARCHIVE_FORMAT = 1;

export const archiveRunDir = (dataDir, archiveDir, runId) => path.join(path.resolve(dataDir), archiveDir, String(runId));
export const archiveManifestFile = dir => path.join(dir, 'manifest.json');
export const archiveItemFile = (dir, itemId) => path.join(dir, `${String(itemId).replace(/[^a-z0-9_.-]/gi, '_')}.jsonl`);

export function createArchiveRun({ dataDir, archiveDir, runId, meta = {} }) {
  const dir = archiveRunDir(dataDir, archiveDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    formatVersion: ARCHIVE_FORMAT,
    runId: String(runId),
    createdAt: Date.now(),
    state: 'open',
    meta,
    items: {},
  };
  writeManifest(dir, manifest);
  return { dir, manifest };
}

function writeManifest(dir, manifest) {
  const file = archiveManifestFile(dir);
  // Durable atomic replace: temp file + fsync + rename + directory fsync.
  writeDurableFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
}

/** BLOB 列的归档编码：node:sqlite 返回 Uint8Array，JSON.stringify 会退化成数字下标对象。 */
function encodeRow(row, table) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Uint8Array) out[key] = { __blob: Buffer.from(value).toString('base64') };
    else out[key] = value;
  }
  out.__table = table;
  return out;
}

function decodeRow(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === '__table' || key === '__rowid') continue;
    if (value && typeof value === 'object' && typeof value.__blob === 'string') out[key] = Buffer.from(value.__blob, 'base64');
    else if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) out[key] = Buffer.from(value.data);
    else out[key] = value;
  }
  return out;
}

/** 追加一批行（返回本次写入的字节数与 sha256，写进 manifest 便于事后校验）。 */
export function appendArchiveBatch(dir, itemId, rows, { table, at = Date.now() } = {}) {
  if (!rows.length) return { rows: 0, bytes: 0 };
  const file = archiveItemFile(dir, itemId);
  const body = rows.map(row => JSON.stringify(encodeRow(row, table))).join('\n') + '\n';
  // Append + fsync before the caller deletes the source rows: a crash leaves
  // either rows only (safe) or rows + a redundant archive copy (also safe).
  appendDurableSync(file, body, { mode: 0o600 });
  return { rows: rows.length, bytes: Buffer.byteLength(body), file, sha256: createHash('sha256').update(body).digest('hex'), table, at };
}

/** 更新 manifest 里某一项的累计信息（每批一次，保证中断后能看到已归档多少）。 */
export function recordArchiveProgress(dir, itemId, { rows = 0, bytes = 0, table = null } = {}) {
  const manifest = readManifest(dir);
  if (!manifest) return null;
  const entry = manifest.items[itemId] ?? { table, rows: 0, bytes: 0, batches: 0 };
  entry.rows += rows;
  entry.bytes += bytes;
  entry.batches += 1;
  entry.table = table ?? entry.table;
  entry.updatedAt = Date.now();
  manifest.items[itemId] = entry;
  writeManifest(dir, manifest);
  return entry;
}

export function closeArchiveRun(dir, { state = 'completed', summary = null } = {}) {
  const manifest = readManifest(dir);
  if (!manifest) return null;
  manifest.state = state;
  manifest.closedAt = Date.now();
  if (summary) manifest.summary = summary;
  writeManifest(dir, manifest);
  return manifest;
}

export function readManifest(dir) {
  try { return JSON.parse(fs.readFileSync(archiveManifestFile(dir), 'utf8')); }
  catch { return null; }
}

/** 列出归档运行（CLI/HTTP 用）。 */
export function listArchiveRuns(dataDir, archiveDir) {
  const root = path.join(path.resolve(dataDir), archiveDir);
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); }
  catch { return []; }
  return names.map(name => {
    const dir = path.join(root, name);
    const manifest = readManifest(dir);
    return {
      runId: name,
      dir,
      state: manifest?.state ?? 'unknown',
      createdAt: manifest?.createdAt ?? null,
      items: manifest ? Object.keys(manifest.items).length : 0,
      rows: manifest ? Object.values(manifest.items).reduce((sum, item) => sum + (item.rows ?? 0), 0) : 0,
      bytes: manifest ? Object.values(manifest.items).reduce((sum, item) => sum + (item.bytes ?? 0), 0) : 0,
    };
  }).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

/**
 * 从归档恢复。只按 manifest 顺序、按表插入；遇到主键冲突用 INSERT OR REPLACE
 * 并计数，最后返回逐表结果。表不存在或列不匹配时报告而不是静默跳过。
 */
export function restoreArchiveRun({ db, dir, only = null } = {}) {
  const manifest = readManifest(dir);
  if (!manifest) return { ok: false, reason: 'manifest-missing', dir };
  if (manifest.state === 'open') return { ok: false, reason: 'archive-incomplete', dir, hint: '归档未完成（可能是中断），不自动恢复' };
  const tables = new Map();
  for (const [itemId, item] of Object.entries(manifest.items)) {
    if (only && !only.includes(itemId)) continue;
    const file = archiveItemFile(dir, itemId);
    if (!fs.existsSync(file)) continue;
    let restored = 0, replaced = 0, failed = 0;
    const errors = [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { failed += 1; errors.push('invalid-json'); continue; }
      const table = row.__table ?? item.table;
      const values = decodeRow(row);
      const columns = Object.keys(values);
      if (!table || !columns.length) { failed += 1; errors.push('missing-table-or-columns'); continue; }
      try {
        const exists = db.prepare(`select count(*) as c from "${table}" where rowid = ?`).get(row.__rowid ?? -1).c;
        db.prepare(`insert or replace into "${table}" (${columns.map(name => `"${name}"`).join(', ')}) values (${columns.map(() => '?').join(', ')})`)
          .run(...columns.map(name => values[name]));
        if (Number(exists) > 0) replaced += 1; else restored += 1;
      } catch (error) { failed += 1; if (errors.length < 5) errors.push(String(error?.message ?? error)); }
    }
    const entry = tables.get(item.table) ?? { table: item.table, restored: 0, replaced: 0, failed: 0, errors: [] };
    entry.restored += restored;
    entry.replaced += replaced;
    entry.failed += failed;
    entry.errors.push(...errors.slice(0, 5));
    tables.set(item.table, entry);
  }
  return { ok: [...tables.values()].every(item => item.failed === 0), dir, runId: manifest.runId, tables: [...tables.values()] };
}
