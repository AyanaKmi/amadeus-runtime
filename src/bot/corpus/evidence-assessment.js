// Formal evidence sufficiency assessment (TA-01 Round 01 R05/R06).
//
// Pure, deterministic post-retrieval assessment. It integrates the existing
// evidence diagnostics, admission/confidence result, citation/locator fields
// and result metadata (freshness, conflicts, corroboration). It never uses a
// single top score / vector similarity as proof of sufficiency and never
// changes ranking or permissions. Default confidence mode stays diagnostic.
//
// Optional policy supports requirements such as specified sources, realtime
// freshness, multi-evidence or citations without introducing a new prompt
// system. The policy only changes the returned assessment state/reasons; it
// does not mutate results or reject requests in diagnostic mode.

import { normalizeQuery, tokenize } from './query-analysis.js';

export const EVIDENCE_ASSESSMENT_STATES = Object.freeze([
  'sufficient', 'partial', 'conflicting', 'insufficient', 'unavailable', 'unknown',
]);

export const EVIDENCE_ASSESSMENT_SEMANTICS =
  'diagnostic_evidence_sufficiency_not_factual_correctness_probability';

export const DEFAULT_EVIDENCE_ASSESSMENT_POLICY = Object.freeze({
  mode: 'diagnostic',
  requiredSources: Object.freeze([]),
  realtime: false,
  maxAgeHours: null,
  multiEvidence: false,
  requireCitations: false,
  minDistinctSources: null,
});

const REQUIREMENT_FIELDS = Object.freeze([
  'docId', 'topicId', 'sourceType', 'org', 'title', 'authority', 'itemId',
]);
const SOURCE_FIELDS = Object.freeze([...REQUIREMENT_FIELDS, 'any']);

function asBoolean(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 'true' || value === 1;
}

function normalizeRequirement(input) {
  if (input == null) return null;
  if (typeof input === 'string') {
    const value = input.trim();
    return value ? { match: { any: value }, minCount: 1 } : null;
  }
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  const match = {};
  const addMatchField = (field, value) => {
    if (!SOURCE_FIELDS.includes(field)) return;
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      match[field] = String(value).trim();
    }
  };
  // Accept already-normalized { match, minCount } shapes (idempotence).
  if (input.match && typeof input.match === 'object' && !Array.isArray(input.match)) {
    for (const [field, value] of Object.entries(input.match)) addMatchField(field, value);
  }
  for (const field of REQUIREMENT_FIELDS) addMatchField(field, input[field]);
  if (!Object.keys(match).length) {
    const any = input.value ?? input.name ?? input.source;
    addMatchField('any', any);
  }
  if (!Object.keys(match).length) return null;
  const minRaw = Number(input.minCount ?? input.min ?? 1);
  const minCount = Number.isFinite(minRaw) ? Math.max(1, Math.trunc(minRaw)) : 1;
  return { match, minCount };
}

function normalizeRequirements(raw, policySource) {
  const list = [];
  const push = (value) => {
    const normalized = normalizeRequirement(value);
    if (normalized) list.push(normalized);
  };
  if (Array.isArray(raw)) for (const item of raw) push(item);
  else if (raw != null) push(raw);
  for (const [key, field] of [
    ['requiredDocIds', 'docId'],
    ['requiredTopicIds', 'topicId'],
    ['requiredSourceTypes', 'sourceType'],
    ['requiredAuthorities', 'authority'],
  ]) {
    const values = policySource?.[key];
    if (Array.isArray(values)) {
      for (const value of values) push({ [field]: value });
    } else if (typeof values === 'string' && values.trim()) {
      push({ [field]: values });
    }
  }
  // De-duplicate identical requirements when callers mix convenience aliases.
  const seen = new Set();
  return list.filter((req) => {
    const key = `${JSON.stringify(req.match)}:${req.minCount}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function normalizeEvidenceAssessmentPolicy(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const mode = ['diagnostic', 'off', 'enforce'].includes(source.mode) ? source.mode : 'diagnostic';
  const requiredSources = normalizeRequirements(
    source.requiredSources ?? source.sources ?? source.requiredSource ?? null,
    source,
  );
  const maxAgeRaw = source.maxAgeHours ?? source.realtimeMaxAgeHours ?? null;
  const maxAgeHours = maxAgeRaw !== null && Number.isFinite(Number(maxAgeRaw)) && Number(maxAgeRaw) > 0
    ? Number(maxAgeRaw) : null;
  const minDistinctRaw = source.minDistinctSources ?? source.minDistinctDocs ?? null;
  const minDistinctSources = minDistinctRaw !== null && Number.isFinite(Number(minDistinctRaw)) && Number(minDistinctRaw) >= 1
    ? Math.trunc(Number(minDistinctRaw)) : null;
  const realtime = asBoolean(source.realtime ?? source.requireRealtime, false) || maxAgeHours !== null;
  return {
    mode,
    requiredSources,
    realtime,
    maxAgeHours,
    multiEvidence: asBoolean(source.multiEvidence ?? source.multiEvidenceExpected, false),
    requireCitations: asBoolean(source.requireCitations ?? source.requireCitation, false),
    minDistinctSources,
  };
}

function sourceText(source) {
  const candidates = [source?.snippet, source?.text, source?.chunk?.text];
  for (const value of candidates) if (typeof value === 'string' && value) return value;
  return '';
}

function normalizeSource(result, index, evidenceSource, evalDate) {
  const obj = result && typeof result === 'object' ? result : {};
  const src = obj.source && typeof obj.source === 'object' ? obj.source : {};
  const locator = obj.locator && typeof obj.locator === 'object'
    ? obj.locator
    : (evidenceSource?.locator ?? null);
  const warnings = Array.isArray(obj.warnings) ? obj.warnings
    : (Array.isArray(evidenceSource?.warnings) ? evidenceSource.warnings : []);
  const conflicts = Array.isArray(obj.conflicts) ? obj.conflicts
    : (Array.isArray(evidenceSource?.conflicts) ? evidenceSource.conflicts : []);
  const effectiveUntil = obj.effectiveUntil ?? evidenceSource?.effectiveUntil ?? null;
  const expired = obj.expired === true || evidenceSource?.expired === true
    || Boolean(effectiveUntil && evalDate && String(effectiveUntil).slice(0, 10) < String(evalDate).slice(0, 10));
  const freshness = obj.freshness ?? evidenceSource?.freshness ?? null;
  const stale = freshness === 'stale' || expired || warnings.includes('stale')
    || obj.notYetEffective === true || evidenceSource?.notYetEffective === true
    || warnings.includes('not_yet_effective');
  const cite = typeof obj.cite === 'string' && obj.cite.trim()
    ? obj.cite.trim()
    : (typeof evidenceSource?.cite === 'string' && evidenceSource.cite.trim() ? evidenceSource.cite.trim() : null);
  const hasLocator = Boolean(locator && (locator.chunkId != null || locator.charStart != null || locator.charEnd != null));
  const admitted = obj.admissible !== false && obj.admitted !== false && evidenceSource?.admitted !== false;
  const score = Number.isFinite(obj.score) ? obj.score
    : (Number.isFinite(evidenceSource?.score) ? evidenceSource.score : null);
  return {
    index,
    itemId: obj.itemId != null ? String(obj.itemId) : (evidenceSource?.itemId ?? null),
    docId: obj.docId ?? src.docId ?? evidenceSource?.docId ?? null,
    topicId: obj.topicId ?? src.topicId ?? evidenceSource?.topicId ?? null,
    sourceType: obj.sourceType ?? src.sourceType ?? evidenceSource?.sourceType ?? null,
    org: obj.org ?? src.org ?? evidenceSource?.org ?? null,
    title: obj.title ?? src.title ?? evidenceSource?.title ?? null,
    authority: obj.authority ?? src.authority ?? evidenceSource?.authority ?? null,
    identity: obj.identity ?? evidenceSource?.identity ?? null,
    freshness,
    notYetEffective: obj.notYetEffective === true || evidenceSource?.notYetEffective === true,
    expired,
    stale,
    warnings,
    corroboration: obj.corroboration ?? evidenceSource?.corroboration ?? null,
    conflicts,
    cite,
    hasCitation: Boolean(cite),
    locator,
    hasLocator,
    citationComplete: Boolean(cite && hasLocator),
    publishedAt: obj.publishedAt ?? evidenceSource?.publishedAt ?? null,
    importedAt: obj.importedAt ?? null,
    effectiveFrom: obj.effectiveFrom ?? evidenceSource?.effectiveFrom ?? null,
    effectiveUntil,
    score,
    admitted,
    hasText: Boolean(evidenceSource?.hasText) || sourceText(obj).length > 0,
  };
}

function parseTimestampMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

// Generic claim-term extraction for evidence sufficiency. Question words and
// grammatical particles are removed (en/zh/ja) so entity/identifier matches
// alone cannot make a claim look sufficient when the asked attribute/condition
// is absent from the evidence text.
const CLAIM_STOPWORDS_EN = new Set((
  'a an the is are was were be been being am do does did doing how what when where why which who whom whose '
  + 'to in on at of for from by with about into over under between and or but if then than as this that these those '
  + 'it its i me my we our you your he she they them their can could should would will shall may might must have has had '
  + 'please tell explain describe compare difference vs versus respectively much many long often there here only also '
  + 'not no yes any all each per via after before during while so such some more most less least very just get got'
).split(/\s+/));

const CJK_CLAIM_STOP_PHRASES = [
  '\u4ec0\u4e48\u65f6\u5019', '\u4e3a\u4ec0\u4e48', '\u662f\u4ec0\u4e48', '\u662f\u591a\u5c11',
  '\u6709\u4ec0\u4e48', '\u6709\u54ea\u4e9b', '\u6709\u51e0\u4e2a', '\u591a\u5c11\u6b21',
  '\u591a\u4e45', '\u4ec0\u4e48', '\u591a\u5c11', '\u600e\u4e48', '\u5982\u4f55', '\u600e\u6837',
  '\u54ea\u4e2a', '\u54ea\u4e9b', '\u54ea\u91cc', '\u54ea\u513f', '\u54ea\u4e00', '\u662f\u5426',
  '\u80fd\u5426', '\u53ef\u4ee5', '\u5e94\u8be5', '\u5206\u522b', '\u5404\u81ea', '\u8bf7\u95ee',
  '\u4e00\u4e0b', '\u4ee5\u53ca', '\u8fd8\u662f', '\u6216\u8005', '\u4e3a\u4f55', '\u8c01',
  '\u51e0', '\u7684', '\u662f', '\u5417', '\u5462', '\u5427', '\u548c', '\u4e0e', '\u53ca',
  '\u5728', '\u4f55', '\u8ab0',
].sort((a, b) => b.length - a.length);

function stripCjkClaimStopPhrases(normalized) {
  let out = normalized;
  for (const phrase of CJK_CLAIM_STOP_PHRASES) {
    if (out.includes(phrase)) out = out.split(phrase).join(' ');
  }
  return out;
}

function claimTokensFor(query) {
  const normalized = stripCjkClaimStopPhrases(normalizeQuery(query));
  const seen = new Set();
  for (const token of tokenize(normalized)) {
    if (!token || seen.has(token)) continue;
    if (CLAIM_STOPWORDS_EN.has(token)) continue;
    if (/^[a-z]$/.test(token)) continue;
    if (/^[\u3040-\u30ff]+$/.test(token)) continue;
    seen.add(token);
  }
  return [...seen];
}

function claimTextForResult(result, evidenceSource) {
  const parts = [];
  for (const value of [
    result?.snippet, result?.text, result?.chunk?.text,
    evidenceSource?.snippet, evidenceSource?.text, evidenceSource?.chunk?.text,
  ]) {
    if (typeof value === 'string' && value) parts.push(value);
  }
  return normalizeQuery(parts.join(' '));
}

function buildClaimSupport({ query, results, admittedSources, evidenceSources, evidence }) {
  const claimTokens = claimTokensFor(query);
  const evidenceCoverage = evidence && typeof evidence === 'object' ? evidence.coverage : null;
  const diagnosticCoverage = evidenceCoverage?.unionTermCoverage ?? evidenceCoverage?.termCoverage ?? null;
  const texts = [];
  for (const source of admittedSources) {
    const index = source.index;
    const result = Array.isArray(results) ? results[index] : null;
    const rawEvidenceSource = Array.isArray(evidenceSources) ? evidenceSources[index] : null;
    const text = claimTextForResult(result, rawEvidenceSource);
    if (text) texts.push(text);
  }
  const combined = texts.join(' ');
  const textAvailable = combined.length > 0;
  const missingTerms = [];
  let matched = 0;
  for (const token of claimTokens) {
    if (textAvailable && combined.includes(token)) matched += 1;
    else if (textAvailable) missingTerms.push(token);
  }
  let claimCoverage = null;
  let basis = 'unavailable';
  if (claimTokens.length === 0) {
    claimCoverage = 1;
    basis = 'no_claim_terms';
  } else if (textAvailable) {
    claimCoverage = matched / claimTokens.length;
    basis = 'result_text';
  } else if (diagnosticCoverage && Number.isFinite(Number(diagnosticCoverage.coverage))) {
    claimCoverage = Math.max(0, Math.min(1, Number(diagnosticCoverage.coverage)));
    basis = 'diagnostic_term_coverage';
  }
  const claimTermCount = claimTokens.length;
  const requiredCoverage = claimTermCount <= 4 ? 0.5 : 0.75;
  const supported = claimCoverage == null ? true : claimCoverage >= requiredCoverage;
  return {
    evaluated: claimCoverage != null,
    supported,
    basis,
    claimTermCount,
    matchedClaimTermCount: textAvailable ? matched : null,
    claimCoverage: claimCoverage == null ? null : Math.round(claimCoverage * 10000) / 10000,
    requiredCoverage,
    queryTermCount: diagnosticCoverage && Number.isFinite(Number(diagnosticCoverage.total))
      ? Number(diagnosticCoverage.total) : null,
    missingTerms: missingTerms.slice(0, 8),
  };
}

function matchesRequirement(source, match) {
  for (const [field, expected] of Object.entries(match)) {
    const normalizedExpected = String(expected).toLowerCase();
    if (field === 'any') {
      const values = [source.docId, source.topicId, source.sourceType, source.org,
        source.title, source.authority, source.itemId]
        .filter((v) => v != null).map((v) => String(v).toLowerCase());
      if (!values.includes(normalizedExpected)) return false;
    } else {
      const actual = source[field];
      if (actual === null || actual === undefined) return false;
      if (String(actual).toLowerCase() !== normalizedExpected) return false;
    }
  }
  return true;
}

function baseStateFromInputs({ evidence, insufficient, results }) {
  if (evidence && typeof evidence === 'object' && EVIDENCE_ASSESSMENT_STATES.includes(evidence.status)) {
    return { state: evidence.status, reasons: Array.isArray(evidence.reasons) ? evidence.reasons.slice() : [] };
  }
  if (insufficient && typeof insufficient === 'object') {
    const reason = insufficient.reason ?? 'insufficient_evidence';
    const detailReasons = Array.isArray(insufficient.detail?.reasons) ? insufficient.detail.reasons : [];
    return {
      state: 'insufficient',
      reasons: [reason, ...detailReasons],
    };
  }
  if (!Array.isArray(results)) return { state: 'unavailable', reasons: ['retrieval_unavailable'] };
  if (results.length === 0) return { state: 'insufficient', reasons: ['no_results'] };
  return { state: 'unknown', reasons: ['evidence_diagnostics_missing'] };
}

function compactEvidenceSummary(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  return {
    status: evidence.status ?? 'unknown',
    reasons: Array.isArray(evidence.reasons) ? evidence.reasons.slice() : [],
    coverage: evidence.coverage ? {
      resultCount: evidence.coverage.resultCount ?? null,
      admittedCount: evidence.coverage.admittedCount ?? null,
      sourcesWithText: evidence.coverage.sourcesWithText ?? null,
      textAvailable: evidence.coverage.textAvailable ?? null,
      identifierCoverage: evidence.coverage.identifierCoverage ?? null,
      unionIdentifierCoverage: evidence.coverage.unionIdentifierCoverage ?? null,
      lexicalCoverage: evidence.coverage.lexicalCoverage ?? null,
      unionLexicalCoverage: evidence.coverage.unionLexicalCoverage ?? null,
      distinctDocs: evidence.coverage.distinctDocs ?? null,
      lexicalDenseTop1Agreement: evidence.coverage.lexicalDenseTop1Agreement ?? null,
    } : null,
    layers: evidence.layers ? {
      retrieval: evidence.layers.retrieval ? { ...evidence.layers.retrieval } : null,
      admission: evidence.layers.admission ? {
        mode: evidence.layers.admission.mode ?? null,
        status: evidence.layers.admission.status ?? null,
        reasons: Array.isArray(evidence.layers.admission.reasons) ? evidence.layers.admission.reasons.slice() : [],
        diagnosticSufficient: evidence.layers.admission.diagnosticSufficient === true,
        changesRanking: false,
      } : null,
      answerGrounding: evidence.layers.answerGrounding ? { ...evidence.layers.answerGrounding } : null,
    } : null,
  };
}

/**
 * Assemble a formal evidence assessment from search output and optional policy.
 * Every state is one of sufficient|partial|conflicting|insufficient|unavailable|unknown.
 */
export function buildEvidenceAssessment({
  query = '',
  results = [],
  evidence = null,
  confidence = null,
  retrieval = null,
  insufficient = null,
  policy = null,
  nowMs = null,
  evalDate = null,
} = {}) {
  const normalizedPolicy = normalizeEvidenceAssessmentPolicy(policy ?? {});
  const base = baseStateFromInputs({ evidence, insufficient, results });
  const evidenceResult = results ?? [];
  const evidenceSources = Array.isArray(evidence?.sources) ? evidence.sources : [];
  const sources = Array.isArray(evidenceResult)
    ? evidenceResult.map((result, index) => normalizeSource(result, index, evidenceSources[index] ?? null, evalDate))
    : [];
  const admittedSources = sources.filter((source) => source.admitted);

  const reasons = [...base.reasons];
  const addReason = (code) => { if (code && !reasons.includes(code)) reasons.push(code); };

  const retrievalMeta = retrieval && typeof retrieval === 'object' ? retrieval : {};
  const retrievalCheck = {
    requestedMode: retrievalMeta.requestedMode ?? 'lexical',
    effectiveMode: retrievalMeta.effectiveMode ?? retrievalMeta.requestedMode ?? 'lexical',
    routingReason: retrievalMeta.routingReason ?? null,
    fallbackReason: retrievalMeta.fallbackReason ?? null,
    degraded: Boolean(retrievalMeta.fallbackReason) || retrievalMeta.degraded === true,
    embeddingLoaded: retrievalMeta.embeddingLoaded === true,
    embeddingTriggered: retrievalMeta.embeddingTriggered === true,
  };

  // Admission / confidence integration: the existing empirical admission is a
  // feature check, not a probability; it can downgrade sufficient -> partial.
  const confidenceMeta = confidence && typeof confidence === 'object' ? confidence : null;
  const admissionMode = confidenceMeta?.mode
    ?? evidence?.confidence?.mode
    ?? evidence?.layers?.admission?.mode
    ?? 'diagnostic';
  const assessmentConfidenceMode = ['off', 'diagnostic', 'enforce'].includes(admissionMode)
    ? admissionMode
    : normalizedPolicy.mode;
  const admissionReasons = Array.isArray(confidenceMeta?.reasons) ? confidenceMeta.reasons.slice()
    : (Array.isArray(evidence?.confidence?.reasons) ? evidence.confidence.reasons.slice() : []);
  const admissionSufficient = confidenceMeta && typeof confidenceMeta.sufficient === 'boolean'
    ? confidenceMeta.sufficient
    : (typeof evidence?.confidence?.sufficient === 'boolean' ? evidence.confidence.sufficient : null);
  const admissionCheck = {
    mode: admissionMode,
    available: admissionSufficient !== null,
    status: admissionSufficient === null ? 'unknown' : admissionSufficient ? 'sufficient' : 'insufficient',
    diagnosticSufficient: admissionSufficient,
    empiricalScore: Number.isFinite(confidenceMeta?.empiricalScore) ? confidenceMeta.empiricalScore : null,
    reasons: admissionReasons,
    changesRanking: false,
  };

  const conflictSources = admittedSources.filter((source) => source.corroboration === 'conflict'
    || source.conflicts.length > 0 || source.warnings.includes('conflict')
    || source.warnings.includes('conflict_counterpart_below_floor'));
  const conflictCheck = {
    status: conflictSources.length > 0 || base.state === 'conflicting' ? 'conflicting' : 'clear',
    count: conflictSources.length,
    itemIds: conflictSources.map((source) => source.itemId).filter(Boolean),
  };

  const staleSources = admittedSources.filter((source) => source.stale);
  const freshnessCheck = {
    topFreshness: admittedSources[0]?.freshness ?? null,
    freshCount: admittedSources.filter((source) => source.freshness === 'fresh' && !source.stale).length,
    staleCount: staleSources.length,
    unknownFreshnessCount: admittedSources.filter((source) => source.freshness == null || source.freshness === 'unknown').length,
    staleItemIds: staleSources.map((source) => source.itemId).filter(Boolean),
  };

  const citations = {
    total: admittedSources.length,
    withCitation: admittedSources.filter((source) => source.hasCitation).length,
    withLocator: admittedSources.filter((source) => source.hasLocator).length,
    complete: admittedSources.filter((source) => source.citationComplete).length,
    missingItemIds: admittedSources.filter((source) => !source.citationComplete)
      .map((source) => source.itemId).filter(Boolean),
  };
  citations.allComplete = citations.total > 0 && citations.complete === citations.total;

  const requirementResults = normalizedPolicy.requiredSources.map((req) => {
    const matched = admittedSources.filter((source) => matchesRequirement(source, req.match));
    return {
      match: { ...req.match },
      minCount: req.minCount,
      matchedCount: matched.length,
      satisfied: matched.length >= req.minCount,
      matchedItemIds: matched.slice(0, 5).map((source) => source.itemId).filter(Boolean),
    };
  });
  const missingRequirements = requirementResults.filter((req) => !req.satisfied);
  const sourcesCheck = {
    required: requirementResults.length,
    satisfied: requirementResults.length - missingRequirements.length,
    allSatisfied: missingRequirements.length === 0,
    requirements: requirementResults,
    missingRequirements,
  };

  const distinctSources = new Set(admittedSources.map((source) => source.docId ?? source.topicId ?? source.itemId)
    .filter((value) => value != null && value !== '')).size;
  const multiCheck = {
    required: normalizedPolicy.multiEvidence,
    expected: normalizedPolicy.multiEvidence,
    distinctSources,
    satisfied: !normalizedPolicy.multiEvidence || distinctSources >= 2,
  };

  // Realtime / recency requirement. Freshness metadata wins over raw scores.
  const nowValue = nowMs !== null && Number.isFinite(Number(nowMs))
    ? Number(nowMs)
    : (evalDate ? parseTimestampMs(evalDate) : null);
  const realtimeEligible = admittedSources.filter((source) => {
    if (source.stale) return false;
    if (source.freshness !== 'fresh') return false;
    if (normalizedPolicy.maxAgeHours != null) {
      const ts = parseTimestampMs(source.publishedAt ?? source.importedAt ?? source.effectiveFrom);
      if (ts === null || nowValue === null) return false;
      const ageHours = (nowValue - ts) / 3600000;
      if (ageHours > normalizedPolicy.maxAgeHours) return false;
    }
    return true;
  });
  const explicitlyStale = admittedSources.filter((source) => source.stale
    || (normalizedPolicy.maxAgeHours != null && (() => {
      const ts = parseTimestampMs(source.publishedAt ?? source.importedAt ?? source.effectiveFrom);
      if (ts === null || nowValue === null) return false;
      return (nowValue - ts) / 3600000 > normalizedPolicy.maxAgeHours;
    })()));
  const unknownFreshness = admittedSources.filter((source) => source.freshness == null || source.freshness === 'unknown');
  const topIsFreshEligible = admittedSources.length > 0
    && realtimeEligible.some((source) => source.index === admittedSources[0].index);
  const realtimeCheck = {
    required: normalizedPolicy.realtime,
    satisfied: !normalizedPolicy.realtime || (realtimeEligible.length > 0 && topIsFreshEligible),
    maxAgeHours: normalizedPolicy.maxAgeHours,
    freshEligibleCount: realtimeEligible.length,
    explicitlyStaleCount: explicitlyStale.length,
    unknownFreshnessCount: unknownFreshness.length,
    topFreshness: freshnessCheck.topFreshness,
    freshSourceNotTop: normalizedPolicy.realtime && realtimeEligible.length > 0 && !topIsFreshEligible,
  };

  const claimSupport = buildClaimSupport({ query, results, admittedSources, evidenceSources, evidence });
  let state = base.state;
  if (conflictCheck.status === 'conflicting'
    && !['conflicting', 'unavailable', 'insufficient'].includes(state)) {
    state = 'conflicting';
  }
  if (state === 'sufficient' && claimSupport.evaluated && !claimSupport.supported) {
    state = 'partial';
    addReason('claim_terms_insufficient');
  }
  const hasQueryIdentifiers = Boolean(
    evidence?.coverage?.identifierCoverage || evidence?.coverage?.unionIdentifierCoverage
    || evidenceSources.some((source) => source && source.identifierCoverage),
  );
  if (state === 'partial' && !hasQueryIdentifiers
    && base.reasons.includes('partial_term_coverage')
    && claimSupport.evaluated && claimSupport.claimTermCount > 0
    && claimSupport.claimCoverage === 0) {
    state = 'insufficient';
    addReason('no_claim_term_support');
  }
  const downgrade = (next) => {
    const order = { sufficient: 4, partial: 3, unknown: 2, insufficient: 1, conflicting: 0, unavailable: 0 };
    if ((order[next] ?? 0) < (order[state] ?? 0)) state = next;
  };
  const canApplyPolicy = !['conflicting', 'unavailable', 'insufficient'].includes(state);

  if (state === 'conflicting') {
    addReason('conflicting_evidence');
  } else if (state === 'unavailable') {
    addReason('retrieval_unavailable');
  } else if (state === 'insufficient') {
    // Keep existing evidence/admission reasons; still record policy failures.
    if (normalizedPolicy.requireCitations && (admittedSources.length === 0 || citations.withCitation === 0)) {
      addReason('citation_missing');
    }
    if (normalizedPolicy.multiEvidence && distinctSources < 2) addReason('multi_evidence_source_missing');
    if (missingRequirements.length > 0) addReason('required_source_missing');
    if (normalizedPolicy.realtime && realtimeEligible.length === 0) {
      if (explicitlyStale.length > 0) addReason('realtime_source_stale');
      else if (unknownFreshness.length > 0) addReason('realtime_freshness_unknown');
      else addReason('realtime_source_not_fresh');
    }
  }
  if (canApplyPolicy) {
    if (admissionSufficient === false) {
      addReason('admission_insufficient');
      for (const reason of admissionReasons) addReason(reason);
      downgrade('partial');
    }
    if (normalizedPolicy.multiEvidence && distinctSources < 2) {
      addReason('multi_evidence_source_missing');
      downgrade('partial');
    }
    if (normalizedPolicy.minDistinctSources != null && distinctSources < normalizedPolicy.minDistinctSources) {
      addReason('insufficient_distinct_sources');
      downgrade('partial');
    }
    if (normalizedPolicy.requireCitations) {
      if (admittedSources.length === 0 || citations.withCitation === 0) {
        addReason('citation_missing');
        downgrade('insufficient');
      } else if (!citations.allComplete) {
        addReason('citations_incomplete');
        downgrade('partial');
      }
    }
    if (missingRequirements.length > 0) {
      addReason('required_source_missing');
      downgrade(sourcesCheck.satisfied === 0 ? 'insufficient' : 'partial');
    }
    if (normalizedPolicy.realtime) {
      if (realtimeEligible.length === 0) {
        if (explicitlyStale.length > 0) {
          addReason('realtime_source_stale');
          downgrade('insufficient');
        } else if (unknownFreshness.length > 0 || admittedSources.length === 0) {
          addReason('realtime_freshness_unknown');
          downgrade('unknown');
        } else {
          addReason('realtime_source_not_fresh');
          downgrade('insufficient');
        }
      } else if (!topIsFreshEligible) {
        addReason('realtime_fresh_source_not_top');
        downgrade('partial');
      }
    }
  }

  const checks = {
    retrieval: retrievalCheck,
    admission: admissionCheck,
    evidence: compactEvidenceSummary(evidence),
    claimSupport,
    conflicts: conflictCheck,
    freshness: freshnessCheck,
    citations,
    sources: sourcesCheck,
    multiEvidence: multiCheck,
    realtime: realtimeCheck,
  };

  const resultSources = admittedSources.map((source) => ({
    itemId: source.itemId,
    docId: source.docId,
    topicId: source.topicId,
    sourceType: source.sourceType,
    org: source.org,
    authority: source.authority,
    freshness: source.freshness,
    stale: source.stale,
    citationComplete: source.citationComplete,
    admitted: source.admitted,
  }));

  return {
    state,
    status: state,
    reasons: [...new Set(reasons)],
    policy: normalizedPolicy,
    checks,
    sources: resultSources,
    summary: {
      query: String(query ?? ''),
      resultCount: sources.length,
      admittedCount: admittedSources.length,
      distinctSources,
      topFreshness: freshnessCheck.topFreshness,
      conflictCount: conflictCheck.count,
      staleCount: freshnessCheck.staleCount,
      citationComplete: citations.complete,
    },
    changesRanking: false,
    confidence: {
      mode: assessmentConfidenceMode,
      diagnosticOnly: assessmentConfidenceMode !== 'enforce',
      sufficient: state === 'sufficient',
      status: state,
      reasons: [...new Set(reasons)],
      empiricalScore: Number.isFinite(confidenceMeta?.empiricalScore) ? confidenceMeta.empiricalScore : null,
      semantics: EVIDENCE_ASSESSMENT_SEMANTICS,
    },
    semantics: EVIDENCE_ASSESSMENT_SEMANTICS,
  };
}

export default {
  EVIDENCE_ASSESSMENT_STATES,
  EVIDENCE_ASSESSMENT_SEMANTICS,
  DEFAULT_EVIDENCE_ASSESSMENT_POLICY,
  normalizeEvidenceAssessmentPolicy,
  buildEvidenceAssessment,
};
