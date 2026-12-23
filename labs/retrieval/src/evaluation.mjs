// Summary helpers around scripts/retrieval-eval/metrics.mjs (Agent C's pure
// metric module; imported read-only, never modified).

import {
  evaluateRetrieval, buildRelevanceMap, normalizeRanking, roundMetric, DEFAULT_KS,
} from '../../../scripts/retrieval-eval/metrics.mjs';

export { evaluateRetrieval, buildRelevanceMap, normalizeRanking, DEFAULT_KS };

export function metricEntry(metric) {
  if (!metric) return { value: null, n: 0, numerator: 0 };
  return {
    value: metric.value == null ? null : roundMetric(metric.value, 4),
    n: metric.n ?? 0,
    ...(metric.numerator != null ? { numerator: metric.numerator } : {}),
  };
}

export function metricValuesOnly(evaluation) {
  const m = evaluation?.metrics ?? {};
  const out = {};
  for (const key of ['hit_at_1', 'hit_at_5', 'recall_at_5', 'recall_at_10', 'ndcg_at_10', 'mrr']) {
    if (m[key]) out[key] = metricEntry(m[key]);
  }
  return out;
}

export function multiEvidenceMetrics({ queries, rankings, target = 'item', split = 'dev' } = {}) {
  const selected = (queries ?? []).filter((q) => q.split === split && q.category === 'multi_evidence'
    && q.annotated !== false && q.answerable === true);
  const fullAt5 = [];
  const fullAt10 = [];
  const recallAt5 = [];
  const recallAt10 = [];
  const details = [];
  for (const q of selected) {
    const rel = buildRelevanceMap(q, { target });
    if (!rel.size) continue;
    const ids = normalizeRanking(rankings?.[q.id] ?? [], target).ids;
    const hit5 = ids.slice(0, 5).filter((id) => rel.has(id)).length;
    const hit10 = ids.slice(0, 10).filter((id) => rel.has(id)).length;
    fullAt5.push(hit5 === rel.size ? 1 : 0);
    fullAt10.push(hit10 === rel.size ? 1 : 0);
    recallAt5.push(hit5 / rel.size);
    recallAt10.push(hit10 / rel.size);
    details.push({
      id: q.id, relevantCount: rel.size, hit5, hit10,
      fullAt5: hit5 === rel.size, fullAt10: hit10 === rel.size,
      returnedTop10: ids.slice(0, 10),
    });
  }
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return {
    n: selected.length,
    fullRecallAt5: { value: mean(fullAt5), n: fullAt5.length },
    fullRecallAt10: { value: mean(fullAt10), n: fullAt10.length },
    meanRecallAt5: { value: mean(recallAt5), n: recallAt5.length },
    meanRecallAt10: { value: mean(recallAt10), n: recallAt10.length },
    details,
  };
}

export function summarizeEvaluation({ evaluation, queries, rankings, target = 'item', split = 'dev', timings = null }) {
  const metrics = metricValuesOnly(evaluation);
  const abstention = {
    falseRecall: metricEntry(evaluation.abstention.falseRecall),
    falseReject: metricEntry(evaluation.abstention.falseReject),
    wrongAdmission: metricEntry(evaluation.abstention.wrongAdmission),
    predictionSource: evaluation.abstention.predictionSource,
  };
  const categories = {};
  for (const [cat, block] of Object.entries(evaluation.categories ?? {})) {
    categories[cat] = {
      counts: block.counts,
      hit_at_5: metricEntry(block.metrics?.hit_at_5),
      recall_at_10: metricEntry(block.metrics?.recall_at_10),
      mrr: metricEntry(block.metrics?.mrr),
      ndcg_at_10: metricEntry(block.metrics?.ndcg_at_10),
      falseRecall: metricEntry(block.falseRecall),
      falseReject: metricEntry(block.falseReject),
    };
  }
  return {
    target,
    split,
    counts: evaluation.counts,
    metrics,
    abstention,
    multiEvidence: multiEvidenceMetrics({ queries, rankings, target, split }),
    categories,
    latency: evaluation.latency,
    latencyMs: evaluation.latency?.overall ?? null,
  };
}

export function categoryBreakdownFromRows(rows) {
  const out = {};
  for (const row of rows ?? []) {
    const cat = row.category ?? 'uncategorized';
    if (!out[cat]) out[cat] = [];
    out[cat].push(row);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)).map(([cat, list]) => {
    const scorable = list.filter((r) => r.scorable);
    const mean = (fn) => (scorable.length ? scorable.reduce((s, r) => s + (fn(r) ?? 0), 0) / scorable.length : null);
    const unans = list.filter((r) => r.answerability === 'unanswerable');
    const ans = list.filter((r) => r.answerability === 'answerable');
    return [cat, {
      n: list.length,
      scorable: scorable.length,
      hit_at_5: mean((r) => r.hit?.[5]),
      recall_at_10: mean((r) => r.recall?.[10]),
      mrr: mean((r) => r.mrr),
      ndcg_at_10: mean((r) => r.ndcg?.[10]),
      falseRecall: unans.length ? unans.filter((r) => r.predicted).length / unans.length : null,
      falseReject: ans.length ? ans.filter((r) => r.predicted === false).length / ans.length : null,
    }];
  }));
}
