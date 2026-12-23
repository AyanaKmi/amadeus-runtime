// Deterministic paired bootstrap (query-level and group-level) for retrieval
// ablation. Samples default 4000, seed 20261217 (contract default). PRNG is
// mulberry32 identical to scripts/retrieval-eval/metrics.mjs so determinism
// can be cross-checked.

import { normalizeQuery } from '../../../src/bot/corpus/query-analysis.js';

export const DEFAULT_BOOTSTRAP_SAMPLES = 4000;
export const DEFAULT_BOOTSTRAP_SEED = 20261217;

export function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentileSorted(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

function meanOf(values) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

export function groupKeyOf(query) {
  if (query?.group != null && String(query.group) !== '') return String(query.group);
  if (query?.groupId != null && String(query.groupId) !== '') return String(query.groupId);
  const normalized = normalizeQuery(query?.query ?? query?.id ?? '');
  return normalized || String(query?.id ?? '');
}

/** Per-query metric lookup from evaluateRetrieval rows. */
export function queryMetricValue(row, metric) {
  if (!row || !row.scorable) return null;
  if (metric === 'mrr') return row.mrr;
  if (metric === 'precision_at_5') return row.precision?.[5] ?? null;
  const m = /^(hit|recall|ndcg)_at_(\d+)$/.exec(String(metric));
  if (!m) return null;
  const [, kind, kStr] = m;
  const k = Number(kStr);
  const bucket = row[kind];
  if (!bucket || !(k in bucket)) return null;
  return bucket[k];
}

/**
 * Paired percentile bootstrap over groups (queries sharing group are resampled
 * together to respect group correlations). Only paired finite observations
 * enter n; groups with no valid pairs are excluded and reported.
 */
export function pairedGroupBootstrap({
  records, samples = DEFAULT_BOOTSTRAP_SAMPLES, seed = DEFAULT_BOOTSTRAP_SEED, confidence = 0.95,
} = {}) {
  const valid = [];
  for (const rec of records ?? []) {
    if (typeof rec?.a === 'number' && Number.isFinite(rec.a)
      && typeof rec?.b === 'number' && Number.isFinite(rec.b)) {
      valid.push({ group: String(rec.group ?? rec.id), diff: rec.a - rec.b, id: rec.id });
    }
  }
  if (!valid.length) {
    return {
      method: 'paired_group_percentile_bootstrap', observed: null, ci: [null, null],
      confidence, n: 0, groups: 0, samples, seed,
    };
  }
  const groups = new Map();
  for (const rec of valid) {
    if (!groups.has(rec.group)) groups.set(rec.group, []);
    groups.get(rec.group).push(rec.diff);
  }
  const groupList = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const observed = meanOf(valid.map((r) => r.diff));
  const rng = mulberry32(seed);
  const means = new Array(samples);
  for (let s = 0; s < samples; s += 1) {
    let total = 0;
    let count = 0;
    for (let g = 0; g < groupList.length; g += 1) {
      const idx = Math.floor(rng() * groupList.length);
      const diffs = groupList[idx][1];
      for (const d of diffs) { total += d; count += 1; }
    }
    means[s] = count > 0 ? total / count : 0;
  }
  means.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  return {
    method: 'paired_group_percentile_bootstrap',
    observed,
    ci: [percentileSorted(means, alpha), percentileSorted(means, 1 - alpha)],
    confidence,
    n: valid.length,
    groups: groupList.length,
    samples,
    seed,
  };
}

export function pairedQueryBootstrap({
  records, samples = DEFAULT_BOOTSTRAP_SAMPLES, seed = DEFAULT_BOOTSTRAP_SEED, confidence = 0.95,
} = {}) {
  const diffs = [];
  for (const rec of records ?? []) {
    if (typeof rec?.a === 'number' && Number.isFinite(rec.a)
      && typeof rec?.b === 'number' && Number.isFinite(rec.b)) {
      diffs.push(rec.a - rec.b);
    }
  }
  if (!diffs.length) {
    return {
      method: 'paired_query_percentile_bootstrap', observed: null, ci: [null, null],
      confidence, n: 0, samples, seed,
    };
  }
  const observed = meanOf(diffs);
  const rng = mulberry32(seed);
  const means = new Array(samples);
  for (let s = 0; s < samples; s += 1) {
    let total = 0;
    for (let i = 0; i < diffs.length; i += 1) total += diffs[Math.floor(rng() * diffs.length)];
    means[s] = total / diffs.length;
  }
  means.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  return {
    method: 'paired_query_percentile_bootstrap',
    observed,
    ci: [percentileSorted(means, alpha), percentileSorted(means, 1 - alpha)],
    confidence,
    n: diffs.length,
    samples,
    seed,
  };
}

/**
 * Compare two per-query evaluation rows (A - B) with query-level + group-level
 * paired bootstrap, plus per-query gain/loss diagnostics.
 */
export function pairedBootstrapRows({
  queries, rowsA, rowsB, metrics = ['hit_at_5', 'recall_at_10', 'mrr', 'ndcg_at_10'],
  samples = DEFAULT_BOOTSTRAP_SAMPLES, seed = DEFAULT_BOOTSTRAP_SEED, confidence = 0.95,
} = {}) {
  const byIdA = new Map((rowsA ?? []).map((r) => [r.id, r]));
  const byIdB = new Map((rowsB ?? []).map((r) => [r.id, r]));
  const queryById = new Map((queries ?? []).map((q) => [q.id, q]));
  const out = { byMetric: {}, perQuery: {}, samples, seed, confidence, groupBy: 'query.group' };
  for (const metric of metrics) {
    const records = [];
    const perQuery = [];
    for (const q of queries ?? []) {
      const ra = byIdA.get(q.id);
      const rb = byIdB.get(q.id);
      const a = queryMetricValue(ra, metric);
      const b = queryMetricValue(rb, metric);
      if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) continue;
      const group = groupKeyOf(queryById.get(q.id) ?? q);
      records.push({ id: q.id, group, a, b });
      perQuery.push({ id: q.id, group, a, b, delta: a - b });
    }
    const gains = perQuery.filter((r) => r.delta > 1e-12);
    const losses = perQuery.filter((r) => r.delta < -1e-12);
    out.byMetric[metric] = {
      queryLevel: pairedQueryBootstrap({ records, samples, seed, confidence }),
      groupLevel: pairedGroupBootstrap({ records, samples, seed, confidence }),
      gains: gains.map((r) => r.id),
      losses: losses.map((r) => r.id),
      gainCount: gains.length,
      lossCount: losses.length,
      tiedCount: perQuery.length - gains.length - losses.length,
    };
    out.perQuery[metric] = perQuery;
  }
  return out;
}
