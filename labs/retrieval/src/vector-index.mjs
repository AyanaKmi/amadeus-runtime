// Exact vector scan baseline for TA-01 Phase 03-C1 (Agent E).
// Float32Array storage, L2 normalization, cosine/dot, dimension checks,
// zero/non-finite handling, stable tie-break, Top-K boundaries, item/chunk
// mapping, visibility/tombstone/withdrawn filtering, identical-content dedupe.
//
// This module is pure in-memory algorithm code (no I/O, no model calls).
// It intentionally stays separate from the formal persistent
// private corpus vector-index generation manager: the lab index has no
// on-disk generations/pointers/recovery, only an in-memory exact scan used by
// synthetic experiments and benchmarks. Keep the two roles distinct rather
// than forcing a thin wrapper over the persistent manager.

export const VECTOR_ERROR_CODES = Object.freeze({
  EMPTY_VECTOR: 'empty_vector',
  NON_FINITE: 'non_finite_value',
  DIMENSION_MISMATCH: 'dimension_mismatch',
  ZERO_VECTOR: 'zero_vector',
  INVALID_TOPK: 'invalid_top_k',
  INVALID_METRIC: 'invalid_metric',
});

export class VectorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VectorError';
    this.code = code;
  }
}

export function isVectorLike(value) {
  return value instanceof Float32Array || value instanceof Float64Array || Array.isArray(value);
}

/**
 * Validate and convert a vector to Float32Array (optionally L2-normalized).
 * Rejects empty, wrong dimension, NaN/Inf and zero vectors with explicit codes.
 * Returns { ok: true, vector, norm, normalized } or { ok: false, error }.
 */
export function prepareVector(input, { dimensions = null, normalization = 'l2' } = {}) {
  if (!isVectorLike(input)) {
    return { ok: false, error: { code: VECTOR_ERROR_CODES.EMPTY_VECTOR, message: 'vector must be an array or typed array' } };
  }
  if (input.length === 0) {
    return { ok: false, error: { code: VECTOR_ERROR_CODES.EMPTY_VECTOR, message: 'vector is empty' } };
  }
  if (dimensions != null && input.length !== dimensions) {
    return {
      ok: false,
      error: {
        code: VECTOR_ERROR_CODES.DIMENSION_MISMATCH,
        message: `expected ${dimensions} dimensions, got ${input.length}`,
      },
    };
  }
  const out = new Float32Array(input.length);
  let sumSq = 0;
  for (let i = 0; i < input.length; i += 1) {
    const v = Number(input[i]);
    if (!Number.isFinite(v)) {
      return {
        ok: false,
        error: { code: VECTOR_ERROR_CODES.NON_FINITE, message: `non-finite value at index ${i}` },
      };
    }
    const f = Math.fround(v);
    out[i] = f;
    sumSq += f * f;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) {
    return { ok: false, error: { code: VECTOR_ERROR_CODES.ZERO_VECTOR, message: 'zero vector cannot be normalized/scored' } };
  }
  if (normalization === 'l2') {
    for (let i = 0; i < out.length; i += 1) out[i] = Math.fround(out[i] / norm);
  } else if (normalization !== 'none') {
    return { ok: false, error: { code: VECTOR_ERROR_CODES.INVALID_METRIC, message: `unknown normalization: ${normalization}` } };
  }
  return { ok: true, vector: out, norm, normalized: normalization === 'l2' };
}

export function dotProduct(a, b) {
  let total = 0;
  for (let i = 0; i < a.length; i += 1) total += a[i] * b[i];
  return total;
}

export function cosineSimilarity(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 1e-24 || nb <= 1e-24) return 0;
  return dot / Math.sqrt(na * nb);
}

function codePointCompare(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

function entryIdOf(entry) {
  return String(entry.entryId ?? entry.chunkId ?? entry.itemId ?? '');
}

function isEntryVisible(entry) {
  if (!entry) return false;
  if (entry.deleted === true) return false;
  if (entry.withdrawn === true) return false;
  if (entry.tombstone === true) return false;
  if (entry.visible === false) return false;
  if (entry.status === 'withdrawn' || entry.status === 'deleted' || entry.status === 'superseded') return false;
  return true;
}

function targetIdOf(entry, target) {
  if (target === 'chunk') return String(entry.chunkId ?? entry.entryId ?? '');
  return String(entry.itemId ?? '');
}

/**
 * Exact vector index. For quality experiments vectors are produced by the
 * real embedding model; deterministic fixture vectors are used only for
 * algorithm/unit/performance tests.
 */
export class ExactVectorIndex {
  constructor({ dimensions = null, metric = 'cosine', normalize = true, target = 'item' } = {}) {
    if (!['item', 'chunk'].includes(target)) throw new VectorError(VECTOR_ERROR_CODES.INVALID_METRIC, `unknown target: ${target}`);
    if (!['cosine', 'dot'].includes(metric)) throw new VectorError(VECTOR_ERROR_CODES.INVALID_METRIC, `unknown metric: ${metric}`);
    this.dimensions = dimensions;
    this.metric = metric;
    // cosine always normalizes; dot may keep raw vectors when normalize=false.
    this.normalization = metric === 'cosine' || normalize ? 'l2' : 'none';
    this.target = target;
    this.entries = new Map();
    this.rejected = [];
    this._contentVectors = new Map(); // contentHash -> Float32Array
  }

  get size() {
    return this.entries.size;
  }

  /** Add/update one entry. Invalid vectors are recorded in `rejected`. */
  addEntry(rawEntry) {
    const entry = rawEntry ?? {};
    const entryId = entryIdOf(entry);
    if (!entryId) {
      this.rejected.push({ entryId: null, code: 'missing_entry_id', message: 'entry has no entryId/itemId/chunkId' });
      return { ok: false, error: { code: 'missing_entry_id' } };
    }
    const prepared = prepareVector(entry.vector, { dimensions: this.dimensions, normalization: this.normalization });
    if (!prepared.ok) {
      this.rejected.push({ entryId, ...prepared.error });
      return { ok: false, error: prepared.error };
    }
    if (this.dimensions == null) this.dimensions = prepared.vector.length;
    const contentHash = entry.contentHash != null ? String(entry.contentHash) : null;
    let stored = prepared.vector;
    if (contentHash && this._contentVectors.has(contentHash)) {
      // Identical content shares one vector payload (dedupe); verify dimension.
      const existing = this._contentVectors.get(contentHash);
      if (existing.length !== prepared.vector.length) {
        const error = {
          code: VECTOR_ERROR_CODES.DIMENSION_MISMATCH,
          message: `same contentHash has different dimension (${existing.length} vs ${prepared.vector.length})`,
        };
        this.rejected.push({ entryId, ...error });
        return { ok: false, error };
      }
      stored = existing;
    } else if (contentHash) {
      this._contentVectors.set(contentHash, stored);
    }
    const normalized = {
      entryId,
      itemId: entry.itemId != null ? String(entry.itemId) : null,
      chunkId: entry.chunkId != null ? String(entry.chunkId) : null,
      contentHash,
      content: entry.content ?? null,
      vector: stored,
      visible: entry.visible !== false,
      withdrawn: entry.withdrawn === true,
      tombstone: entry.tombstone === true,
      deleted: entry.deleted === true,
      status: entry.status ?? 'active',
      ordinal: entry.ordinal ?? null,
      meta: entry.meta ?? null,
    };
    this.entries.set(entryId, normalized);
    return { ok: true, entry: normalized };
  }

  addEntries(entries) {
    const accepted = [];
    const rejected = [];
    for (const entry of entries ?? []) {
      const res = this.addEntry(entry);
      if (res.ok) accepted.push(res.entry);
      else rejected.push(res.error);
    }
    return { accepted: accepted.length, rejected: rejected.length, errors: rejected };
  }

  remove(entryId) {
    const key = String(entryId);
    const existed = this.entries.delete(key);
    // Keep _contentVectors as a bounded dedupe map; call compact() to drop unused.
    return existed;
  }

  markWithdrawn(entryId, withdrawn = true) {
    const entry = this.entries.get(String(entryId));
    if (!entry) return false;
    entry.withdrawn = withdrawn;
    return true;
  }

  markTombstone(entryId, tombstone = true) {
    const entry = this.entries.get(String(entryId));
    if (!entry) return false;
    entry.tombstone = tombstone;
    return true;
  }

  setVisible(entryId, visible) {
    const entry = this.entries.get(String(entryId));
    if (!entry) return false;
    entry.visible = visible;
    return true;
  }

  compact() {
    const used = new Set();
    for (const entry of this.entries.values()) if (entry.contentHash) used.add(entry.contentHash);
    for (const key of [...this._contentVectors.keys()]) if (!used.has(key)) this._contentVectors.delete(key);
  }

  /**
   * Exact scan query. Returns a deterministic top-K result.
   * `filter` is an optional extra predicate evaluated only on visible entries.
   */
  query(rawQuery, {
    topK = 10, target = this.target, filter = null, dedupeContent = true, minScore = null,
  } = {}) {
    if (!Number.isInteger(topK) || topK < 1) {
      return { ok: false, error: { code: VECTOR_ERROR_CODES.INVALID_TOPK, message: 'topK must be a positive integer' } };
    }
    if (!['item', 'chunk'].includes(target)) {
      return { ok: false, error: { code: VECTOR_ERROR_CODES.INVALID_METRIC, message: `unknown target: ${target}` } };
    }
    if (this.dimensions == null) {
      return { ok: true, metric: this.metric, topK, results: [], scanned: 0, eligible: 0, filtered: 0, duplicateSuppressed: 0 };
    }
    const prepared = prepareVector(rawQuery, { dimensions: this.dimensions, normalization: this.normalization });
    if (!prepared.ok) return { ok: false, error: prepared.error };
    const q = prepared.vector;
    const candidates = [];
    let scanned = 0;
    let filtered = 0;
    for (const entry of this.entries.values()) {
      scanned += 1;
      if (!isEntryVisible(entry)) {
        filtered += 1;
        continue;
      }
      if (typeof filter === 'function' && !filter(entry)) {
        filtered += 1;
        continue;
      }
      const score = dotProduct(q, entry.vector);
      if (!Number.isFinite(score)) continue;
      if (minScore != null && score < minScore) continue;
      candidates.push({ entry, score });
    }
    // Stable deterministic tie-break before dedupe: score desc, target id,
    // chunk id, entry id. Using exact float equality (no epsilon) keeps ties
    // reproducible across runs.
    candidates.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      const ta = targetIdOf(a.entry, target);
      const tb = targetIdOf(b.entry, target);
      if (ta !== tb) return codePointCompare(ta, tb);
      const ca = String(a.entry.chunkId ?? '');
      const cb = String(b.entry.chunkId ?? '');
      if (ca !== cb) return codePointCompare(ca, cb);
      return codePointCompare(a.entry.entryId, b.entry.entryId);
    });
    const seenTargets = new Set();
    const seenContent = new Set();
    const results = [];
    let duplicateSuppressed = 0;
    for (const candidate of candidates) {
      const tId = targetIdOf(candidate.entry, target);
      if (seenTargets.has(tId)) {
        duplicateSuppressed += 1;
        continue;
      }
      if (dedupeContent && candidate.entry.contentHash) {
        if (seenContent.has(candidate.entry.contentHash)) {
          duplicateSuppressed += 1;
          continue;
        }
        seenContent.add(candidate.entry.contentHash);
      }
      seenTargets.add(tId);
      results.push({
        rank: results.length + 1,
        score: candidate.score,
        itemId: candidate.entry.itemId,
        chunkId: candidate.entry.chunkId,
        entryId: candidate.entry.entryId,
        contentHash: candidate.entry.contentHash,
        meta: candidate.entry.meta,
      });
      if (results.length >= topK) break;
    }
    return {
      ok: true,
      metric: this.metric,
      normalized: this.normalization === 'l2',
      target,
      dimensions: this.dimensions,
      topK,
      scanned,
      eligible: candidates.length,
      filtered,
      totalMatches: candidates.length,
      duplicateSuppressed,
      results,
    };
  }
}

/** Convert exact scan results to the measured ranking format. */
export function resultsToRanking(results, target = 'item') {
  return (results ?? []).map((r) => ({
    itemId: r.itemId,
    chunkId: r.chunkId,
    score: r.score,
    ...(target === 'chunk' ? { targetId: r.chunkId } : { targetId: r.itemId }),
  }));
}
