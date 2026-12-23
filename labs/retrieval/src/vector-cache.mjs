// Derived vector cache for TA-01 Phase 03-C1 (Agent E).
//
// The cache is a side-car experiment artifact only; it never modifies the
// formal Corpus storage format. Its single-directory content-addressed cache
// and rebuild contract are NOT the formal private persistent vector-index
// multi-generation layout/invalidation/GC manager, so it is kept separate as
// an experiment rather than merged. It stores a manifest + raw Float32 vector
// files with content-addressed payloads and entry keys containing:
//   contentGen, tombstoneSeq, itemId, chunkId, contentHash, modelId,
//   modelRevision, dimensions, normalization, chunkingVersion,
//   embeddingPipelineVersion.
//
// Properties verified by test/retrieval-lab-vector-cache.mjs:
// incremental re-encode only for changed text; add/delete/withdraw/tombstone;
// duplicate text sharing; model/chunking/pipeline invalidation; manifest
// corruption detection + recovery; interrupted build does not replace a valid
// cache; atomic manifest replacement; stale residue cleanup; concurrent query
// sees a consistent snapshot while build runs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ExactVectorIndex, prepareVector } from './vector-index.mjs';

export const VECTOR_CACHE_SCHEMA_VERSION = 'retrieval-vector-cache-1';

const IDENTITY_FIELDS = [
  'modelId', 'modelRevision', 'dimensions', 'normalization',
  'chunkingVersion', 'embeddingPipelineVersion',
];

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function normalizeCacheIdentity(identity = {}) {
  const out = {};
  for (const field of IDENTITY_FIELDS) {
    if (identity[field] === undefined || identity[field] === null) out[field] = null;
    else out[field] = identity[field];
  }
  if (!Number.isInteger(out.dimensions) || out.dimensions < 1) {
    throw new Error('vector cache identity.dimensions must be a positive integer');
  }
  out.normalization = out.normalization || 'l2';
  return out;
}

/** Combined entry key: all required identity + corpus generation + location fields. */
export function computeEntryKey({
  identity, contentGen = 0, tombstoneSeq = 0, itemId, chunkId, contentHash,
}) {
  const id = normalizeCacheIdentity(identity);
  return sha256Hex(stableStringify({
    contentGen: Number(contentGen) || 0,
    tombstoneSeq: Number(tombstoneSeq) || 0,
    itemId: String(itemId ?? ''),
    chunkId: String(chunkId ?? ''),
    contentHash: String(contentHash ?? ''),
    modelId: id.modelId,
    modelRevision: id.modelRevision,
    dimensions: id.dimensions,
    normalization: id.normalization,
    chunkingVersion: id.chunkingVersion,
    embeddingPipelineVersion: id.embeddingPipelineVersion,
  }));
}

/**
 * Content-addressed vector payload key. It intentionally excludes corpus
 * generation/location so a contentGen/tombstoneSeq bump can invalidate entry
 * keys without re-encoding unchanged text, while model/chunking/pipeline
 * changes invalidate the payload key and force re-encoding.
 */
export function computeVectorKey({ identity, contentHash }) {
  const id = normalizeCacheIdentity(identity);
  return sha256Hex(stableStringify({
    contentHash: String(contentHash ?? ''),
    modelId: id.modelId,
    modelRevision: id.modelRevision,
    dimensions: id.dimensions,
    normalization: id.normalization,
    chunkingVersion: id.chunkingVersion,
    embeddingPipelineVersion: id.embeddingPipelineVersion,
  }));
}

function validateManifestShape(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return 'manifest is not an object';
  }
  if (manifest.schemaVersion !== VECTOR_CACHE_SCHEMA_VERSION) {
    return `unexpected schemaVersion: ${JSON.stringify(manifest.schemaVersion)}`;
  }
  if (!manifest.identity || typeof manifest.identity !== 'object') return 'missing identity';
  for (const field of IDENTITY_FIELDS) {
    if (!(field in manifest.identity)) return `identity missing ${field}`;
  }
  if (!Number.isInteger(manifest.identity.dimensions) || manifest.identity.dimensions < 1) {
    return 'identity.dimensions invalid';
  }
  if (!manifest.corpus || typeof manifest.corpus !== 'object') return 'missing corpus metadata';
  if (!Number.isInteger(manifest.corpus.contentGen) || !Number.isInteger(manifest.corpus.tombstoneSeq)) {
    return 'corpus.contentGen/tombstoneSeq must be integers';
  }
  if (!Array.isArray(manifest.entries)) return 'entries must be an array';
  for (let i = 0; i < manifest.entries.length; i += 1) {
    const e = manifest.entries[i];
    if (!e || typeof e !== 'object') return `entries[${i}] is not an object`;
    for (const field of ['itemId', 'chunkId', 'contentHash', 'vectorKey', 'entryKey', 'vectorFile', 'vectorSha256']) {
      if (typeof e[field] !== 'string' || e[field] === '') return `entries[${i}].${field} missing`;
    }
    if (e.contentGen !== manifest.corpus.contentGen || e.tombstoneSeq !== manifest.corpus.tombstoneSeq) {
      return `entries[${i}] corpus generation fields mismatch manifest`;
    }
    for (const field of IDENTITY_FIELDS) {
      if (e[field] !== manifest.identity[field]) return `entries[${i}].${field} mismatch manifest identity`;
    }
  }
  return null;
}

function identityMatches(a, b) {
  const ia = normalizeCacheIdentity(a);
  const ib = normalizeCacheIdentity(b);
  return IDENTITY_FIELDS.every((field) => ia[field] === ib[field]);
}

export class VectorCache {
  constructor({ directory, identity }) {
    if (!directory) throw new Error('VectorCache requires directory');
    this.directory = path.resolve(directory);
    this.manifestPath = path.join(this.directory, 'manifest.json');
    this.vectorsDir = path.join(this.directory, 'vectors');
    this.identity = normalizeCacheIdentity(identity);
    this.snapshot = null;
    this.lastStats = null;
    this._indexBySnapshot = new WeakMap();
  }

  _vectorPath(vectorKey) {
    return path.join(this.vectorsDir, `${vectorKey}.f32`);
  }

  _writeAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  }

  _readManifestRaw() {
    if (!fs.existsSync(this.manifestPath)) return { ok: false, code: 'manifest_missing' };
    let text;
    try {
      text = fs.readFileSync(this.manifestPath, 'utf8');
    } catch (err) {
      return { ok: false, code: 'manifest_unreadable', message: String(err?.message ?? err) };
    }
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch (err) {
      return { ok: false, code: 'manifest_corrupt_json', message: String(err?.message ?? err) };
    }
    const shapeError = validateManifestShape(manifest);
    if (shapeError) return { ok: false, code: 'manifest_corrupt_shape', message: shapeError };
    return { ok: true, manifest, rawSha256: sha256Hex(text) };
  }

  /**
   * Inspect the on-disk manifest and vector files without modifying anything.
   * Individual corrupt/missing vectors are reported as invalidEntries; the
   * manifest itself being corrupt/unreadable is reported with a code.
   */
  inspectManifest() {
    const raw = this._readManifestRaw();
    if (!raw.ok) return { ok: false, ...raw, invalidEntries: [], validPayloads: new Map() };
    const { manifest } = raw;
    if (!identityMatches(manifest.identity, this.identity)) {
      return {
        ok: false,
        code: 'identity_mismatch',
        manifest,
        invalidEntries: manifest.entries.length,
        validPayloads: new Map(),
      };
    }
    const validPayloads = new Map(); // vectorKey -> { vector: Float32Array, sha256, file }
    const validEntries = [];
    const invalid = [];
    for (const entry of manifest.entries) {
      const expectedEntryKey = computeEntryKey({
        identity: this.identity,
        contentGen: manifest.corpus.contentGen,
        tombstoneSeq: manifest.corpus.tombstoneSeq,
        itemId: entry.itemId,
        chunkId: entry.chunkId,
        contentHash: entry.contentHash,
      });
      const expectedVectorKey = computeVectorKey({ identity: this.identity, contentHash: entry.contentHash });
      if (entry.entryKey !== expectedEntryKey || entry.vectorKey !== expectedVectorKey) {
        invalid.push({ itemId: entry.itemId, chunkId: entry.chunkId, code: 'entry_key_mismatch' });
        continue;
      }
      const file = this._vectorPath(entry.vectorKey);
      if (!fs.existsSync(file)) {
        invalid.push({ itemId: entry.itemId, chunkId: entry.chunkId, code: 'vector_missing' });
        continue;
      }
      let bytes;
      try {
        bytes = fs.readFileSync(file);
      } catch {
        invalid.push({ itemId: entry.itemId, chunkId: entry.chunkId, code: 'vector_unreadable' });
        continue;
      }
      const expectedBytes = this.identity.dimensions * 4;
      if (bytes.length !== expectedBytes) {
        invalid.push({ itemId: entry.itemId, chunkId: entry.chunkId, code: 'vector_size_mismatch' });
        continue;
      }
      const sha = sha256Hex(bytes);
      if (entry.vectorSha256 !== sha) {
        invalid.push({ itemId: entry.itemId, chunkId: entry.chunkId, code: 'vector_checksum_mismatch' });
        continue;
      }
      if (!validPayloads.has(entry.vectorKey)) {
        const vector = new Float32Array(bytes.buffer, bytes.byteOffset, expectedBytes / 4);
        // Copy before Buffer lifetime ends.
        validPayloads.set(entry.vectorKey, { vector: new Float32Array(vector), sha256: sha });
      }
      validEntries.push({
        entryKey: entry.entryKey,
        vectorKey: entry.vectorKey,
        itemId: entry.itemId,
        chunkId: entry.chunkId,
        contentHash: entry.contentHash,
        ordinal: entry.ordinal ?? null,
        status: entry.status ?? 'active',
        vector: validPayloads.get(entry.vectorKey).vector,
      });
    }
    return {
      ok: true,
      manifest,
      rawSha256: raw.rawSha256,
      validEntries,
      invalidEntries: invalid,
      validPayloads,
    };
  }

  /** Load a fresh in-memory snapshot from disk; does not mutate the disk. */
  load() {
    const inspected = this.inspectManifest();
    if (!inspected.ok) {
      return {
        ok: false, code: inspected.code, invalidEntries: inspected.invalidEntries ?? [],
        snapshot: null, manifest: inspected.manifest ?? null,
      };
    }
    const snapshot = {
      identity: { ...this.identity },
      corpus: { ...inspected.manifest.corpus },
      entries: inspected.validEntries,
      manifest: inspected.manifest,
      invalidEntries: inspected.invalidEntries,
    };
    this.snapshot = snapshot;
    return { ok: true, code: null, snapshot, invalidEntries: inspected.invalidEntries };
  }

  _recordHash(record) {
    if (record.contentHash) return String(record.contentHash);
    return sha256Hex(String(record.text ?? ''));
  }

  _isActiveRecord(record) {
    if (record.deleted === true || record.withdrawn === true || record.tombstone === true) return false;
    if (record.visible === false) return false;
    if (record.status === 'withdrawn' || record.status === 'deleted' || record.status === 'superseded') return false;
    return true;
  }

  /**
   * Build/update cache from current active records.
   * records: [{ itemId, chunkId, ordinal?, text, contentHash?, status? }]
   * embedBatch(texts[]) -> Float32Array[]/number[][]. No network/model calls are
   * made here; tests pass deterministic fixtures and quality runs pass the
   * real model adapter.
   *
   * If embedBatch or an optional onBeforeCommit hook throws, the previous valid
   * manifest and in-memory snapshot remain untouched (no partial replacement).
   */
  async build({
    records = [], corpus = { contentGen: 0, tombstoneSeq: 0 }, embedBatch, onBeforeCommit = null,
    cleanup = true,
  } = {}) {
    const t0 = performance.now();
    const contentGen = Number(corpus?.contentGen) || 0;
    const tombstoneSeq = Number(corpus?.tombstoneSeq) || 0;
    const desired = [];
    let duplicateContents = 0;
    const desiredKeys = new Map();
    for (const record of records) {
      if (!this._isActiveRecord(record)) continue;
      const itemId = String(record.itemId ?? '');
      const chunkId = String(record.chunkId ?? record.entryId ?? '');
      if (!itemId && !chunkId) continue;
      const contentHash = this._recordHash(record);
      const entryKey = computeEntryKey({
        identity: this.identity, contentGen, tombstoneSeq, itemId, chunkId, contentHash,
      });
      if (desiredKeys.has(entryKey)) {
        duplicateContents += 1;
        continue;
      }
      const vectorKey = computeVectorKey({ identity: this.identity, contentHash });
      const entry = {
        entryKey, vectorKey, itemId, chunkId, contentHash,
        ordinal: record.ordinal ?? null,
        status: record.status ?? 'active',
        text: record.text ?? null,
      };
      desiredKeys.set(entryKey, entry);
      desired.push(entry);
      if (record.text != null && duplicateContents === 0) {
        // Track duplicates by content below rather than here (same text can
        // appear at multiple chunkIds; both entries stay, one encode).
      }
    }

    const inspected = this.inspectManifest();
    let manifestRecovered = false;
    let identityInvalidated = false;
    let previousManifest = null;
    const reusableEntries = new Map(); // entryKey -> entry with vector
    const reusablePayloads = new Map(); // vectorKey -> Float32Array
    if (inspected.ok) {
      previousManifest = inspected.manifest;
      for (const entry of inspected.validEntries) reusableEntries.set(entry.entryKey, entry);
      for (const [vectorKey, payload] of inspected.validPayloads.entries()) reusablePayloads.set(vectorKey, payload.vector);
      if (inspected.invalidEntries.length) manifestRecovered = true; // partial damage recovered by re-encoding only invalid
    } else if (inspected.code === 'manifest_corrupt_json' || inspected.code === 'manifest_corrupt_shape'
      || inspected.code === 'manifest_unreadable') {
      manifestRecovered = true;
      if (fs.existsSync(this.manifestPath)) {
        // Keep a quarantined copy for diagnosis; it is never read as valid.
        try {
          const backup = path.join(this.directory, `manifest.corrupt-${Date.now()}.json`);
          fs.copyFileSync(this.manifestPath, backup);
        } catch { /* best effort */ }
      }
    } else if (inspected.code === 'identity_mismatch') {
      identityInvalidated = true;
    }

    const entries = [];
    const neededTextByHash = new Map();
    let reusedEntries = 0;
    let reusedPayloads = 0;
    const seenVectorKeys = new Set();
    for (const entry of desired) {
      const existing = reusableEntries.get(entry.entryKey);
      if (existing) {
        reusedEntries += 1;
        entries.push({ ...entry, vector: existing.vector });
        continue;
      }
      if (reusablePayloads.has(entry.vectorKey)) {
        reusedPayloads += 1;
        entries.push({ ...entry, vector: reusablePayloads.get(entry.vectorKey) });
        continue;
      }
      if (seenVectorKeys.has(entry.vectorKey)) {
        // Duplicate content within this build: wait for the shared encode.
        duplicateContents += 1;
        entries.push({ ...entry, vector: null });
        continue;
      }
      seenVectorKeys.add(entry.vectorKey);
      neededTextByHash.set(entry.vectorKey, { vectorKey: entry.vectorKey, contentHash: entry.contentHash, text: entry.text });
      entries.push({ ...entry, vector: null });
    }

    // Count duplicate content among newly encoded/desired entries too.
    const uniqueContentHashes = new Set(desired.map((e) => e.contentHash));
    duplicateContents = Math.max(0, desired.length - uniqueContentHashes.size);

    const toEncode = [...neededTextByHash.values()];
    let encodedTexts = 0;
    let embedCalls = 0;
    let tempFiles = [];
    try {
      if (toEncode.length) {
        if (typeof embedBatch !== 'function') throw new Error('embedBatch function is required to encode changed texts');
        embedCalls += 1;
        const rawVectors = await embedBatch(toEncode.map((item) => item.text ?? ''));
        if (!Array.isArray(rawVectors) || rawVectors.length !== toEncode.length) {
          throw new Error(`embedBatch returned ${rawVectors?.length ?? 'non-array'} vectors, expected ${toEncode.length}`);
        }
        encodedTexts = toEncode.length;
        const vectorByKey = new Map();
        for (let i = 0; i < toEncode.length; i += 1) {
          const prepared = prepareVector(rawVectors[i], {
            dimensions: this.identity.dimensions, normalization: this.identity.normalization,
          });
          if (!prepared.ok) throw new Error(`embedBatch invalid vector for ${toEncode[i].contentHash}: ${prepared.error.code}`);
          vectorByKey.set(toEncode[i].vectorKey, prepared.vector);
        }
        for (const entry of entries) {
          if (entry.vector == null) {
            const vec = vectorByKey.get(entry.vectorKey);
            if (!vec) throw new Error(`missing encoded vector for ${entry.chunkId}`);
            entry.vector = vec;
          }
        }
      }
      for (const entry of entries) {
        if (!entry.vector) throw new Error(`unresolved vector for ${entry.chunkId}`);
      }

      fs.mkdirSync(this.vectorsDir, { recursive: true });
      // Write vector payload files first (content-addressed). Existing valid
      // files are left in place; corrupt files are overwritten atomically.
      const vectorMeta = new Map();
      for (const entry of entries) {
        if (vectorMeta.has(entry.vectorKey)) continue;
        const bytes = Buffer.from(entry.vector.buffer, entry.vector.byteOffset, entry.vector.byteLength);
        const sha = sha256Hex(bytes);
        const file = this._vectorPath(entry.vectorKey);
        const existingPayload = reusablePayloads.get(entry.vectorKey);
        const existingFileValid = fs.existsSync(file) && sha256Hex(fs.readFileSync(file)) === sha;
        if (!existingFileValid) {
          const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
          fs.writeFileSync(tmp, bytes);
          tempFiles.push(tmp);
          vectorMeta.set(entry.vectorKey, { sha, fileName: `${entry.vectorKey}.f32`, needsRename: tmp });
        } else {
          vectorMeta.set(entry.vectorKey, { sha, fileName: `${entry.vectorKey}.f32`, needsRename: null });
        }
        void existingPayload;
      }
      // Optional hook to simulate interruption before commit.
      if (typeof onBeforeCommit === 'function') await onBeforeCommit();
      for (const meta of vectorMeta.values()) {
        if (meta.needsRename) {
          fs.renameSync(meta.needsRename, meta.needsRename.replace(/\.tmp-[^.]*$/, ''));
          tempFiles = tempFiles.filter((f) => f !== meta.needsRename);
        }
      }
      const newManifest = {
        schemaVersion: VECTOR_CACHE_SCHEMA_VERSION,
        identity: { ...this.identity },
        corpus: { contentGen, tombstoneSeq },
        entries: entries.map((entry) => {
          const meta = vectorMeta.get(entry.vectorKey);
          return {
            entryKey: entry.entryKey,
            vectorKey: entry.vectorKey,
            contentGen,
            tombstoneSeq,
            itemId: entry.itemId,
            chunkId: entry.chunkId,
            contentHash: entry.contentHash,
            modelId: this.identity.modelId,
            modelRevision: this.identity.modelRevision,
            dimensions: this.identity.dimensions,
            normalization: this.identity.normalization,
            chunkingVersion: this.identity.chunkingVersion,
            embeddingPipelineVersion: this.identity.embeddingPipelineVersion,
            ordinal: entry.ordinal,
            status: entry.status,
            vectorFile: meta.fileName,
            vectorSha256: meta.sha,
            bytes: this.identity.dimensions * 4,
          };
        }),
      };
      const manifestTmp = `${this.manifestPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      fs.mkdirSync(this.directory, { recursive: true });
      fs.writeFileSync(manifestTmp, JSON.stringify(newManifest, null, 2) + '\n', 'utf8');
      tempFiles.push(manifestTmp);
      // Atomic manifest replacement.
      fs.renameSync(manifestTmp, this.manifestPath);
      tempFiles = tempFiles.filter((f) => f !== manifestTmp);

      // Prune unreferenced vector files (old model/chunking/removed residue).
      let oldResidueRemoved = 0;
      if (cleanup && fs.existsSync(this.vectorsDir)) {
        const referenced = new Set(entries.map((e) => `${e.vectorKey}.f32`));
        for (const name of fs.readdirSync(this.vectorsDir)) {
          if (name.endsWith('.tmp')) continue;
          if (!referenced.has(name)) {
            try { fs.unlinkSync(path.join(this.vectorsDir, name)); oldResidueRemoved += 1; } catch { /* ignore */ }
          }
        }
        // Clean stale temp files from interrupted builds.
        for (const name of fs.readdirSync(this.vectorsDir)) {
          if (name.includes('.tmp-')) {
            try { fs.unlinkSync(path.join(this.vectorsDir, name)); } catch { /* ignore */ }
          }
        }
      }
      if (fs.existsSync(this.directory)) {
        for (const name of fs.readdirSync(this.directory)) {
          if (name.startsWith('manifest.json.tmp-')) {
            try { fs.unlinkSync(path.join(this.directory, name)); } catch { /* ignore */ }
          }
        }
      }

      const snapshot = {
        identity: { ...this.identity },
        corpus: { contentGen, tombstoneSeq },
        entries: entries.map((entry) => ({
          entryKey: entry.entryKey,
          vectorKey: entry.vectorKey,
          itemId: entry.itemId,
          chunkId: entry.chunkId,
          contentHash: entry.contentHash,
          ordinal: entry.ordinal,
          status: entry.status,
          vector: entry.vector,
        })),
        manifest: newManifest,
        invalidEntries: [],
      };
      this.snapshot = snapshot;
      const removedEntries = previousManifest
        ? Math.max(0, previousManifest.entries.length - entries.filter((e) => reusableEntries.has(e.entryKey)).length)
        : 0;
      this.lastStats = {
        activeEntries: entries.length,
        desiredEntries: desired.length,
        reusedEntries,
        reusedPayloads,
        encodedEntries: entries.length - reusedEntries - reusedPayloads,
        encodedTexts,
        duplicateContents,
        removedEntries,
        identityInvalidated,
        manifestRecovered,
        oldResidueRemoved,
        embedCalls,
        buildMs: Number((performance.now() - t0).toFixed(3)),
      };
      return { ok: true, committed: true, snapshot, manifest: newManifest, stats: this.lastStats };
    } catch (err) {
      for (const tmp of tempFiles) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
      // Remove any temp vector files created by this attempt.
      if (fs.existsSync(this.vectorsDir)) {
        for (const name of fs.readdirSync(this.vectorsDir)) {
          if (name.includes('.tmp-')) {
            try { fs.unlinkSync(path.join(this.vectorsDir, name)); } catch { /* ignore */ }
          }
        }
      }
      const stats = {
        activeEntries: entries.length,
        encodedTexts,
        embedCalls,
        identityInvalidated,
        manifestRecovered,
        committed: false,
        buildMs: Number((performance.now() - t0).toFixed(3)),
      };
      this.lastStats = stats;
      return {
        ok: false,
        committed: false,
        error: { code: 'build_failed', message: String(err?.message ?? err) },
        stats,
        previousSnapshotPreserved: Boolean(this.snapshot),
      };
    }
  }

  /** Load from disk if no in-memory snapshot; returns {ok, snapshot|error}. */
  openSnapshot() {
    if (this.snapshot) return { ok: true, snapshot: this.snapshot };
    return this.load();
  }

  /** Immediately exclude tombstoned/withdrawn entries from the live snapshot. */
  applyCorpusUpdate({
    contentGen, tombstoneSeq, withdrawnItemIds = [], withdrawnChunkIds = [], tombstonedItemIds = [], tombstonedChunkIds = [],
  } = {}) {
    if (!this.snapshot) return { ok: false, code: 'no_snapshot' };
    const withdrawnItems = new Set(withdrawnItemIds);
    const withdrawnChunks = new Set(withdrawnChunkIds);
    const tombItems = new Set(tombstonedItemIds);
    const tombChunks = new Set(tombstonedChunkIds);
    const nextEntries = [];
    let removed = 0;
    for (const entry of this.snapshot.entries) {
      const excluded = withdrawnItems.has(entry.itemId) || withdrawnChunks.has(entry.chunkId)
        || tombItems.has(entry.itemId) || tombChunks.has(entry.chunkId);
      if (excluded) {
        removed += 1;
        continue;
      }
      nextEntries.push(entry);
    }
    this.snapshot = {
      ...this.snapshot,
      corpus: {
        contentGen: contentGen ?? this.snapshot.corpus.contentGen,
        tombstoneSeq: tombstoneSeq ?? this.snapshot.corpus.tombstoneSeq,
      },
      entries: nextEntries,
    };
    return { ok: true, removed, activeEntries: nextEntries.length, tombstoneSeq: this.snapshot.corpus.tombstoneSeq };
  }

  /** Exact vector query against a snapshot (defaults to current live snapshot). */
  query(rawQuery, { snapshot = null, topK = 10, target = 'item', filter = null, dedupeContent = true } = {}) {
    const snap = snapshot ?? this.snapshot;
    if (!snap) return { ok: false, error: { code: 'no_snapshot', message: 'cache has no loaded snapshot' } };
    let index = this._indexBySnapshot.get(snap);
    if (!index) {
      index = new ExactVectorIndex({
        dimensions: this.identity.dimensions,
        metric: 'cosine',
        normalize: true,
        target,
      });
      for (const entry of snap.entries) {
        index.addEntry({
          entryId: entry.chunkId || entry.itemId,
          itemId: entry.itemId,
          chunkId: entry.chunkId,
          contentHash: entry.contentHash,
          vector: entry.vector,
          status: entry.status,
          ordinal: entry.ordinal,
        });
      }
      this._indexBySnapshot.set(snap, index);
    }
    return index.query(rawQuery, { topK, target, filter, dedupeContent });
  }
}
