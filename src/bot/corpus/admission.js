// 证据准入的置信度/无答案判定：位于候选召回、地板与权限过滤之后。
//
// 这里不改变 passesFloor / 有效性 / 可见性 / 撤回 / 范围过滤语义，只回答
// “现有候选是否足以支撑作答”。所有分数都是经验分（empiricalScore），不是
// 校准概率；门禁规则使用相对覆盖与缺失标识符等可解释特征，不依赖单一全局
// BM25 绝对阈值（不同查询长度/词表下 BM25 不可直接比较）。

import { CONFIDENCE_MODES, RETRIEVAL_DEFAULTS } from '../../runtime/config-domains/retrieval-defaults.js';

export { CONFIDENCE_MODES };

export const DEFAULT_CONFIDENCE_POLICY = Object.freeze({
  // Independent frozen L3 acceptance did not meet the C06 adoption bar for
  // enforcement (falseReject >5%, lower Hit@5, small falseRecall gain).
  // Default is therefore diagnostic-only: compute and return empirical
  // confidence without changing results/rejecting. Explicit opt-in
  // `mode: 'enforce'` remains available for experiments with the current
  // thresholds; `off` disables confidence output.
  mode: RETRIEVAL_DEFAULTS.confidence.mode,
  minIdentifierCoverage: 0.5,
  // Conservative Latin-gate: only reject when Latin/digit query terms are
  // virtually absent (e.g. zero matches) and overall evidence is weak.
  // L3 multilingual dev showed that broader thresholds reject cross-lingual
  // answerable queries (English over Chinese evidence); keep broad values
  // available only as explicit opt-in policy overrides.
  minLatinCoverage: 0.05,
  lowLatinMaxEvidence: 0.32,
  minNoLatinCoverage: 0,
  minEvidenceCoverage: 0,
  minEmpiricalScore: 0
});

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function normalizeConfidencePolicy(policy = {}) {
  const merged = { ...DEFAULT_CONFIDENCE_POLICY, ...(typeof policy === 'object' && policy ? policy : {}) };
  // Admission policy fails closed on an invalid/unknown mode: never fall
  // through to enforce or any other active mode. The config descriptor repairs
  // persisted invalid values to the documented diagnostic default separately.
  if (!CONFIDENCE_MODES.includes(merged.mode)) merged.mode = 'off';
  for (const key of ['minIdentifierCoverage', 'minLatinCoverage', 'lowLatinMaxEvidence', 'minNoLatinCoverage', 'minEvidenceCoverage', 'minEmpiricalScore']) {
    const value = Number(merged[key]);
    merged[key] = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : DEFAULT_CONFIDENCE_POLICY[key];
  }
  return merged;
}

/**
 * 将候选证据特征压缩为经验置信分（非概率）。
 * 输入 feature 字段由检索层从最佳 chunk/条目标题/查询分析计算：
 * - evidenceCoverage: IDF 加权查询词覆盖率（chunk 与标题并集）
 * - chunkCoverage: 仅最佳 chunk 的加权覆盖率
 * - titleCoverage: IDF 加权标题覆盖率
 * - identifierCoverage / identifierCount: 查询技术标识符精确命中比例与数量
 * - latinCoverage / latinTermCount: 拉丁/数字查询词命中 IDF 比例与数量
 * - phraseMatched: 引号短语/标识符等精确短语命中
 * - distribution: 排序分布 { topScore, secondScore, margin, dominance }
 */
export function empiricalConfidence(features = {}) {
  const coverage = clamp01(features.evidenceCoverage);
  const title = clamp01(features.titleCoverage);
  const ident = features.identifierCount > 0 ? clamp01(features.identifierCoverage) : null;
  const latin = features.latinTermCount > 0 ? clamp01(features.latinCoverage) : null;
  const exact = ident != null ? ident : latin != null ? latin : 0;
  const phrase = features.phraseMatched ? 1 : 0;
  const margin = clamp01(features.distribution?.margin);
  const raw = 0.45 * coverage + 0.15 * title + 0.15 * exact + 0.10 * phrase + 0.15 * margin;
  return Math.round(raw * 10000) / 10000;
}

export function roundedFeatures(features = {}) {
  const round = (value) => Number.isFinite(Number(value)) ? Math.round(Number(value) * 10000) / 10000 : null;
  return {
    evidenceCoverage: round(features.evidenceCoverage),
    chunkCoverage: round(features.chunkCoverage),
    titleCoverage: round(features.titleCoverage),
    queryTermCount: features.queryTermCount ?? 0,
    matchedTermCount: features.matchedTermCount ?? 0,
    identifierCount: features.identifierCount ?? 0,
    identifierCoverage: round(features.identifierCoverage ?? 0),
    latinTermCount: features.latinTermCount ?? 0,
    latinCoverage: features.latinTermCount > 0 ? round(features.latinCoverage) : null,
    phraseMatched: Boolean(features.phraseMatched),
    rawBm25Normalized: round(features.rawBm25Normalized),
    distribution: features.distribution ? {
      topRatio: round(features.distribution.topRatio),
      secondRatio: round(features.distribution.secondRatio),
      margin: round(features.distribution.margin),
      dominance: round(features.distribution.dominance)
    } : null
  };
}

/**
 * 证据是否足以作答。默认策略关闭时仍可生成诊断；enforce 时返回 false
 * 由检索层转换为 insufficient { reason: 'insufficient_evidence' }。
 */
export function evaluateEvidenceSufficiency(features = {}, policy = {}) {
  const p = normalizeConfidencePolicy(policy);
  const reasons = [];
  const identifierCount = Number(features.identifierCount) || 0;
  const identifierCoverage = Number(features.identifierCoverage) || 0;
  const latinTermCount = Number(features.latinTermCount) || 0;
  const latinCoverage = Number(features.latinCoverage) || 0;
  const evidenceCoverage = Number(features.evidenceCoverage) || 0;

  if (identifierCount > 0 && identifierCoverage < p.minIdentifierCoverage) {
    reasons.push('missing_identifier');
  }
  // 拉丁/数字词几乎未命中时，只有在整体证据覆盖也偏低时才判定不足；避免把
  // 跨语言/中英混排或已匹配版本标识符的可答查询误拒。
  if (latinTermCount > 0 && latinCoverage < p.minLatinCoverage
    && evidenceCoverage < p.lowLatinMaxEvidence) {
    reasons.push('low_latin_coverage');
  }
  if (latinTermCount === 0 && evidenceCoverage < p.minNoLatinCoverage) {
    reasons.push('low_term_coverage');
  }
  if (p.minEvidenceCoverage > 0 && evidenceCoverage < p.minEvidenceCoverage) {
    reasons.push('low_evidence_coverage');
  }
  const empiricalScore = empiricalConfidence(features);
  if (p.minEmpiricalScore > 0 && empiricalScore < p.minEmpiricalScore) {
    reasons.push('low_empirical_score');
  }
  return {
    sufficient: reasons.length === 0,
    empiricalScore,
    reasons,
    features: roundedFeatures(features),
    policy: p
  };
}
