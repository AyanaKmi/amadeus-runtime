// Read-only per-domain file/media asset lifecycle inventory (dry-run only).
//
// No central GC: each domain keeps its own storage, authorization, TTL and
// deletion rules. This module only reports counts and dry-run candidates so the
// lifecycle view can explain what each domain holds and what is protected.
// It never writes, creates directories, acquires leases, recovers pending files
// or deletes anything. Active/in-flight and unknown/pending records are never
// listed as candidates.
import fs from 'node:fs';
import path from 'node:path';
import {
  checkedDirectorySync,
  regularFileStatSync,
  readRegularFileSync,
  resolveWithin,
  isPathBoundaryError
} from '../../capabilities/files/path-boundary.js';

const DAY = 86400000;
const FILE_ID = /^file_[a-f0-9]{32}$/;
const ARTIFACT_ID = /^artifact_[a-f0-9]{64}$/;
const MEDIA_ID = /^media_[a-f0-9]{32}$/;
const REQUEST_ID = /^[a-f0-9-]{36}$/;
const DSH_ACTIVE = new Set(['proposed', 'reviewing', 'queued', 'running', 'inspecting', 'delivery_queued', 'delivering']);
const JOB_TERMINAL = new Set(['reported', 'failed', 'report-failed', 'interrupted']);
const MAX_FILE_BYTES = 25 * 1048576;

function blank(domain, root) {
  return { domain, root, present: false, objects: 0, bytes: 0, candidates: [], protected: [], blocked: [], truncated: false };
}

function openRoot(root) {
  try {
    checkedDirectorySync(root);
    return { ok: true };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { ok: false, present: false };
    if (isPathBoundaryError(error)) return { ok: false, present: true, unsafe: true, reason: 'unsafe-root' };
    return { ok: false, present: true, unsafe: true, reason: error?.code || 'unavailable' };
  }
}

function finishRoot(result, opened) {
  result.present = opened.present === true;
  if (opened.unsafe) result.blocked.push({ domain: result.domain, reason: opened.reason || 'unsafe-root' });
  return result;
}

function statOrNull(target) {
  try { return fs.lstatSync(target); } catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null; throw error; }
}

function readJson(file, maxBytes = 65536) {
  return JSON.parse(readRegularFileSync(file, { maxBytes }).toString('utf8'));
}

function scanSharedFiles(dataDir, now, limit) {
  const root = path.join(dataDir, 'files');
  const result = blank('shared-files', 'files');
  const opened = openRoot(root);
  if (!opened.ok) return finishRoot(result, opened);
  result.present = true;
  const entries = fs.readdirSync(root, { withFileTypes: true });
  if (entries.length > limit) result.truncated = true;
  for (const entry of entries.slice(0, limit)) {
    if (!FILE_ID.test(entry.name)) { result.blocked.push({ domain: 'shared-files', name: entry.name.slice(0, 80), reason: 'unexpected-entry' }); continue; }
    const id = entry.name, object = path.join(root, id);
    try {
      if (!entry.isDirectory() || entry.isSymbolicLink()) { result.blocked.push({ domain: 'shared-files', id, reason: 'unsafe-entry' }); continue; }
      checkedDirectorySync(object);
      const meta = readJson(path.join(object, 'metadata.json'), 4096);
      if (!meta || meta.id !== id || typeof meta.name !== 'string' || !Number.isSafeInteger(meta.size) || meta.size < 0
        || typeof meta.ownerId !== 'string' || !Number.isSafeInteger(meta.expiresAt)) {
        result.blocked.push({ domain: 'shared-files', id, reason: 'invalid-metadata' }); continue;
      }
      const payload = regularFileStatSync(path.join(object, 'payload.bin'), { maxBytes: MAX_FILE_BYTES });
      if (payload.size !== meta.size) { result.blocked.push({ domain: 'shared-files', id, reason: 'size-mismatch' }); continue; }
      result.objects += 1; result.bytes += meta.size;
      if (meta.expiresAt <= now) result.candidates.push({ domain: 'shared-files', id, bytes: meta.size, expiresAt: meta.expiresAt, reason: 'expired-file-ref' });
      else result.protected.push({ domain: 'shared-files', id, reason: 'ttl-active' });
    } catch (error) { result.blocked.push({ domain: 'shared-files', id, reason: error?.code || 'unsafe' }); }
  }
  return result;
}

function scanArtifacts(dataDir, now, limit) {
  const root = path.join(dataDir, 'artifacts');
  const result = blank('artifacts', 'artifacts');
  const opened = openRoot(root);
  if (!opened.ok) return finishRoot(result, opened);
  result.present = true;
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const seen = entries.filter(entry => entry.name !== '.lifecycle.lock');
  if (seen.length > limit) result.truncated = true;
  for (const entry of seen.slice(0, limit)) {
    if (!ARTIFACT_ID.test(entry.name)) { result.blocked.push({ domain: 'artifacts', name: entry.name.slice(0, 80), reason: 'unexpected-entry' }); continue; }
    const id = entry.name, object = path.join(root, id);
    try {
      if (!entry.isDirectory() || entry.isSymbolicLink()) { result.blocked.push({ domain: 'artifacts', id, reason: 'unsafe-entry' }); continue; }
      checkedDirectorySync(object);
      const metaPath = path.join(object, 'metadata.json');
      const hasMeta = Boolean(statOrNull(metaPath)), hasPendingMeta = Boolean(statOrNull(metaPath + '.pending'));
      if (hasMeta && hasPendingMeta) { result.blocked.push({ domain: 'artifacts', id, reason: 'inconsistent-metadata' }); continue; }
      if (!hasMeta && !hasPendingMeta) { result.blocked.push({ domain: 'artifacts', id, reason: 'metadata-missing' }); continue; }
      const record = readJson(hasMeta ? metaPath : metaPath + '.pending', 8192);
      if (!record || record.id !== id || typeof record.ownerId !== 'string' || typeof record.name !== 'string'
        || !Number.isSafeInteger(record.size) || record.size < 0 || record.size > MAX_FILE_BYTES
        || !Number.isSafeInteger(record.expiresAt) || typeof record.digest !== 'string') {
        result.blocked.push({ domain: 'artifacts', id, reason: 'invalid-metadata' }); continue;
      }
      if (!hasMeta) {
        result.protected.push({ domain: 'artifacts', id, state: 'pending-metadata', reason: 'pending-metadata' }); continue;
      }
      const attemptStat = statOrNull(path.join(object, 'attempt.json'));
      const receiptPath = path.join(object, 'receipt.json');
      const receiptStat = statOrNull(receiptPath);
      const pendingReceipt = statOrNull(receiptPath + '.pending');
      if (pendingReceipt) {
        result.protected.push({ domain: 'artifacts', id, state: 'pending-receipt', reason: 'pending-receipt' }); continue;
      }
      if (attemptStat && (!attemptStat.isFile() || attemptStat.isSymbolicLink() || attemptStat.nlink !== 1 || attemptStat.size > 8192)) {
        result.blocked.push({ domain: 'artifacts', id, reason: 'unsafe-attempt' }); continue;
      }
      let receipt = null;
      if (receiptStat) {
        if (!attemptStat) { result.blocked.push({ domain: 'artifacts', id, reason: 'receipt-without-attempt' }); continue; }
        receipt = readJson(receiptPath, 8192);
        if (!receipt || !['sent', 'unknown'].includes(receipt.state)) { result.blocked.push({ domain: 'artifacts', id, reason: 'invalid-receipt' }); continue; }
        if (receipt.state === 'unknown') {
          result.protected.push({ domain: 'artifacts', id, state: 'unknown', reason: 'unknown-receipt' }); continue;
        }
      } else if (attemptStat) {
        result.protected.push({ domain: 'artifacts', id, state: 'unknown', reason: 'attempt-without-receipt' }); continue;
      }
      const state = receipt ? 'sent' : 'registered';
      const archivePath = path.join(object, 'archive.json');
      let archived = null;
      if (statOrNull(archivePath)) {
        archived = readJson(archivePath, 8192);
        if (!archived || archived.id !== id || archived.ownerId !== record.ownerId || archived.digest !== record.digest
          || archived.size !== record.size || typeof archived.rootDigest !== 'string' || !Number.isSafeInteger(archived.at)
          || !['sent', 'expired'].includes(archived.state)
          || (archived.state === 'sent' ? state !== 'sent' : state !== 'registered' || record.expiresAt > now)) {
          result.blocked.push({ domain: 'artifacts', id, reason: 'unsafe-archive-marker' }); continue;
        }
      }
      const payloadStat = statOrNull(path.join(object, 'payload.bin'));
      if (payloadStat) {
        regularFileStatSync(path.join(object, 'payload.bin'), { maxBytes: record.size });
        if (payloadStat.size !== record.size) { result.blocked.push({ domain: 'artifacts', id, reason: 'size-mismatch' }); continue; }
        result.objects += 1; result.bytes += record.size;
        if (state === 'sent' && (!archived || record.expiresAt <= now)) {
          result.candidates.push({ domain: 'artifacts', id, bytes: record.size, state, expiresAt: record.expiresAt,
            reason: archived ? 'sent-archived-reclaim' : 'sent-unarchived-archive' });
        } else if (state === 'registered' && record.expiresAt <= now) {
          result.candidates.push({ domain: 'artifacts', id, bytes: record.size, state, expiresAt: record.expiresAt,
            reason: 'expired-registered-archive' });
        } else {
          result.protected.push({ domain: 'artifacts', id, state, reason: state === 'sent' ? 'sent-archived-within-ttl' : 'registered-within-ttl' });
        }
      } else if (state === 'registered' && !archived) {
        result.blocked.push({ domain: 'artifacts', id, reason: 'payload-missing' });
      } else {
        result.objects += 1; result.bytes += record.size;
        result.protected.push({ domain: 'artifacts', id, state, reason: 'archived-retained' });
      }
    } catch (error) { result.blocked.push({ domain: 'artifacts', id, reason: error?.code || 'unsafe' }); }
  }
  return result;
}

function scanArchive(archiveRoot, limit) {
  const result = blank('artifact-archive', 'artifactDelivery.archiveRoot');
  if (!archiveRoot) return { ...result, note: 'no-archive-root-configured' };
  const root = path.resolve(archiveRoot);
  const opened = openRoot(root);
  if (!opened.ok) return { ...finishRoot(result, opened), note: 'permanent-capped-archive' };
  result.present = true;
  let users = 0, objects = 0;
  const userEntries = fs.readdirSync(root, { withFileTypes: true });
  for (const user of userEntries) {
    if (user.name === '.archive.lock') continue;
    if (!user.isDirectory() || user.isSymbolicLink()) {
      result.blocked.push({ domain: 'artifact-archive', name: user.name.slice(0, 80), reason: 'unexpected-entry' }); continue;
    }
    const userPath = path.join(root, user.name);
    try { checkedDirectorySync(userPath); } catch { result.blocked.push({ domain: 'artifact-archive', name: user.name.slice(0, 80), reason: 'unsafe-entry' }); continue; }
    if (++users > 100000) { result.truncated = true; break; }
    for (const entry of fs.readdirSync(userPath, { withFileTypes: true })) {
      if (!ARTIFACT_ID.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) {
        result.blocked.push({ domain: 'artifact-archive', name: entry.name.slice(0, 80), reason: 'unexpected-entry' }); continue;
      }
      if (++objects > limit) { result.truncated = true; break; }
      const object = path.join(userPath, entry.name);
      try {
        checkedDirectorySync(object);
        const meta = readJson(path.join(object, 'metadata.json'), 8192);
        result.objects += 1;
        result.bytes += Number.isSafeInteger(meta?.size) && meta.size >= 0 ? meta.size : 0;
        result.protected.push({ domain: 'artifact-archive', id: entry.name, reason: 'permanent-archive' });
      } catch (error) {
        result.blocked.push({ domain: 'artifact-archive', id: entry.name, reason: error?.code || 'invalid-metadata' });
      }
    }
    if (result.truncated) break;
  }
  result.note = 'permanent-capped-archive; never auto-deleted';
  return result;
}

function scanMediaAssets(db, dataDir, now, limit) {
  const root = path.join(dataDir, 'media-assets');
  const result = blank('media-assets', 'media-assets');
  const opened = openRoot(root);
  if (opened.ok) result.present = true;
  else if (opened.present) { result.present = true; result.blocked.push({ domain: 'media-assets', reason: opened.reason || 'unsafe-root' }); }
  if (!db) return { ...result, dbAvailable: false, note: 'db-required-for-reference-safe-inventory' };
  try {
    const hasTable = name => Boolean(db.prepare("select name from sqlite_master where type='table' and name=?").get(name));
    if (!hasTable('media_assets') || !hasTable('media_asset_blobs') || !hasTable('media_asset_refs')) {
      return { ...result, dbAvailable: false, note: 'media-asset-tables-unavailable' };
    }
    result.dbAvailable = true;
    const assets = db.prepare("select id, byte_size, status, expires_at from media_assets where status in ('active','expired','purging') order by id limit ?").all(limit) ?? [];
    for (const asset of assets) {
      const held = Number(db.prepare("select count(*) as c from media_asset_refs where asset_id=? and state='held'").get(asset.id)?.c ?? 0);
      const expired = asset.expires_at !== null && asset.expires_at !== undefined && Number(asset.expires_at) <= now;
      const eligible = asset.status === 'expired' || asset.status === 'purging' || (asset.status === 'active' && expired);
      result.objects += 1; result.bytes += Number(asset.byte_size || 0);
      if (held > 0) {
        result.protected.push({ domain: 'media-assets', id: asset.id, status: asset.status,
          reason: asset.status === 'purging' ? 'purging-with-held-references' : 'held-references' });
      } else if (eligible) {
        result.candidates.push({ domain: 'media-assets', id: asset.id, bytes: Number(asset.byte_size || 0), status: asset.status,
          reason: asset.status === 'purging' ? 'purging-resume' : 'expired-asset' });
      } else {
        result.protected.push({ domain: 'media-assets', id: asset.id, status: asset.status, reason: 'ttl-active' });
      }
    }
    const orphans = db.prepare(`select b.content_hash, b.byte_size, b.state from media_asset_blobs b
      where b.state in ('live','purging') and b.expires_at is not null and b.expires_at <= ?
        and not exists (select 1 from media_assets a where a.content_hash = b.content_hash and a.status in ('active','expired'))
        and not exists (select 1 from media_asset_variants v where v.content_hash = b.content_hash and v.status in ('active','expired'))
      order by b.expires_at asc limit ?`).all(now, limit) ?? [];
    for (const blob of orphans) {
      result.candidates.push({ domain: 'media-assets', id: `blob:${String(blob.content_hash).slice(0, 12)}`,
        bytes: Number(blob.byte_size || 0), reason: blob.state === 'purging' ? 'orphan-blob-purging-resume' : 'orphan-blob-expired' });
    }
    result.note = 'DB logical bytes; referenced/UNKNOWN delivery assets are protected';
  } catch (error) {
    result.dbAvailable = false;
    result.blocked.push({ domain: 'media-assets', reason: error?.code || 'db-inventory-failed' });
  }
  return result;
}

function scanAvtoolMedia(dataDir, now, limit) {
  const root = path.join(dataDir, 'avtool', 'media');
  const result = blank('avtool-media', 'avtool/media');
  const opened = openRoot(root);
  if (!opened.ok) return finishRoot(result, opened);
  result.present = true;
  const entries = fs.readdirSync(root, { withFileTypes: true });
  if (entries.length > limit) result.truncated = true;
  for (const entry of entries.slice(0, limit)) {
    if (!MEDIA_ID.test(entry.name)) { result.blocked.push({ domain: 'avtool-media', name: entry.name.slice(0, 80), reason: 'unexpected-entry' }); continue; }
    const id = entry.name, object = path.join(root, id);
    try {
      if (!entry.isDirectory() || entry.isSymbolicLink()) { result.blocked.push({ domain: 'avtool-media', id, reason: 'unsafe-entry' }); continue; }
      checkedDirectorySync(object);
      const meta = readJson(path.join(object, 'metadata.json'), 8192);
      if (!meta || meta.mediaId !== id || typeof meta.name !== 'string' || meta.name.length > 160
        || !Number.isSafeInteger(meta.bytes) || meta.bytes < 0 || !Number.isSafeInteger(meta.expiresAt)) {
        result.blocked.push({ domain: 'avtool-media', id, reason: 'invalid-metadata' }); continue;
      }
      let payloadPath;
      try { payloadPath = resolveWithin(object, meta.name); } catch { result.blocked.push({ domain: 'avtool-media', id, reason: 'invalid-name' }); continue; }
      const payload = regularFileStatSync(payloadPath, { maxBytes: Number.isSafeInteger(meta.bytes) ? meta.bytes : 0 });
      if (payload.size !== meta.bytes) { result.blocked.push({ domain: 'avtool-media', id, reason: 'size-mismatch' }); continue; }
      result.objects += 1; result.bytes += meta.bytes;
      if (meta.expiresAt <= now) result.candidates.push({ domain: 'avtool-media', id, bytes: meta.bytes, expiresAt: meta.expiresAt, reason: 'expired-avtool-media' });
      else result.protected.push({ domain: 'avtool-media', id, reason: 'ttl-active' });
    } catch (error) { result.blocked.push({ domain: 'avtool-media', id, reason: error?.code || 'unsafe' }); }
  }
  return result;
}

function scanAvtoolJobs(dataDir, now, limit, jobRecordDays) {
  const root = path.join(dataDir, 'avtool', 'jobs');
  const result = blank('avtool-jobs', 'avtool/jobs');
  result.note = 'record retention only; job output directories are not deleted by lifecycle';
  const opened = openRoot(root);
  if (!opened.ok) return finishRoot(result, opened);
  result.present = true;
  const cutoff = now - Math.max(1, Number(jobRecordDays) || 30) * DAY;
  const entries = fs.readdirSync(root, { withFileTypes: true });
  if (entries.length > limit) result.truncated = true;
  for (const entry of entries.slice(0, limit)) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) {
      result.blocked.push({ domain: 'avtool-jobs', name: entry.name.slice(0, 80), reason: 'unexpected-entry' }); continue;
    }
    const id = entry.name.slice(0, -5);
    try {
      const record = readJson(path.join(root, entry.name), 1048576);
      if (!record || typeof record.state !== 'string') { result.blocked.push({ domain: 'avtool-jobs', id, reason: 'invalid-job-record' }); continue; }
      result.objects += 1;
      const terminal = JOB_TERMINAL.has(record.state) || (record.linkTaskId && record.state === 'done');
      const updatedAt = Number(record.updatedAt || 0);
      if (!terminal) {
        result.protected.push({ domain: 'avtool-jobs', id, state: record.state, reason: 'in-flight-job' });
      } else if (updatedAt < cutoff) {
        result.candidates.push({ domain: 'avtool-jobs', id, state: record.state, reason: 'expired-job-record' });
      } else {
        result.protected.push({ domain: 'avtool-jobs', id, state: record.state, reason: 'job-record-retained' });
      }
    } catch (error) { result.blocked.push({ domain: 'avtool-jobs', id, reason: error?.code || 'invalid-job-record' }); }
  }
  return result;
}

function scanDshArtifacts(dataDir, now, limit) {
  const root = path.join(dataDir, 'delegated-artifacts');
  const result = blank('dsh-delegated-artifacts', 'delegated-artifacts');
  result.note = 'removal is owned by DSH fallback service (revoked request maintenance); lifecycle only reports';
  const opened = openRoot(root);
  if (!opened.ok) return finishRoot(result, opened);
  result.present = true;
  let requests = null, storeReadable = false;
  try {
    const store = readJson(path.join(dataDir, 'dsh-fallback', 'state.json'), 8 * 1048576);
    if (Array.isArray(store?.requests)) {
      requests = new Map(store.requests.filter(item => item && typeof item.id === 'string').map(item => [item.id, item]));
      storeReadable = true;
    }
  } catch { storeReadable = false; }
  const entries = fs.readdirSync(root, { withFileTypes: true });
  if (entries.length > limit) result.truncated = true;
  for (const entry of entries.slice(0, limit)) {
    if (!REQUEST_ID.test(entry.name)) { result.blocked.push({ domain: 'dsh-delegated-artifacts', name: entry.name.slice(0, 80), reason: 'unexpected-entry' }); continue; }
    const id = entry.name, folder = path.join(root, id);
    try {
      if (!entry.isDirectory() || entry.isSymbolicLink()) { result.blocked.push({ domain: 'dsh-delegated-artifacts', id, reason: 'unsafe-entry' }); continue; }
      checkedDirectorySync(folder);
      let bytes = 0;
      for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!file.isFile() || file.isSymbolicLink()) { result.blocked.push({ domain: 'dsh-delegated-artifacts', id, name: file.name.slice(0, 80), reason: 'unsafe-entry' }); continue; }
        const stat = regularFileStatSync(path.join(folder, file.name), { maxBytes: 256 * 1024 });
        bytes += stat.size;
      }
      result.objects += 1; result.bytes += bytes;
      const request = requests?.get(id);
      if (!storeReadable || !request) {
        result.protected.push({ domain: 'dsh-delegated-artifacts', id, reason: 'unknown-request-state' });
      } else if (request.revoked === true) {
        result.candidates.push({ domain: 'dsh-delegated-artifacts', id, reason: 'revoked-request-artifacts' });
      } else if (DSH_ACTIVE.has(request.status) || request.status === 'delivery_unknown') {
        result.protected.push({ domain: 'dsh-delegated-artifacts', id, state: request.status, reason: 'in-flight-request' });
      } else {
        result.protected.push({ domain: 'dsh-delegated-artifacts', id, state: request.status || 'unknown', reason: 'request-retained' });
      }
    } catch (error) { result.blocked.push({ domain: 'dsh-delegated-artifacts', id, reason: error?.code || 'unsafe' }); }
  }
  result.storeReadable = storeReadable;
  return result;
}

function scanStickerImages(dataDir, limit) {
  const root = path.join(dataDir, 'sticker-images');
  const result = blank('sticker-images', 'sticker-images');
  result.note = 'user-curated collection; no automatic deletion policy';
  const opened = openRoot(root);
  if (!opened.ok) return finishRoot(result, opened);
  result.present = true;
  const entries = fs.readdirSync(root, { withFileTypes: true });
  if (entries.length > limit) result.truncated = true;
  for (const entry of entries.slice(0, limit)) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      result.blocked.push({ domain: 'sticker-images', name: entry.name.slice(0, 80), reason: 'unexpected-entry' }); continue;
    }
    try {
      const stat = regularFileStatSync(path.join(root, entry.name));
      result.objects += 1; result.bytes += stat.size;
      result.protected.push({ domain: 'sticker-images', name: entry.name.slice(0, 80), reason: 'user-collection' });
    } catch (error) { result.blocked.push({ domain: 'sticker-images', name: entry.name.slice(0, 80), reason: error?.code || 'unsafe' }); }
  }
  return result;
}

/**
 * Build the per-domain dry-run lifecycle inventory. Synchronous and strictly
 * read-only. `candidates` are advisory only and never executed here.
 */
export function buildDomainAssetInventory({ dataDir, db = null, archiveRoot = null, now = Date.now(), limit = 5000, jobRecordDays = 30 } = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const bound = Math.max(1, Math.min(20000, Math.trunc(Number(limit) || 5000)));
  const base = {
    dryRun: true, generatedAt: at, present: false, domains: {}, summary: null,
    memory: {
      ragRefs: { storage: 'in-memory', persisted: false, candidates: [], note: 'FileRef RAG rechecks authorizeFileRead on every search/inspect/add; no disk residue' },
      documentReaderCache: { storage: 'in-memory LRU', persisted: false, candidates: [] },
      tempDocumentWorker: { storage: 'stdio child process', persisted: false, candidates: [] },
      visualTemp: { storage: 'os.tmpdir transient visual/transform dirs', persisted: false, candidates: [],
        note: 'owned by UI/transform helpers; outside DATA_DIR; not touched by lifecycle' }
    },
    pendingDeliveryReferences: 'not inspected here; Artifact UNKNOWN/pending and MediaAsset held references stay protected in domain reports'
  };
  if (!dataDir || typeof dataDir !== 'string') return base;
  const root = path.resolve(dataDir);
  const rootOpened = openRoot(root);
  if (!rootOpened.ok) return { ...base, rootError: rootOpened.reason || 'unavailable' };
  const domains = {
    sharedFiles: scanSharedFiles(root, at, bound),
    artifacts: scanArtifacts(root, at, bound),
    artifactArchive: scanArchive(archiveRoot, bound),
    mediaAssets: scanMediaAssets(db, root, at, bound),
    avtoolMedia: scanAvtoolMedia(root, at, bound),
    avtoolJobs: scanAvtoolJobs(root, at, bound, jobRecordDays),
    dshDelegatedArtifacts: scanDshArtifacts(root, at, bound),
    stickerImages: scanStickerImages(root, bound)
  };
  const summary = { domains: Object.keys(domains).length, presentDomains: 0, objects: 0, bytes: 0,
    candidates: 0, protected: 0, blocked: 0, truncated: false };
  for (const domain of Object.values(domains)) {
    if (domain.present) summary.presentDomains += 1;
    summary.objects += domain.objects;
    summary.bytes += domain.bytes;
    summary.candidates += domain.candidates.length;
    summary.protected += domain.protected.length;
    summary.blocked += domain.blocked.length;
    if (domain.truncated) summary.truncated = true;
  }
  return { ...base, present: true, domains, summary };
}
