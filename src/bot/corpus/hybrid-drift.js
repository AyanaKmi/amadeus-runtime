// Embedding drift diagnostics (host-independent, dependency-free).
// 输入为合成或真实向量（Float32Array 或普通数组）；输出仅用于区分数值漂移与确定性缺陷。
// 无 I/O、无模型调用、无宿主配置依赖，可直接复制到其他项目。

/**
 * 比较参考向量与候选向量。
 * 输入：reference/candidate 必须均为 Float32Array 或 Array；否则按维度不匹配返回。
 * 输出字段：lengthMismatch, nonFinite, maxAbs(4位), meanAbs(4位), cosine(6位), l2(6位), dimension。
 * 非有限元素会被跳过并置 nonFinite=true；空向量 cosine 规则见下方 normA === normB。
 */
export function summarizeEmbeddingDelta(reference, candidate) {
  const a = reference instanceof Float32Array || Array.isArray(reference) ? reference : null;
  const b = candidate instanceof Float32Array || Array.isArray(candidate) ? candidate : null;
  if (!a || !b) {
    return { lengthMismatch: true, nonFinite: true, maxAbs: null, meanAbs: null, cosine: null, l2: null, dimension: null };
  }
  if (a.length !== b.length) {
    return { lengthMismatch: true, nonFinite: true, maxAbs: null, meanAbs: null, cosine: null, l2: null, dimension: null };
  }
  let maxAbs = 0;
  let sumAbs = 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  let sumSq = 0;
  let nonFinite = false;
  for (let i = 0; i < a.length; i += 1) {
    const va = Number(a[i]);
    const vb = Number(b[i]);
    if (!Number.isFinite(va) || !Number.isFinite(vb)) { nonFinite = true; continue; }
    const diff = Math.abs(va - vb);
    if (diff > maxAbs) maxAbs = diff;
    sumAbs += diff;
    sumSq += diff * diff;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const n = a.length || 1;
  const cosine = normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : (normA === normB ? 1 : 0);
  return {
    lengthMismatch: false,
    nonFinite,
    maxAbs: round4(maxAbs),
    meanAbs: round4(sumAbs / n),
    cosine: round6(cosine),
    l2: round6(Math.sqrt(sumSq)),
    dimension: a.length,
  };
}

/** 保留 4 位小数；非有限值返回 null。 */
export function round4(value) {
  return Number.isFinite(value) ? Math.round(value * 10000) / 10000 : null;
}

/** 保留 6 位小数；非有限值返回 null。 */
export function round6(value) {
  return Number.isFinite(value) ? Math.round(value * 1000000) / 1000000 : null;
}

/**
 * Classify a vector delta as exact / numerical_drift / bug.
 * Thresholds are empirical: q8 padding/batching noise is small (maxAbs <= 0.05,
 * cosine >= 0.99; observed 384-d q8 drift is maxAbs ~0.017 and cosine ~0.996)
 * and deterministic for identical inputs; non-finite values, dimension changes,
 * non-deterministic repeats or large/ranking-breaking differences are bugs, not
 * acceptable drift.
 *
 * 输入：{ reference, candidate, delta?, sameInputRepeat?, rankingImpactRegression?,
 *         maxAbsThreshold?, cosineThreshold?, repeatThreshold? }
 * delta 存在时直接复用，否则由 reference/candidate 计算；两者都缺失返回 bug/missing_vectors。
 * 输出：{ classification, reasons, stats, thresholds }；missing_vectors 时仅返回 classification/reasons/stats:null。
 */
export function classifyEmbeddingDrift({
  reference,
  candidate,
  delta = null,
  sameInputRepeat = null,
  rankingImpactRegression = false,
  maxAbsThreshold = 0.05,
  cosineThreshold = 0.99,
  repeatThreshold = 1e-6,
} = {}) {
  const stats = delta ?? (reference != null && candidate != null
    ? summarizeEmbeddingDelta(reference, candidate)
    : null);
  const reasons = [];
  if (!stats) return { classification: 'bug', reasons: ['missing_vectors'], stats: null };
  if (stats.lengthMismatch) reasons.push('dimension_mismatch');
  if (stats.nonFinite) reasons.push('non_finite_vector');
  if (stats.maxAbs === 0 && !stats.lengthMismatch && !stats.nonFinite) {
    return {
      classification: 'exact',
      reasons: ['identical_vectors'],
      stats,
      thresholds: { maxAbsThreshold, cosineThreshold, repeatThreshold },
    };
  }
  if (sameInputRepeat === true && Number(stats.maxAbs) > repeatThreshold) {
    reasons.push('non_deterministic_repeat');
  }
  if (Number(stats.maxAbs) > maxAbsThreshold) reasons.push('max_abs_exceeds_threshold');
  if (stats.cosine != null && Number(stats.cosine) < cosineThreshold) reasons.push('cosine_below_threshold');
  if (rankingImpactRegression) reasons.push('ranking_regression');
  const hardBugReasons = ['dimension_mismatch', 'non_finite_vector', 'non_deterministic_repeat',
    'max_abs_exceeds_threshold', 'cosine_below_threshold', 'ranking_regression'];
  if (reasons.some((r) => hardBugReasons.includes(r))) {
    return {
      classification: 'bug',
      reasons,
      stats,
      thresholds: { maxAbsThreshold, cosineThreshold, repeatThreshold },
    };
  }
  return {
    classification: 'numerical_drift',
    reasons: reasons.length ? reasons : ['small_vector_delta'],
    stats,
    thresholds: { maxAbsThreshold, cosineThreshold, repeatThreshold },
  };
}
