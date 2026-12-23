// Evidence-sufficiency diagnostics for TA-01 Phase 03-C1 (Agent E).
//
// Three layers are kept separate:
//   1) candidate recall: raw candidate generation/ranking
//   2) evidence admission: optional sufficiency gate over candidate features
//   3) model answer: final generated answer (NOT_RUN in these lab experiments)
//
// Default mode is diagnostic-only: features/scores are computed and logged but
// never change rankings or reject queries. Threshold/classifier rules are
// explicit opt-in experiments. Similarity/fusion score is NEVER treated as a
// calibrated probability that a claim is factually correct.

import { tokenize, normalizeQuery } from '../../../src/bot/corpus/query-analysis.js';
import {
  extractKeyIdentifiers, identifierCoverageForText, classifyQueryType,
} from './identifier-protection.mjs';

export const ADMISSION_MODES = Object.freeze(['off', 'diagnostic', 'enforce']);

export const DEFAULT_ADMISSION_POLICY = Object.freeze({
  mode: 'diagnostic',
  minIdentifierCoverage: 0.5,
  minLexicalCoverage: 0,
  minTop1Margin: 0,
  maxCoverageGapForMultiEvidence: 1,
  requireDenseBm25Top1Agreement: false,
  requireNoVersionTimeConflict: false,
  classifier: null, // explicit opt-in {weights:{...}, bias, threshold}
  thresholdVersion: 'admission-lab-v1',
});

export function normalizeAdmissionPolicy(policy = {}) {
  const merged = { ...DEFAULT_ADMISSION_POLICY, ...(typeof policy === 'object' && policy ? policy : {}) };
  if (!ADMISSION_MODES.includes(merged.mode)) merged.mode = 'diagnostic';
  for (const key of ['minIdentifierCoverage', 'minLexicalCoverage', 'minTop1Margin', 'maxCoverageGapForMultiEvidence']) {
    const n = Number(merged[key]);
    merged[key] = Number.isFinite(n) ? n : DEFAULT_ADMISSION_POLICY[key];
  }
  return merged;
}

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function codePointCompare(a, b) {
  return String(a) === String(b) ? 0 : (String(a) < String(b) ? -1 : 1);
}

function targetId(entry, target) {
  if (entry == null) return '';
  if (typeof entry === 'string') return entry;
  return String((target === 'chunk' ? entry.chunkId : entry.itemId) ?? entry.chunkId ?? entry.itemId ?? '');
}

function textForId(map, id) {
  if (map instanceof Map) return map.get(id) ?? '';
  return map?.[id] ?? '';
}

export function queryKeyTerms(query) {
  const tokens = tokenize(query);
  return [...new Set(tokens.filter((t) => String(t).length >= 1))];
}

function termCoverage(text, terms) {
  if (!terms.length) return { coverage: 0, matched: 0, total: 0 };
  const normalized = normalizeQuery(text);
  let matched = 0;
  for (const term of terms) {
    // For CJK bigram or latin word, normalized substring is a deterministic
    // lexical presence proxy (not semantic claim verification).
    if (normalized.includes(term)) matched += 1;
  }
  return { coverage: matched / terms.length, matched, total: terms.length };
}

function marginOf(ranking, target) {
  const ids = [];
  const scores = [];
  const seen = new Set();
  for (const entry of ranking ?? []) {
    const id = targetId(entry, target);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    scores.push(typeof entry === 'object' && entry !== null && Number.isFinite(entry.score) ? entry.score : null);
  }
  const top1 = scores[0];
  const top2 = scores[1];
  if (top1 == null || top2 == null || top1 <= 0) {
    return { available: false, top1Score: top1 ?? null, top2Score: top2 ?? null, margin: 0, ratio: null };
  }
  return {
    available: true,
    top1Score: top1,
    top2Score: top2,
    margin: clamp01((top1 - top2) / Math.abs(top1)),
    ratio: top2 / top1,
  };
}

/**
 * Compute diagnostic admission features for one query and its candidate result.
 * All features are deterministic and use only query/corpus/ranking content
 * (never dataset answer labels).
 */
export function computeAdmissionFeatures({
  query, target = 'item', ranking = [], lexicalRanking = [], denseRanking = [],
  candidateTextById = new Map(), lexicalIndex = null, corpus = null, entities = [],
  evalDate = '2026-12-17',
} = {}) {
  const identifiers = extractKeyIdentifiers(query, { entities });
  const queryType = classifyQueryType(query, identifiers);
  const topEntry = ranking?.[0] ?? null;
  const topId = targetId(topEntry, target);
  const topText = textForId(candidateTextById, topId);
  const topChunkId = typeof topEntry === 'object' ? topEntry.chunkId ?? null : null;
  const topItemId = typeof topEntry === 'object' ? topEntry.itemId ?? null : (target === 'item' ? topId : null);

  const idCoverage = identifierCoverageForText(topText, identifiers);
  let lexicalFeatures = null;
  if (lexicalIndex && typeof lexicalIndex.featuresFor === 'function' && (topItemId || topChunkId)) {
    lexicalFeatures = lexicalIndex.featuresFor(query, { itemId: topItemId, chunkId: target === 'chunk' ? topChunkId : null });
  }
  const lexicalCoverage = lexicalFeatures?.evidenceCoverage ?? termCoverage(topText, queryKeyTerms(query)).coverage;

  const fusedMargin = marginOf(ranking, target);
  const lexicalMargin = marginOf(lexicalRanking, target);
  const denseMargin = marginOf(denseRanking, target);
  const lexicalIds = (lexicalRanking ?? []).map((e) => targetId(e, target)).filter(Boolean).slice(0, 5);
  const denseIds = (denseRanking ?? []).map((e) => targetId(e, target)).filter(Boolean).slice(0, 5);
  const lexTop = lexicalIds[0] ?? null;
  const denseTop = denseIds[0] ?? null;
  const top1Agreement = Boolean(lexTop && denseTop && lexTop === denseTop);
  const overlapAt5 = (() => {
    if (!lexicalIds.length || !denseIds.length) return 0;
    const a = new Set(lexicalIds);
    const b = new Set(denseIds);
    let inter = 0;
    for (const id of a) if (b.has(id)) inter += 1;
    return inter / (a.size + b.size - inter);
  })();

  // Multi-evidence union coverage over top 5 unique candidates.
  const seen = new Set();
  const topTexts = [];
  for (const entry of ranking ?? []) {
    const id = targetId(entry, target);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    topTexts.push(textForId(candidateTextById, id));
    if (topTexts.length >= 5) break;
  }
  const queryTerms = queryKeyTerms(query);
  const unionText = topTexts.join(' ');
  const unionTermCov = termCoverage(unionText, queryTerms).coverage;
  const top1TermCov = termCoverage(topText, queryTerms).coverage;
  const unionIdCov = identifiers.length
    ? identifierCoverageForText(unionText, identifiers).coverage : 0;
  const distinctDocs = new Set();
  for (const entry of ranking ?? []) {
    const itemId = typeof entry === 'object' ? entry.itemId : target === 'item' ? entry : null;
    const itemMeta = corpus?.items?.find((it) => it.itemId === itemId);
    if (itemMeta?.docId) distinctDocs.add(itemMeta.docId);
  }

  // Missing required conditions: explicit identifiers/quoted spans/numbers not
  // present in the top candidate text.
  const missingRequiredConditions = [];
  if (identifiers.length && idCoverage.coverage < 1) {
    const missingIds = identifiers.filter((id) => identifierCoverageForText(topText, [id]).coverage < 1)
      .map((id) => id.raw);
    if (missingIds.length) missingRequiredConditions.push(`missing_identifiers:${missingIds.join(',')}`);
  }
  const quantities = (String(query ?? '').match(/\b\d+(?:\.\d+)?/g) ?? []);
  const missingQuantities = quantities.filter((qnum) => !String(topText).includes(qnum));
  if (quantities.length && missingQuantities.length) missingRequiredConditions.push('missing_quantity');
  if (queryType.queryType === 'identifier_mixed' && idCoverage.coverage === 0) {
    missingRequiredConditions.push('identifier_not_found_in_top_candidate');
  }

  // Version/time conflict from corpus metadata only (status/effectiveUntil/
  // contradicts), never dataset stale/conflict answer fields.
  const topItemMeta = corpus?.items?.find((it) => it.itemId === (topItemId ?? (target === 'item' ? topId : null)));
  let versionTimeConflict = false;
  const conflictSignals = [];
  if (topItemMeta) {
    if (topItemMeta.status && topItemMeta.status !== 'active') {
      versionTimeConflict = true;
      conflictSignals.push(`top_status:${topItemMeta.status}`);
    }
    if (topItemMeta.effectiveUntil && String(topItemMeta.effectiveUntil) < String(evalDate)) {
      versionTimeConflict = true;
      conflictSignals.push('top_expired');
    }
    const topContradicts = Array.isArray(topItemMeta.contradicts) ? topItemMeta.contradicts : [];
    const otherInTop = topContradicts.some((cid) => seen.has(cid));
    const contradictedByOther = (corpus?.items ?? []).some((it) => Array.isArray(it.contradicts)
      && it.contradicts.includes(topItemMeta.itemId) && seen.has(it.itemId));
    if (otherInTop || contradictedByOther) {
      versionTimeConflict = true;
      conflictSignals.push('conflicting_candidates_in_top');
    } else if (topContradicts.length) {
      conflictSignals.push('contradicts_metadata_present');
    }
  }
  // Superseded/expired sibling with strong lexical overlap to query (stale-
  // version trap), computed from corpus metadata and generic token overlap.
  const staleSiblingIds = [];
  for (const item of corpus?.items ?? []) {
    if (item.itemId === topItemMeta?.itemId) continue;
    const nonActive = (item.status && item.status !== 'active')
      || (item.effectiveUntil && String(item.effectiveUntil) < String(evalDate));
    if (!nonActive) continue;
    const text = `${item.title ?? ''} ${item.text ?? ''}`;
    const overlap = termCoverage(text, queryTerms).coverage;
    const idMatch = identifiers.length ? identifierCoverageForText(text, identifiers).coverage : 0;
    if (overlap >= 0.6 || idMatch >= 0.5) {
      staleSiblingIds.push(item.itemId);
    }
  }
  if (staleSiblingIds.length && /\b(current|latest|default|now|当前|最新|默认|現在|既定)\b|当前|最新|默认|現在|既定/i.test(query)) {
    versionTimeConflict = true;
    conflictSignals.push('stale_sibling_high_overlap');
  }

  const features = {
    lexicalCoverage: clamp01(lexicalCoverage),
    identifierCoverage: identifiers.length ? clamp01(idCoverage.coverage) : null,
    identifierCount: identifiers.length,
    top1Top2Margin: fuseMarginNumber(fusedMargin),
    lexicalTop1Top2Margin: fuseMarginNumber(lexicalMargin),
    denseTop1Top2Margin: fuseMarginNumber(denseMargin),
    denseBm25Top1Agreement: top1Agreement,
    denseBm25OverlapAt5: overlapAt5,
    multiEvidenceUnionTermCoverage: clamp01(unionTermCov),
    multiEvidenceTop1TermCoverage: clamp01(top1TermCov),
    multiEvidenceGain: clamp01(unionTermCov - top1TermCov),
    multiEvidenceUnionIdentifierCoverage: identifiers.length ? clamp01(unionIdCov) : null,
    distinctDocumentsInCandidates: distinctDocs.size,
    multiSourceAgreement: distinctDocs.size >= 2 && overlapAt5 > 0,
    missingRequiredConditions,
    versionTimeConflict,
    conflictSignals,
    staleSiblingIds,
    queryType: queryType.queryType,
    queryTermCount: queryTerms.length,
    topId,
    topItemId: topItemMeta?.itemId ?? topItemId,
    identifiers: identifiers.map((i) => ({ raw: i.raw, kind: i.kind, normalized: i.normalized })),
    semantics: 'diagnostic_features_not_factual_correctness_probability',
  };
  return features;
}

function fuseMarginNumber(m) {
  return m?.available ? Number(m.margin.toFixed(6)) : 0;
}

function sigmoid(x) {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

/**
 * Evaluate admission policy. Default diagnostic never rejects; enforce returns
 * admitted boolean and reasons; optional linear classifier is opt-in.
 */
export function evaluateAdmission(features, policyInput = {}) {
  const policy = normalizeAdmissionPolicy(policyInput);
  const reasons = [];
  const identifierCoverage = features.identifierCoverage;
  if (features.identifierCount > 0 && identifierCoverage != null
    && identifierCoverage < policy.minIdentifierCoverage) {
    reasons.push('missing_identifier');
  }
  if (policy.minLexicalCoverage > 0 && features.lexicalCoverage < policy.minLexicalCoverage) {
    reasons.push('low_lexical_coverage');
  }
  if (policy.minTop1Margin > 0 && features.top1Top2Margin < policy.minTop1Margin) {
    reasons.push('low_top1_margin');
  }
  if (policy.requireDenseBm25Top1Agreement && !features.denseBm25Top1Agreement) {
    reasons.push('dense_bm25_disagreement');
  }
  if (policy.requireNoVersionTimeConflict && features.versionTimeConflict) {
    reasons.push('version_time_conflict');
  }
  if (features.missingRequiredConditions.some((c) => c === 'missing_quantity')
    && policy.minLexicalCoverage >= 0.5) {
    reasons.push('missing_required_condition');
  }
  let classifierScore = null;
  if (policy.classifier && typeof policy.classifier === 'object') {
    const weights = policy.classifier.weights ?? {};
    const featureValues = {
      lexicalCoverage: features.lexicalCoverage,
      identifierCoverage: features.identifierCoverage ?? 0,
      top1Top2Margin: features.top1Top2Margin,
      denseBm25Top1Agreement: features.denseBm25Top1Agreement ? 1 : 0,
      multiEvidenceGain: features.multiEvidenceGain,
      versionTimeConflict: features.versionTimeConflict ? 1 : 0,
      missingConditionCount: features.missingRequiredConditions.length,
    };
    let linear = Number(policy.classifier.bias) || 0;
    for (const [name, weight] of Object.entries(weights)) {
      linear += (Number(weight) || 0) * (Number(featureValues[name]) || 0);
    }
    classifierScore = sigmoid(linear);
    const threshold = Number.isFinite(Number(policy.classifier.threshold))
      ? Number(policy.classifier.threshold) : 0.5;
    if (classifierScore < threshold) reasons.push('low_classifier_score');
  }
  const diagnosticSufficient = reasons.length === 0;
  if (policy.mode === 'off') {
    return { mode: 'off', admitted: true, diagnosticSufficient, reasons: [], features, classifierScore, policy };
  }
  if (policy.mode === 'enforce') {
    return {
      mode: 'enforce',
      admitted: diagnosticSufficient,
      diagnosticSufficient,
      reasons,
      features,
      classifierScore,
      policy,
    };
  }
  // diagnostic default: never rejects or changes ranking.
  return {
    mode: 'diagnostic',
    admitted: true,
    admissionDecision: 'diagnostic_only_no_rejection',
    diagnosticSufficient,
    diagnosticReasons: reasons,
    reasons: [],
    features,
    classifierScore,
    policy,
  };
}

/**
 * Three-layer summary for one query:
 * candidate recall (non-empty candidate list / evidence presence diagnostics),
 * admission (diagnostic or enforce), model answer (explicit NOT_RUN).
 */
export function threeLayerDecision({ features, policy = {}, candidateCount = 0 } = {}) {
  const admission = evaluateAdmission(features, policy);
  const candidateLayer = {
    layer: 'candidate_recall',
    candidateCount,
    recalled: candidateCount > 0,
    topId: features?.topId ?? null,
  };
  const admissionLayer = {
    layer: 'evidence_admission',
    mode: admission.mode,
    admitted: admission.admitted,
    diagnosticSufficient: admission.diagnosticSufficient,
    reasons: admission.mode === 'enforce' ? admission.reasons : (admission.diagnosticReasons ?? []),
    classifierScore: admission.classifierScore ?? null,
    features,
  };
  const answerLayer = {
    layer: 'model_answer',
    status: 'NOT_RUN',
    reason: 'no authorized generation model call in retrieval lab; admission != factual correctness',
  };
  return { candidateLayer, admissionLayer, answerLayer };
}

export { extractKeyIdentifiers, identifierCoverageForText, classifyQueryType };
