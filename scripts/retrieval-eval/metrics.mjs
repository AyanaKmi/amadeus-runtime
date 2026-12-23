// Retrieval evaluation metrics (pure functions, no I/O, no side effects).
// Ranking input: array of ids (string) or objects ({ itemId, chunkId, score }).
// Aggregation targets: 'item' (itemId) or 'chunk' (chunkId).
//
// Denominator rules:
// - Ranking quality metrics (Hit/Recall/MRR/nDCG) use only queries classified
//   as answerable whose relevance label set is non-empty. Unanswerable
//   queries, unlabeled/unknown queries and answerable queries without any
//   relevant id are excluded and reported via `n`/counts (never NaN).
// - falseRecall (no-answer false recall) denominator: only queries explicitly
//   labeled answerable === false (and annotated !== false).
// - falseReject (answerable false-reject) denominator: only queries explicitly
//   labeled answerable === true (and annotated !== false), restricted to those
//   with non-empty relevance labels when relevance is required.
// - Unlabeled queries (annotated === false or answerable unknown/null) are
//   NEVER counted as unanswerable; they are excluded from both answerability
//   denominators.
// - Divide-by-zero returns { value: null, n: 0 } at aggregate level and null at
//   per-query level.

import { SOURCE_LAYERS, SOURCE_LAYER_DESCRIPTIONS, resolveSourceLayer } from './util.mjs';
import {
  buildCorpusIdentifierIndex, criticalIdentifiersForQuery, extractIdentifiers, textContainsIdentifier,
} from './identifiers.mjs';

export const DEFAULT_KS = [1, 5, 10];
export const TARGETS = ['item', 'chunk'];
export const DEFAULT_BOOTSTRAP_SEED = 20261217;
export const DEFAULT_EXPERIMENT_BOOTSTRAP_SAMPLES = 4000;

function assertPositiveInt(k, name = 'k') {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`${name} must be a positive integer`);
}

/** Extract the ranked id for the given target from a string or object entry. */
export function extractId(entry, target = 'item') {
  if (entry == null) return null;
  if (typeof entry === 'string') return entry || null;
  if (typeof entry === 'number') return String(entry);
  if (typeof entry !== 'object') return null;
  if (target === 'chunk') {
    return entry.chunkId != null && String(entry.chunkId) !== '' ? String(entry.chunkId) : null;
  }
  return entry.itemId != null && String(entry.itemId) !== '' ? String(entry.itemId) : null;
}

/**
 * Normalize a ranking into unique ids (keeping first occurrence).
 * Duplicates are removed and reported; entries without a target id are dropped.
 */
export function normalizeRanking(ranking, target = 'item', { dedupe = true } = {}) {
  if (!TARGETS.includes(target)) throw new TypeError(`unknown target: ${target}`);
  const raw = Array.isArray(ranking) ? ranking : [];
  const seen = new Set();
  const ids = [];
  const duplicates = [];
  let invalidEntries = 0;
  for (const entry of raw) {
    const id = extractId(entry, target);
    if (id == null) { invalidEntries += 1; continue; }
    if (seen.has(id)) {
      duplicates.push(id);
      if (dedupe) continue;
    }
    seen.add(id);
    ids.push(id);
  }
  return { ids, duplicates, duplicateCount: duplicates.length, invalidEntries };
}

function toGrade(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Build a relevance grade map for a query and target.
 * Priority: explicit relevanceGrades (object with optional { item, chunk } maps,
 * or a flat id->grade map) > relevantItemIds/relevantChunkIds (binary grade 1).
 * Non-positive grades are ignored. Returns a Map<id, grade>.
 */
export function buildRelevanceMap(query, { target = 'item' } = {}) {
  if (!TARGETS.includes(target)) throw new TypeError(`unknown target: ${target}`);
  const map = new Map();
  const add = (id, grade) => {
    const g = toGrade(grade);
    if (g > 0 && id != null && String(id) !== '') map.set(String(id), g);
  };

  const grades = query?.relevanceGrades;
  const ids = target === 'chunk' ? query?.relevantChunkIds : query?.relevantItemIds;
  if (grades && typeof grades === 'object' && !Array.isArray(grades)) {
    const nested = grades[target === 'chunk' ? 'chunks' : 'items'];
    const isNested = nested && typeof nested === 'object' && !Array.isArray(nested);
    const source = isNested ? nested : grades;
    const flatAllowed = isNested || !Array.isArray(ids) || ids.length === 0 ? null : new Set(ids.map(String));
    for (const [id, grade] of Object.entries(source)) {
      // Skip structural keys when a flat map accidentally contains nested maps.
      if (grade && typeof grade === 'object') continue;
      // For a flat id->grade map, restrict to ids relevant for the requested target.
      if (flatAllowed && !flatAllowed.has(String(id))) continue;
      add(id, grade);
    }
    if (map.size > 0) return map;
  }

  if (Array.isArray(ids)) for (const id of ids) add(id, 1);
  return map;
}

/**
 * Classify query answerability under retrieval-dataset-1 semantics.
 * - annotated === false -> 'unknown' (unlabeled is NOT unanswerable)
 * - answerable === true -> 'answerable'
 * - answerable === false -> 'unanswerable'
 * - answerable null/undefined -> 'unknown'
 * Legacy `expectedAnswerable` boolean is only used when `answerable` is absent
 * and `annotated !== false`.
 */
export function classifyAnswerability(query) {
  if (query?.annotated === false) return 'unknown';
  if (typeof query?.answerable === 'boolean') return query.answerable ? 'answerable' : 'unanswerable';
  if (query?.answerable === null || query?.answerable === undefined) {
    if (typeof query?.expectedAnswerable === 'boolean') {
      return query.expectedAnswerable ? 'answerable' : 'unanswerable';
    }
    return 'unknown';
  }
  return 'unknown';
}

/** Hit@K: 1 if any relevant id appears in top K. null if relevance set empty. */
export function hitAtK(ranking, relevance, k) {
  assertPositiveInt(k);
  const rel = relevance instanceof Map ? relevance : new Map([...relevance].map(([id, g]) => [String(id), toGrade(g)]));
  if (rel.size === 0) return null;
  const { ids } = normalizeRanking(ranking);
  const top = ids.slice(0, k);
  return top.some((id) => rel.get(id) > 0) ? 1 : 0;
}

/** Recall@K = |relevant ∩ topK| / |relevant|. null if relevance set empty. */
export function recallAtK(ranking, relevance, k) {
  assertPositiveInt(k);
  const rel = relevance instanceof Map ? relevance : new Map([...relevance].map(([id, g]) => [String(id), toGrade(g)]));
  if (rel.size === 0) return null;
  const { ids } = normalizeRanking(ranking);
  const top = ids.slice(0, k);
  let found = 0;
  const counted = new Set();
  for (const id of top) {
    if (!counted.has(id) && rel.get(id) > 0) { counted.add(id); found += 1; }
  }
  return found / rel.size;
}

/** Precision@K = |relevant ∩ topK| / K (with K > 0). null if relevance set empty. */
export function precisionAtK(ranking, relevance, k) {
  assertPositiveInt(k);
  const rel = relevance instanceof Map ? relevance : new Map([...relevance].map(([id, g]) => [String(id), toGrade(g)]));
  if (rel.size === 0) return null;
  const { ids } = normalizeRanking(ranking);
  const top = ids.slice(0, k);
  const found = new Set(top.filter((id) => rel.get(id) > 0));
  return found.size / k;
}

/** Reciprocal rank of the first relevant result; 0 if none. null if relevance set empty. */
export function reciprocalRank(ranking, relevance) {
  const rel = relevance instanceof Map ? relevance : new Map([...relevance].map(([id, g]) => [String(id), toGrade(g)]));
  if (rel.size === 0) return null;
  const { ids } = normalizeRanking(ranking);
  for (let i = 0; i < ids.length; i += 1) {
    if (rel.get(ids[i]) > 0) return 1 / (i + 1);
  }
  return 0;
}

/** Discounted cumulative gain with graded relevance: sum (2^g - 1) / log2(rank + 1). */
export function dcgAtK(ranking, relevance, k) {
  assertPositiveInt(k);
  const rel = relevance instanceof Map ? relevance : new Map([...relevance].map(([id, g]) => [String(id), toGrade(g)]));
  if (rel.size === 0) return null;
  const { ids } = normalizeRanking(ranking);
  const top = ids.slice(0, k);
  let dcg = 0;
  top.forEach((id, idx) => {
    const g = rel.get(id) ?? 0;
    if (g > 0) dcg += (2 ** g - 1) / Math.log2(idx + 2);
  });
  return dcg;
}

/** Ideal DCG@K over the relevance grades sorted descending. */
export function idcgAtK(relevance, k) {
  assertPositiveInt(k);
  const grades = [...relevance.values()].map(toGrade).filter((g) => g > 0).sort((a, b) => b - a);
  if (grades.length === 0) return null;
  let idcg = 0;
  grades.slice(0, k).forEach((g, idx) => {
    idcg += (2 ** g - 1) / Math.log2(idx + 2);
  });
  return idcg;
}

/** nDCG@K (graded relevance supported; binary when grades are all 1). null if no positive grades. */
export function ndcgAtK(ranking, relevance, k) {
  assertPositiveInt(k);
  const rel = relevance instanceof Map ? relevance : new Map([...relevance].map(([id, g]) => [String(id), toGrade(g)]));
  const idcg = idcgAtK(rel, k);
  if (idcg == null || idcg === 0) return null;
  const dcg = dcgAtK(ranking, rel, k);
  return dcg / idcg;
}

/** Mean of non-null finite values; returns { value: null, n: 0 } when empty. Never NaN. */
export function meanMetric(values) {
  const xs = [];
  for (const v of values) {
    if (v != null && Number.isFinite(v)) xs.push(v);
  }
  if (xs.length === 0) return { value: null, n: 0 };
  return { value: xs.reduce((a, b) => a + b, 0) / xs.length, n: xs.length };
}

/** Generic rate with explicit denominator list; null + n:0 when denominator empty. */
export function rateMetric(numerator, denominator) {
  if (!Number.isFinite(denominator) || denominator <= 0) {
    return { value: null, numerator: Number.isFinite(numerator) ? numerator : 0, n: 0 };
  }
  return { value: numerator / denominator, numerator, n: denominator };
}

/**
 * No-answer false recall: among explicitly unanswerable queries, fraction where
 * system returned/predicted something. Records: [{ answerable, annotated?, predicted }].
 * Unlabeled/unknown records are excluded and counted in excludedUnknown.
 */
export function falseRecallRate(records) {
  let n = 0;
  let hit = 0;
  let excludedUnknown = 0;
  let excludedAnswerable = 0;
  for (const rec of records) {
    const cls = classifyAnswerability(rec);
    if (cls === 'unanswerable') {
      n += 1;
      if (rec.predicted === true) hit += 1;
    } else if (cls === 'unknown') {
      excludedUnknown += 1;
    } else {
      excludedAnswerable += 1;
    }
  }
  return {
    ...rateMetric(hit, n),
    excludedUnknown,
    excludedAnswerable,
    definition: 'P(predicted=true | answerable=false, annotated!=false)',
  };
}

/**
 * Answerable false reject: among explicitly answerable queries, fraction where
 * system predicted nothing/rejected. Same exclusion rules as falseRecallRate.
 */
export function falseRejectRate(records) {
  let n = 0;
  let hit = 0;
  let excludedUnknown = 0;
  let excludedUnanswerable = 0;
  for (const rec of records) {
    const cls = classifyAnswerability(rec);
    if (cls === 'answerable') {
      n += 1;
      if (rec.predicted === false) hit += 1;
    } else if (cls === 'unknown') {
      excludedUnknown += 1;
    } else {
      excludedUnanswerable += 1;
    }
  }
  return {
    ...rateMetric(hit, n),
    excludedUnknown,
    excludedUnanswerable,
    definition: 'P(predicted=false | answerable=true, annotated!=false)',
  };
}

function predictionMapValue(predictions, queryId) {
  if (predictions == null) return undefined;
  if (predictions instanceof Map) return predictions.get(queryId);
  if (typeof predictions === 'object') return predictions[queryId];
  return undefined;
}

/**
 * Normalize explicit prediction entries while preserving optional reasons.
 * Accepts boolean | {answered|predicted|abstained, reason?}. Missing entry
 * falls back to the ranking-non-empty heuristic.
 */
export function normalizePrediction(value, fallback) {
  if (value == null) return { predicted: fallback, reason: null };
  const reason = value && typeof value === 'object' && typeof value.reason === 'string' && value.reason.trim()
    ? value.reason.trim()
    : null;
  if (typeof value === 'boolean') return { predicted: value, reason: null };
  if (value && typeof value === 'object') {
    if (typeof value.answered === 'boolean') return { predicted: value.answered, reason };
    if (typeof value.predicted === 'boolean') return { predicted: value.predicted, reason };
    if (typeof value.abstained === 'boolean') return { predicted: !value.abstained, reason };
  }
  return { predicted: Boolean(value), reason };
}

function normalizePredicted(value, fallback) {
  return normalizePrediction(value, fallback).predicted;
}

/** Nearest-rank percentile (same convention as real-corpus-stats.mjs). */
export function percentile(values, p) {
  const xs = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const pct = Math.min(100, Math.max(0, Number(p)));
  const idx = Math.min(xs.length - 1, Math.max(0, Math.ceil((pct / 100) * xs.length) - 1));
  return xs[idx];
}

/** Latency summary (ms); n:0 + nulls when there are no samples. */
export function latencyStats(values, { digits = 4 } = {}) {
  const xs = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (xs.length === 0) {
    return { unit: 'ms', n: 0, min: null, p50: null, p95: null, max: null, mean: null };
  }
  const round = (v) => Number(v.toFixed(digits));
  const sorted = [...xs].sort((a, b) => a - b);
  return {
    unit: 'ms',
    n: xs.length,
    min: round(sorted[0]),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    max: round(sorted[sorted.length - 1]),
    mean: round(xs.reduce((a, b) => a + b, 0) / xs.length),
  };
}

/** Deterministic PRNG (mulberry32) for bootstrap resampling. */
function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired percentile bootstrap CI for mean(a - b) over paired per-query values.
 * Pairs with a null/non-finite value on either side are excluded; n is the
 * number of paired samples used. Deterministic for a given seed.
 */
export function pairedBootstrapCI({
  a, b, samples = 2000, seed = 20261217, confidence = 0.95,
} = {}) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    throw new TypeError('pairedBootstrapCI requires two arrays of equal length');
  }
  if (!Number.isInteger(samples) || samples < 1) throw new RangeError('samples must be a positive integer');
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new RangeError('confidence must be between 0 and 1');
  }
  const diffs = [];
  for (let i = 0; i < a.length; i += 1) {
    if (typeof a[i] === 'number' && Number.isFinite(a[i]) && typeof b[i] === 'number' && Number.isFinite(b[i])) {
      diffs.push(a[i] - b[i]);
    }
  }
  if (diffs.length === 0) {
    return {
      method: 'paired_percentile_bootstrap',
      observed: null,
      ci: [null, null],
      confidence,
      n: 0,
      samples,
      seed,
    };
  }
  const observed = diffs.reduce((x, y) => x + y, 0) / diffs.length;
  const rng = mulberry32(seed);
  const means = new Array(samples);
  for (let s = 0; s < samples; s += 1) {
    let total = 0;
    for (let i = 0; i < diffs.length; i += 1) {
      total += diffs[Math.floor(rng() * diffs.length)];
    }
    means[s] = total / diffs.length;
  }
  means.sort((x, y) => x - y);
  const alpha = (1 - confidence) / 2;
  const loIdx = Math.max(0, Math.min(samples - 1, Math.floor(alpha * samples)));
  const hiIdx = Math.max(0, Math.min(samples - 1, Math.ceil((1 - alpha) * samples) - 1));
  return {
    method: 'paired_percentile_bootstrap',
    observed,
    ci: [means[loIdx], means[hiIdx]],
    lower: means[loIdx],
    upper: means[hiIdx],
    confidence,
    n: diffs.length,
    samples,
    seed,
  };
}

/** Extract a per-query metric value from an evaluateQuery row. */
export function queryMetricValue(row, metric) {
  if (!row) return null;
  if (metric === 'falseRecall' || metric === 'wrongAdmission') {
    return row.answerability === 'unanswerable' ? (row.predicted === true ? 1 : 0) : null;
  }
  if (metric === 'falseReject') {
    return row.answerability === 'answerable' ? (row.predicted === false ? 1 : 0) : null;
  }
  if (!row.scorable) return null;
  if (metric === 'mrr') return row.mrr;
  let m = /^(hit|recall|precision|evidence_coverage|multi_evidence_complete_recall|ndcg)_at_(\d+)$/.exec(String(metric));
  if (!m) return null;
  const [, kind, kStr] = m;
  const k = Number(kStr);
  let bucket;
  if (kind === 'hit') bucket = row.hit;
  else if (kind === 'recall') bucket = row.recall;
  else if (kind === 'precision') bucket = row.precision;
  else if (kind === 'evidence_coverage') bucket = row.evidenceCoverage ?? row.recall;
  else if (kind === 'multi_evidence_complete_recall') bucket = row.multiEvidenceComplete;
  else bucket = row.ndcg;
  if (!bucket || !(k in bucket)) return null;
  return bucket[k];
}

/** Derive a query group key: explicit group/groupId, else normalized query text. */
export function deriveQueryGroup(query) {
  const explicit = query?.group ?? query?.groupId;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const norm = String(query?.query ?? query?.id ?? '')
    .normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return `norm:${norm}`;
}

/**
 * Deterministic cluster (group) percentile bootstrap for the mean of paired
 * query differences. Resamples query groups with replacement; each group
 * contributes all of its query differences. Non-finite values are excluded.
 */
export function groupBootstrapCI({
  values, groups, samples = DEFAULT_EXPERIMENT_BOOTSTRAP_SAMPLES, seed = DEFAULT_BOOTSTRAP_SEED, confidence = 0.95,
} = {}) {
  if (!Array.isArray(values) || !Array.isArray(groups) || values.length !== groups.length) {
    throw new TypeError('groupBootstrapCI requires values and groups arrays of equal length');
  }
  if (!Number.isInteger(samples) || samples < 1) throw new RangeError('samples must be a positive integer');
  if (!Number.isFinite(confidence) || confidence <= 0 || confidence >= 1) {
    throw new RangeError('confidence must be between 0 and 1');
  }
  const clusters = new Map();
  let n = 0;
  let total = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const key = groups[i] == null ? 'unnamed' : String(groups[i]);
    if (!clusters.has(key)) clusters.set(key, []);
    clusters.get(key).push(v);
    n += 1;
    total += v;
  }
  const groupKeys = [...clusters.keys()].sort((a, b) => a.localeCompare(b));
  if (n === 0 || groupKeys.length === 0) {
    return {
      method: 'group_percentile_bootstrap',
      resamplingUnit: 'group',
      observed: null,
      ci: [null, null],
      lower: null,
      upper: null,
      confidence,
      n: 0,
      groups: 0,
      samples,
      seed,
    };
  }
  const observed = total / n;
  const groupArrays = groupKeys.map((key) => clusters.get(key));
  const G = groupArrays.length;
  const rng = mulberry32(seed);
  const means = new Array(samples);
  for (let s = 0; s < samples; s += 1) {
    let sum = 0;
    let count = 0;
    for (let g = 0; g < G; g += 1) {
      const picked = groupArrays[Math.floor(rng() * G)];
      for (const v of picked) { sum += v; count += 1; }
    }
    means[s] = count > 0 ? sum / count : 0;
  }
  means.sort((x, y) => x - y);
  const alpha = (1 - confidence) / 2;
  const loIdx = Math.max(0, Math.min(samples - 1, Math.floor(alpha * samples)));
  const hiIdx = Math.max(0, Math.min(samples - 1, Math.ceil((1 - alpha) * samples) - 1));
  return {
    method: 'group_percentile_bootstrap',
    resamplingUnit: 'group',
    observed,
    ci: [means[loIdx], means[hiIdx]],
    lower: means[loIdx],
    upper: means[hiIdx],
    confidence,
    n,
    groups: G,
    samples,
    seed,
  };
}

function pairedBenefitMetrics(selected, rowsA, rowsB, metrics) {
  const perQuery = selected.map((q) => ({
    id: q.id,
    group: deriveQueryGroup(q),
    metrics: {},
  }));
  const benefitRegression = {};
  for (const metric of metrics) {
    const values = [];
    const groups = [];
    let improved = 0;
    let degraded = 0;
    let tied = 0;
    selected.forEach((q, idx) => {
      const a = queryMetricValue(rowsA[idx], metric);
      const b = queryMetricValue(rowsB[idx], metric);
      const diff = a != null && b != null && Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
      perQuery[idx].metrics[metric] = diff;
      if (diff == null) return;
      values.push(diff);
      groups.push(deriveQueryGroup(q));
      if (diff > 1e-12) improved += 1;
      else if (diff < -1e-12) degraded += 1;
      else tied += 1;
    });
    benefitRegression[metric] = {
      n: values.length,
      improved,
      degraded,
      tied,
      improvedQueryIds: selected.filter((q, idx) => perQuery[idx].metrics[metric] > 1e-12).map((q) => q.id),
      degradedQueryIds: selected.filter((q, idx) => perQuery[idx].metrics[metric] < -1e-12).map((q) => q.id),
    };
  }
  return { perQuery, benefitRegression };
}

/**
 * Paired bootstrap comparing rankingsA vs rankingsB over the same queries/split.
 * MetricsA - MetricsB is reported; only scorable paired queries enter n.
 */
export function pairedBootstrapRetrieval({
  queries, rankingsA, rankingsB, target = 'item', split = 'all', ks = DEFAULT_KS,
  metrics = ['hit_at_1', 'hit_at_5', 'recall_at_5', 'recall_at_10', 'ndcg_at_10', 'mrr'],
  samples = 2000, seed = 20261217, confidence = 0.95, includePerQuery = true,
} = {}) {
  if (!TARGETS.includes(target)) throw new TypeError(`unknown target: ${target}`);
  if (!Array.isArray(queries)) throw new TypeError('queries must be an array');
  const lookup = (source, qid) => {
    if (source instanceof Map) return source.get(qid);
    if (source && typeof source === 'object') return source[qid];
    return undefined;
  };
  const selected = queries.filter((q) => split === 'all' || q.split === split);
  const rowsA = selected.map((q) => evaluateQuery(q, lookup(rankingsA, q.id) ?? [], { target, ks }));
  const rowsB = selected.map((q) => evaluateQuery(q, lookup(rankingsB, q.id) ?? [], { target, ks }));
  const perMetric = {};
  for (const metric of metrics) {
    const a = rowsA.map((r) => queryMetricValue(r, metric));
    const b = rowsB.map((r) => queryMetricValue(r, metric));
    perMetric[metric] = pairedBootstrapCI({ a, b, samples, seed, confidence });
  }
  const extra = pairedBenefitMetrics(selected, rowsA, rowsB, metrics);
  return {
    target,
    split,
    metric: 'rankingA - rankingB',
    metrics: perMetric,
    samples,
    seed,
    confidence,
    benefitRegression: extra.benefitRegression,
    ...(includePerQuery ? { perQuery: extra.perQuery } : {}),
  };
}

/**
 * Group-aware paired bootstrap. Resamples query groups (from query.group /
 * query.groupId or normalized query text) instead of individual queries.
 * Outputs observed/CI/n/groups/samples/seed plus per-query benefit/regression.
 */
export function groupedPairedBootstrapRetrieval({
  queries, rankingsA, rankingsB, target = 'item', split = 'all', ks = DEFAULT_KS,
  metrics = ['hit_at_1', 'hit_at_5', 'recall_at_5', 'recall_at_10', 'ndcg_at_10', 'mrr'],
  samples = DEFAULT_EXPERIMENT_BOOTSTRAP_SAMPLES, seed = 20261217, confidence = 0.95,
  includePerQuery = true,
} = {}) {
  if (!TARGETS.includes(target)) throw new TypeError(`unknown target: ${target}`);
  if (!Array.isArray(queries)) throw new TypeError('queries must be an array');
  const lookup = (source, qid) => {
    if (source instanceof Map) return source.get(qid);
    if (source && typeof source === 'object') return source[qid];
    return undefined;
  };
  const selected = queries.filter((q) => split === 'all' || q.split === split);
  const rowsA = selected.map((q) => evaluateQuery(q, lookup(rankingsA, q.id) ?? [], { target, ks }));
  const rowsB = selected.map((q) => evaluateQuery(q, lookup(rankingsB, q.id) ?? [], { target, ks }));
  const perMetric = {};
  for (const metric of metrics) {
    const values = [];
    const groups = [];
    selected.forEach((q, idx) => {
      const a = queryMetricValue(rowsA[idx], metric);
      const b = queryMetricValue(rowsB[idx], metric);
      if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return;
      values.push(a - b);
      groups.push(deriveQueryGroup(q));
    });
    perMetric[metric] = groupBootstrapCI({ values, groups, samples, seed, confidence });
  }
  const extra = pairedBenefitMetrics(selected, rowsA, rowsB, metrics);
  const allGroups = new Set(selected.map((q) => deriveQueryGroup(q)));
  return {
    target,
    split,
    metric: 'rankingA - rankingB',
    resamplingUnit: 'group',
    groups: allGroups.size,
    metrics: perMetric,
    samples,
    seed,
    confidence,
    benefitRegression: extra.benefitRegression,
    ...(includePerQuery ? { perQuery: extra.perQuery } : {}),
  };
}

/**
 * Evaluate one query against a ranking. Returns raw per-query values (null when
 * not applicable) plus answerability classification.
 * Prediction default: normalized ranking non-empty (system returned something).
 */
export function evaluateQuery(query, ranking, { target = 'item', ks = DEFAULT_KS, predictions, corpusIndex = null } = {}) {
  if (!TARGETS.includes(target)) throw new TypeError(`unknown target: ${target}`);
  const normalized = normalizeRanking(ranking, target);
  const relevance = buildRelevanceMap(query, { target });
  const classes = classifyAnswerability(query);
  const fallbackPredicted = normalized.ids.length > 0;
  const pred = normalizePrediction(predictionMapValue(predictions, query.id), fallbackPredicted);
  const predicted = pred.predicted;
  const row = {
    id: query.id,
    category: query.category ?? 'uncategorized',
    split: query.split ?? 'unknown',
    layer: resolveSourceLayer(query),
    group: query.group ?? query.groupId ?? null,
    target,
    answerability: classes,
    relevantCount: relevance.size,
    rankingCount: normalized.ids.length,
    duplicateCount: normalized.duplicateCount,
    invalidEntries: normalized.invalidEntries,
    predicted,
    reason: pred.reason,
    noAnswerReason: predicted ? null : (pred.reason ?? (normalized.ids.length === 0 ? 'empty_ranking' : 'explicit_no_answer')),
    goldReason: classes === 'unanswerable' && typeof query.reason === 'string' && query.reason.trim() ? query.reason.trim() : null,
    scorable: classes === 'answerable' && relevance.size > 0,
    multiEvidence: classes === 'answerable' && relevance.size > 0 && (query.category === 'multi_evidence' || relevance.size >= 2),
    hit: {},
    recall: {},
    precision: {},
    evidenceCoverage: {},
    multiEvidenceComplete: {},
    ndcg: {},
    mrr: null,
    identifiers: null,
  };
  if (row.scorable) {
    const ids = normalized.ids;
    const relIds = [...relevance.keys()].map(String);
    for (const k of ks) {
      row.hit[k] = hitAtK(ids, relevance, k);
      row.recall[k] = recallAtK(ids, relevance, k);
      row.evidenceCoverage[k] = row.recall[k];
      row.precision[k] = precisionAtK(ids, relevance, k);
      row.ndcg[k] = ndcgAtK(ids, relevance, k);
      if (row.multiEvidence) {
        const top = new Set(ids.slice(0, k));
        row.multiEvidenceComplete[k] = relIds.every((id) => top.has(id)) ? 1 : 0;
      } else {
        row.multiEvidenceComplete[k] = null;
      }
    }
    row.mrr = reciprocalRank(ids, relevance);
    if (corpusIndex) {
      const { queryIdentifiers, criticalIdentifiers } = criticalIdentifiersForQuery(query, relevance, target, corpusIndex);
      const fallbackByK = {};
      for (const k of ks) {
        const top = ids.slice(0, k);
        fallbackByK[k] = criticalIdentifiers.filter((identifier) => !top.some((id) => (target === 'chunk'
          ? corpusIndex.hasChunkIdentifier(id, identifier)
          : corpusIndex.hasItemIdentifier(id, identifier))));
      }
      row.identifiers = {
        queryIdentifiers,
        criticalIdentifiers,
        fallbackByK,
      };
    }
  }
  return row;
}

function meanWithNumerator(values) {
  const stat = meanMetric(values);
  let sum = 0;
  const xs = [];
  for (const v of values) {
    if (v != null && Number.isFinite(v)) { xs.push(v); sum += v; }
  }
  return { ...stat, numerator: xs.length ? sum : 0 };
}

function metricBlock(rows, ks) {
  const answerable = rows.filter((r) => r.scorable);
  const multiEvidence = answerable.filter((r) => r.multiEvidence);
  const metrics = {};
  for (const k of ks) {
    metrics[`hit_at_${k}`] = meanWithNumerator(answerable.map((r) => r.hit[k]));
    metrics[`recall_at_${k}`] = meanWithNumerator(answerable.map((r) => r.recall[k]));
    metrics[`precision_at_${k}`] = meanWithNumerator(answerable.map((r) => r.precision?.[k]));
    metrics[`evidence_coverage_at_${k}`] = meanWithNumerator(answerable.map((r) => r.evidenceCoverage?.[k] ?? r.recall[k]));
    metrics[`multi_evidence_complete_recall_at_${k}`] = meanWithNumerator(multiEvidence.map((r) => r.multiEvidenceComplete?.[k]));
    metrics[`ndcg_at_${k}`] = meanWithNumerator(answerable.map((r) => r.ndcg[k]));
  }
  metrics.mrr = meanWithNumerator(answerable.map((r) => r.mrr));
  // Preserve the three-way classification: unknown stays unknown (never unanswerable).
  const records = rows.map((r) => ({
    id: r.id,
    answerable: r.answerability === 'answerable' ? true : r.answerability === 'unanswerable' ? false : null,
    annotated: r.answerability === 'unknown' ? false : true,
    predicted: r.predicted,
  }));
  return { metrics, falseRecall: falseRecallRate(records), falseReject: falseRejectRate(records) };
}

/**
 * Aggregate evaluation over a dataset split.
 * @param {object} opts
 * @param {Array} opts.queries dataset queries (retrieval-dataset-1 or legacy)
 * @param {Map|object} opts.rankings queryId -> ranking array (string ids or {itemId, chunkId, score})
 * @param {'item'|'chunk'} [opts.target]
 * @param {number[]} [opts.ks]
 * @param {'dev'|'test'|'train'|'all'} [opts.split]
 * @param {Map|object} [opts.predictions] optional queryId -> boolean/{answered}/{predicted}/{abstained, reason?}
 * @param {Map|object} [opts.timings] optional queryId -> ranking latency in ms (P50/P95)
 * @param {object} [opts.corpus] optional corpus object for generic exact-identifier fallback diagnostics
 * @param {function} [opts.filter] optional additional query predicate
 */
export function evaluateRetrieval({ queries, rankings, target = 'item', ks = DEFAULT_KS, split = 'all', predictions, timings, corpus = null, filter } = {}) {
  if (!TARGETS.includes(target)) throw new TypeError(`unknown target: ${target}`);
  if (!Array.isArray(queries)) throw new TypeError('queries must be an array');
  const ksList = [...new Set(ks)].sort((a, b) => a - b);
  for (const k of ksList) assertPositiveInt(k);
  if (!['dev', 'test', 'train', 'all'].includes(split)) throw new TypeError(`unknown split: ${split}`);
  const corpusIndex = buildCorpusIdentifierIndex(corpus);

  const rankingLookup = (qid) => {
    if (rankings instanceof Map) return rankings.get(qid);
    if (rankings && typeof rankings === 'object') return rankings[qid];
    return undefined;
  };
  const timingLookup = (qid) => {
    if (timings instanceof Map) return timings.get(qid);
    if (timings && typeof timings === 'object') return timings[qid];
    return undefined;
  };

  const selected = queries.filter((q) => (split === 'all' || q.split === split) && (!filter || filter(q)));
  const rows = [];
  let missingRankings = 0;
  for (const q of selected) {
    const supplied = rankings instanceof Map ? rankings.has(q.id) : Boolean(rankings && Object.prototype.hasOwnProperty.call(rankings, q.id));
    if (!supplied) missingRankings += 1;
    rows.push(evaluateQuery(q, rankingLookup(q.id) ?? [], { target, ks: ksList, predictions, corpusIndex }));
  }

  const total = selected.length;
  const counts = {
    total,
    answerable: rows.filter((r) => r.answerability === 'answerable').length,
    unanswerable: rows.filter((r) => r.answerability === 'unanswerable').length,
    unknownUnlabeled: rows.filter((r) => r.answerability === 'unknown').length,
    scorableAnswerable: rows.filter((r) => r.scorable).length,
    answerableWithoutRelevance: rows.filter((r) => r.answerability === 'answerable' && r.relevantCount === 0).length,
    missingRankings,
  };

  const overall = metricBlock(rows, ksList);

  // Categories (all queries in split; metrics denominators per category).
  const categories = {};
  for (const row of rows) {
    if (!categories[row.category]) categories[row.category] = [];
    categories[row.category].push(row);
  }
  const perCategory = {};
  for (const [cat, catRows] of Object.entries(categories).sort(([a], [b]) => a.localeCompare(b))) {
    const block = metricBlock(catRows, ksList);
    const catCounts = {
      total: catRows.length,
      answerable: catRows.filter((r) => r.answerability === 'answerable').length,
      unanswerable: catRows.filter((r) => r.answerability === 'unanswerable').length,
      unknownUnlabeled: catRows.filter((r) => r.answerability === 'unknown').length,
      scorableAnswerable: catRows.filter((r) => r.scorable).length,
    };
    perCategory[cat] = {
      counts: catCounts,
      metrics: block.metrics,
      falseRecall: block.falseRecall,
      falseReject: block.falseReject,
      wrongAdmission: block.falseRecall,
    };
  }

  // Answerable / unanswerable / unknown separated statistics with explicit n.
  const answerableRows = rows.filter((r) => r.answerability === 'answerable');
  const unanswerableRows = rows.filter((r) => r.answerability === 'unanswerable');
  const unknownRows = rows.filter((r) => r.answerability === 'unknown');
  const answerableBlock = metricBlock(answerableRows, ksList);
  const unanswerableBlock = metricBlock(unanswerableRows, ksList);
  const answerabilityBreakdown = {
    answerable: {
      total: answerableRows.length,
      scorable: rows.filter((r) => r.scorable).length,
      predictedPositive: answerableRows.filter((r) => r.predicted === true).length,
      metrics: answerableBlock.metrics,
      falseReject: answerableBlock.falseReject,
    },
    unanswerable: {
      total: unanswerableRows.length,
      predictedPositive: unanswerableRows.filter((r) => r.predicted === true).length,
      falseRecall: unanswerableBlock.falseRecall,
      wrongAdmission: unanswerableBlock.falseRecall,
    },
    unknown: { total: unknownRows.length },
  };

  // Provenance-layer breakdown (L1-L4). Missing layers are explicit with n=0.
  const bySourceLayer = {};
  for (const layer of SOURCE_LAYERS) {
    const layerRows = rows.filter((r) => r.layer === layer);
    const block = metricBlock(layerRows, ksList);
    bySourceLayer[layer] = {
      description: SOURCE_LAYER_DESCRIPTIONS[layer],
      counts: {
        total: layerRows.length,
        answerable: layerRows.filter((r) => r.answerability === 'answerable').length,
        unanswerable: layerRows.filter((r) => r.answerability === 'unanswerable').length,
        unknownUnlabeled: layerRows.filter((r) => r.answerability === 'unknown').length,
        scorableAnswerable: layerRows.filter((r) => r.scorable).length,
        answerableWithoutRelevance: layerRows.filter((r) => r.answerability === 'answerable' && r.relevantCount === 0).length,
      },
      metrics: block.metrics,
      falseRecall: block.falseRecall,
      falseReject: block.falseReject,
      wrongAdmission: block.falseRecall,
    };
  }

  // Latency P50/P95 from optional per-query timings (ms).
  const timingValues = (subset) => subset.map((r) => timingLookup(r.id)).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const latencyCategories = {};
  for (const cat of Object.keys(categories).sort((a, b) => a.localeCompare(b))) {
    latencyCategories[cat] = latencyStats(timingValues(categories[cat]));
  }
  const latencyLayers = {};
  for (const layer of SOURCE_LAYERS) {
    latencyLayers[layer] = latencyStats(timingValues(rows.filter((r) => r.layer === layer)));
  }
  const latency = {
    unit: 'ms',
    overall: latencyStats(timingValues(rows)),
    categories: latencyCategories,
    bySourceLayer: latencyLayers,
  };

  const annotatedCount = selected.filter((q) => q.annotated === true || (q.annotated === undefined && (q.answerable === true || q.answerable === false || typeof q.expectedAnswerable === 'boolean'))).length;
  const answerabilityLabeled = rows.filter((r) => r.answerability !== 'unknown').length;
  const withRanking = total - missingRankings;

  // Multi-evidence complete recall: denominator is answerable scorable
  // multi-evidence queries (>=2 relevant evidence ids or category multi_evidence).
  const multiEvidenceRows = rows.filter((r) => r.scorable && r.multiEvidence);
  const multiEvidence = {
    definition: 'answerable scorable queries with >=2 relevant evidence ids or category "multi_evidence"; complete recall = 1 iff all relevant ids are in top-K',
    denominator: multiEvidenceRows.length,
    completeRecall: Object.fromEntries(ksList.map((k) => [`at_${k}`, overall.metrics[`multi_evidence_complete_recall_at_${k}`]])),
  };

  const evidenceCoverage = {
    definition: 'mean fraction of relevant evidence ids retrieved in top-K (same denominator as Recall@K)',
    byK: Object.fromEntries(ksList.map((k) => [`at_${k}`, overall.metrics[`evidence_coverage_at_${k}`]])),
  };

  // No-evidence / no-answer reason distribution (explicit prediction reasons
  // supported; missing reasons fall back to empty_ranking / explicit_no_answer).
  const noAnswerRows = rows.filter((r) => r.predicted === false);
  const noAnswerDist = {};
  for (const r of noAnswerRows) {
    const key = r.noAnswerReason ?? 'unspecified';
    noAnswerDist[key] = (noAnswerDist[key] ?? 0) + 1;
  }
  const goldUnansRows = rows.filter((r) => r.answerability === 'unanswerable');
  const goldDist = {};
  for (const r of goldUnansRows) {
    const key = r.goldReason ?? '(missing)';
    goldDist[key] = (goldDist[key] ?? 0) + 1;
  }
  const reasonDistribution = {
    noAnswer: {
      definition: 'rows with predicted=false grouped by explicit prediction reason, else empty_ranking / explicit_no_answer',
      total: noAnswerRows.length,
      distribution: Object.fromEntries(Object.entries(noAnswerDist).sort(([a], [b]) => a.localeCompare(b))),
    },
    unanswerableGold: {
      definition: 'gold reason field distribution over answerable=false queries',
      total: goldUnansRows.length,
      missing: goldUnansRows.filter((r) => !r.goldReason).length,
      distribution: Object.fromEntries(Object.entries(goldDist).sort(([a], [b]) => a.localeCompare(b))),
    },
    explicitReasonCount: rows.filter((r) => r.reason != null).length,
  };

  // Generic critical-identifier fallback: query identifiers that appear in
  // relevant corpus evidence but whose containing evidence is missing from top-K.
  let identifierFallback;
  if (!corpusIndex) {
    identifierFallback = {
      status: 'unavailable',
      reason: 'corpus not supplied to evaluateRetrieval',
      definition: 'critical identifier = generic identifier extracted from query that occurs verbatim in relevant corpus evidence; fallback = no relevant evidence containing it in top-K',
      ks: ksList,
      queriesWithCriticalIdentifier: 0,
      criticalIdentifierOccurrences: 0,
      byK: {},
    };
  } else {
    let queriesWithCriticalIdentifier = 0;
    let criticalIdentifierOccurrences = 0;
    for (const r of rows) {
      if (!r.identifiers) continue;
      const crit = r.identifiers.criticalIdentifiers;
      if (crit.length > 0) {
        queriesWithCriticalIdentifier += 1;
        criticalIdentifierOccurrences += crit.length;
      }
    }
    const byK = {};
    for (const k of ksList) {
      let numerator = 0;
      let queryFallback = 0;
      for (const r of rows) {
        if (!r.identifiers) continue;
        const crit = r.identifiers.criticalIdentifiers;
        if (crit.length === 0) continue;
        const fb = r.identifiers.fallbackByK?.[k] ?? [];
        numerator += fb.length;
        if (fb.length > 0) queryFallback += 1;
      }
      byK[`at_${k}`] = {
        value: criticalIdentifierOccurrences > 0 ? numerator / criticalIdentifierOccurrences : null,
        numerator,
        n: criticalIdentifierOccurrences,
        queryFallbackRate: {
          value: queriesWithCriticalIdentifier > 0 ? queryFallback / queriesWithCriticalIdentifier : null,
          numerator: queryFallback,
          n: queriesWithCriticalIdentifier,
        },
      };
    }
    identifierFallback = {
      status: 'available',
      definition: 'critical identifier = generic identifier extracted from query that occurs verbatim in relevant corpus evidence; fallback = no relevant evidence containing it in top-K',
      ks: ksList,
      queriesWithCriticalIdentifier,
      criticalIdentifierOccurrences,
      byK,
    };
  }

  return {
    target,
    split,
    ks: ksList,
    counts,
    metrics: overall.metrics,
    abstention: {
      falseRecall: overall.falseRecall,
      falseReject: overall.falseReject,
      wrongAdmission: {
        ...overall.falseRecall,
        definition: 'P(predicted/admitted=true | answerable=false, annotated!=false)',
      },
      predictionSource: predictions != null ? 'explicit' : 'ranking-non-empty',
    },
    coverage: {
      annotationCoverage: rateMetric(annotatedCount, total),
      answerabilityLabelCoverage: rateMetric(answerabilityLabeled, total),
      queryCoverage: rateMetric(withRanking, total),
      scorableCoverage: rateMetric(counts.scorableAnswerable, counts.answerable),
    },
    answerabilityBreakdown,
    bySourceLayer,
    multiEvidence,
    evidenceCoverage,
    reasonDistribution,
    identifierFallback,
    latency,
    categories: perCategory,
    perQuery: rows,
  };
}

/** Compact JSON-friendly summary (drops perQuery for CLI/baseline writing). */
export function summarizeEvaluation(evaluation, { includePerCategory = true, includePerQuery = false } = {}) {
  const out = {
    target: evaluation.target,
    split: evaluation.split,
    counts: evaluation.counts,
    metrics: evaluation.metrics,
    abstention: evaluation.abstention,
    coverage: evaluation.coverage,
    answerabilityBreakdown: evaluation.answerabilityBreakdown,
    bySourceLayer: evaluation.bySourceLayer,
    multiEvidence: evaluation.multiEvidence,
    evidenceCoverage: evaluation.evidenceCoverage,
    reasonDistribution: evaluation.reasonDistribution,
    identifierFallback: evaluation.identifierFallback,
    latency: evaluation.latency,
  };
  if (includePerCategory) out.categories = evaluation.categories;
  if (includePerQuery) out.perQuery = evaluation.perQuery;
  return out;
}

/** Round a number to fixed decimals preserving null. */
export function roundMetric(value, digits = 4) {
  return value == null ? null : Number(value.toFixed(digits));
}
