// Host-independent query routing + evidence diagnostics (extracted from hybrid.js).
//
// Standalone ESM: no Electron/QQ/SQLite/config/real-model imports. All inputs
// (query, candidates, policy/confidence params, metadata) are passed directly.
// Deterministic pure functions only; diagnostics never represent factual
// correctness probabilities and are not admission policy.

import { normalizeQuery, tokenize } from './query-analysis.js';
import {
  extractKeyIdentifiers, identifierKindSummary, identifierCoverageForText
} from './hybrid-identifiers.js';

export const QUERY_TYPES = Object.freeze([
  'identifier_heavy', 'identifier_mixed', 'named_entity', 'mixed_script', 'natural_language',
]);

export const ROUTE_SUGGESTIONS = Object.freeze(['preferLexical', 'preferHybrid', 'uncertain']);

export const ROUTE_REASON_CODES = Object.freeze({
  QUOTED_LITERAL: 'quoted_literal',
  EXACT_IDENTIFIER: 'exact_identifier',
  CONFIG_KEY: 'config_key',
  API_PATH: 'api_path',
  FILENAME: 'filename',
  CLI_FLAG: 'cli_flag',
  VERSION: 'version',
  NUMERIC_MODEL: 'numeric_model',
  ERROR_CODE: 'error_code',
  SECTION_REFERENCE: 'section_reference',
  QUANTITY: 'quantity',
  MIXED_SCRIPT: 'mixed_script',
  CROSS_LINGUAL: 'cross_lingual',
  LOW_LEXICAL_OVERLAP: 'low_lexical_overlap',
  MULTI_EVIDENCE: 'multi_evidence',
  NATURAL_LANGUAGE: 'natural_language',
  NO_STRONG_SIGNAL: 'no_strong_signal',
  EMPTY_QUERY: 'empty_query',
});

// ---------------------------------------------------------------------------
// Deterministic query routing (C2-07A). Pure, no model calls, no auto switch.
// ---------------------------------------------------------------------------

const API_PATH_RE = /(?:^|[\s`'"(])\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)+|\bhttps?:\/\/[^\s`'"]+|\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/[A-Za-z0-9._~/-]+/;
const CONFIG_KEY_RE = /\b[A-Za-z][A-Za-z0-9]*(?:[._][A-Za-z_][A-Za-z0-9_]*)+\b|\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b|\b[a-z]+(?:[A-Z][a-z0-9]*)+\b/;
const NUMERIC_MODEL_RE = /\b(?:[A-Z]{1,6}[-_]?\d{1,5}[A-Za-z0-9-]*|[A-Za-z]{1,6}-\d{1,5}[A-Za-z0-9-]*)\b/;
const NATURAL_LANGUAGE_RE = /(?:\b(?:how|what|why|which|when|where|who|whom|whose|explain|describe|compare|difference|between|steps?|guide|best|should|does|do|can|could|would|is|are|was|were|tell me|help me)\b|如何|怎么|怎样|为什么|为何|什么是|是什么|多少|哪些|哪个|区别|比较|对比|说明|步骤|方法|是否|能否|可以|应该|吗|呢|请问)/i;
const MULTI_EVIDENCE_RE = /(?:\b(?:compare|versus|vs\.?|both|difference between|respectively|multiple|each of|all of)\b|对比|比较|区别|分别|各自|同时|多个|多份|多处|以及|还有)/i;
const VERSION = /\bv?\d+(?:\.\d+){1,3}\b/gi;
const FILENAME = /\b[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:toml|json|jsonl|md|txt|js|mjs|cjs|ts|tsx|yaml|yml|ini|cfg|conf|log|pdf|docx|xlsx|pptx|zip|tar|gz|csv|xml|html)\b/gi;
const MIXED_SCRIPT_TOKEN = /[\u3400-\u9fff\u3040-\u30ff][A-Za-z0-9_-]+|[A-Za-z0-9_-]+[\u3400-\u9fff\u3040-\u30ff]/g;

/** Input: raw query string. Output: 'ko'|'ja'|'zh'|'mixed'|'en'|null. */
export function detectQueryLanguage(raw) {
  const s = String(raw ?? '');
  const hasKana = /[\u3040-\u30ff]/.test(s);
  const hasHangul = /[\uac00-\ud7af]/.test(s);
  const hasCjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(s);
  const hasLatin = /[A-Za-z]/.test(s);
  if (hasHangul) return 'ko';
  if (hasKana) return 'ja';
  if (hasCjk && !hasLatin) return 'zh';
  if (hasCjk && hasLatin) return 'mixed';
  if (hasLatin) return 'en';
  return null;
}

/**
 * Low-cost deterministic route suggestion for a query.
 * Returns { suggestion, reasons, reasonCodes, features }. Never calls a model
 * and never enables auto routing by itself; callers must opt in explicitly.
 * All scoring signals are supplied via options (no host config).
 */
export function routeQuery(query, options = {}) {
  const raw = String(query ?? '');
  const trimmed = raw.trim();
  const entities = Array.isArray(options.entities) ? options.entities : [];
  const identifiers = extractKeyIdentifiers(trimmed, { entities });
  const kinds = new Set(identifiers.map((i) => i.kind));
  const technicalKinds = ['quoted', 'flag', 'filename', 'filename_stem', 'identifier', 'version',
    'camel', 'snake', 'error_or_model', 'section', 'quantity', 'acronym', 'mixed_script'];
  const technicalIdentifiers = identifiers.filter((i) => technicalKinds.includes(i.kind));

  const hasQuoted = kinds.has('quoted');
  const hasFlag = kinds.has('flag');
  const hasFilename = kinds.has('filename') || kinds.has('filename_stem') || FILENAME.test(trimmed);
  FILENAME.lastIndex = 0;
  const hasApiPath = API_PATH_RE.test(trimmed);
  const hasConfigKey = CONFIG_KEY_RE.test(trimmed)
    || identifiers.some((i) => i.kind === 'identifier' && /[._:/-]/.test(i.raw));
  const hasVersion = kinds.has('version') || VERSION.test(trimmed);
  VERSION.lastIndex = 0;
  const hasErrorModel = kinds.has('error_or_model') || kinds.has('alnum');
  const hasNumericModel = NUMERIC_MODEL_RE.test(trimmed) || kinds.has('error_or_model');
  const hasSection = kinds.has('section');
  const hasQuantity = kinds.has('quantity');
  MIXED_SCRIPT_TOKEN.lastIndex = 0;
  const hasMixedScriptToken = MIXED_SCRIPT_TOKEN.test(trimmed);
  MIXED_SCRIPT_TOKEN.lastIndex = 0;

  const hasCjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(trimmed);
  const hasLatin = /[A-Za-z]/.test(trimmed);
  const queryLanguage = detectQueryLanguage(trimmed);
  const mixedLength = trimmed.length <= 40;
  const mixedScript = hasMixedScriptToken || (hasCjk && hasLatin && mixedLength);

  const naturalLanguageCue = NATURAL_LANGUAGE_RE.test(trimmed);
  const multiEvidenceCue = MULTI_EVIDENCE_RE.test(trimmed);
  const lexicalCoverage = Number.isFinite(Number(options.lexicalCoverage))
    ? Math.max(0, Math.min(1, Number(options.lexicalCoverage))) : null;
  let lowLexicalOverlap = null;
  if (lexicalCoverage != null) lowLexicalOverlap = lexicalCoverage < 0.2;
  else if (Array.isArray(options.lexicalRanking)) lowLexicalOverlap = options.lexicalRanking.length === 0;
  const corpusLanguages = Array.isArray(options.corpusLanguages)
    ? options.corpusLanguages.map((v) => String(v).toLowerCase()) : null;
  const crossLingual = options.crossLingual === true
    ? true
    : corpusLanguages && queryLanguage && queryLanguage !== 'mixed'
      ? !corpusLanguages.some((lang) => lang === queryLanguage || (queryLanguage === 'zh' && lang === 'ja') || (queryLanguage === 'ja' && lang === 'zh'))
      : null;

  const technicalReasons = [];
  if (hasQuoted) technicalReasons.push(ROUTE_REASON_CODES.QUOTED_LITERAL);
  if (hasApiPath) technicalReasons.push(ROUTE_REASON_CODES.API_PATH);
  if (hasFilename) technicalReasons.push(ROUTE_REASON_CODES.FILENAME);
  if (hasConfigKey) technicalReasons.push(ROUTE_REASON_CODES.CONFIG_KEY);
  if (hasFlag) technicalReasons.push(ROUTE_REASON_CODES.CLI_FLAG);
  if (hasVersion) technicalReasons.push(ROUTE_REASON_CODES.VERSION);
  if (hasErrorModel) technicalReasons.push(ROUTE_REASON_CODES.ERROR_CODE);
  if (hasNumericModel) technicalReasons.push(ROUTE_REASON_CODES.NUMERIC_MODEL);
  if (hasSection) technicalReasons.push(ROUTE_REASON_CODES.SECTION_REFERENCE);
  if (hasQuantity) technicalReasons.push(ROUTE_REASON_CODES.QUANTITY);
  if (mixedScript) technicalReasons.push(ROUTE_REASON_CODES.MIXED_SCRIPT);
  if (!technicalReasons.length && technicalIdentifiers.length > 0) {
    technicalReasons.push(ROUTE_REASON_CODES.EXACT_IDENTIFIER);
  }
  const uniqueTechnical = [...new Set(technicalReasons)];

  const reasons = [];
  let suggestion;
  if (!trimmed) {
    suggestion = 'uncertain';
    reasons.push(ROUTE_REASON_CODES.EMPTY_QUERY, ROUTE_REASON_CODES.NO_STRONG_SIGNAL);
  } else if (uniqueTechnical.length > 0) {
    suggestion = 'preferLexical';
    reasons.push(...uniqueTechnical);
  } else {
    if (crossLingual === true) reasons.push(ROUTE_REASON_CODES.CROSS_LINGUAL);
    if (lowLexicalOverlap === true) reasons.push(ROUTE_REASON_CODES.LOW_LEXICAL_OVERLAP);
    if (multiEvidenceCue) reasons.push(ROUTE_REASON_CODES.MULTI_EVIDENCE);
    if (naturalLanguageCue) reasons.push(ROUTE_REASON_CODES.NATURAL_LANGUAGE);
    if (reasons.length > 0) suggestion = 'preferHybrid';
    else {
      suggestion = 'uncertain';
      reasons.push(ROUTE_REASON_CODES.NO_STRONG_SIGNAL);
    }
  }

  const features = {
    length: trimmed.length,
    normalizedLength: normalizeQuery(trimmed).length,
    tokenCount: tokenize(trimmed).length,
    script: hasCjk && hasLatin ? 'mixed' : hasCjk ? 'cjk' : hasLatin ? 'latin' : 'other',
    hasCjk,
    hasLatin,
    mixedScript,
    queryLanguage,
    identifierCount: identifiers.length,
    technicalIdentifierCount: technicalIdentifiers.length,
    identifierKinds: identifierKindSummary(identifiers),
    flags: {
      quoted: hasQuoted,
      apiPath: hasApiPath,
      filename: hasFilename,
      configKey: hasConfigKey,
      cliFlag: hasFlag,
      version: hasVersion,
      numericModel: hasNumericModel,
      errorCode: hasErrorModel,
      section: hasSection,
      quantity: hasQuantity,
      mixedScript,
    },
    naturalLanguageCue,
    multiEvidenceCue,
    crossLingual,
    lexicalCoverage,
    lowLexicalOverlap,
    modelCalls: 0,
  };
  return {
    suggestion,
    reasons,
    reasonCodes: reasons.slice(),
    features,
  };
}

// ---------------------------------------------------------------------------
// Evidence diagnostics (C2-08A/09A): strict retrieval/admission/grounding split.
// ---------------------------------------------------------------------------

export const EVIDENCE_DIAGNOSTIC_STATUSES = Object.freeze([
  'sufficient', 'partial', 'conflicting', 'insufficient', 'unavailable', 'unknown',
]);

export const DIAGNOSTIC_CONFIDENCE_MODES = Object.freeze(['off', 'diagnostic', 'enforce']);

export const DEFAULT_DIAGNOSTIC_CONFIDENCE = Object.freeze({
  mode: 'diagnostic',
});

// Diagnostics-only display layer: invalid/unknown inputs fall back to the
// supplied diagnostic default (host wrapper may inject config values).
// Admission policy is separate and fails closed to 'off' for invalid modes.
export function normalizeDiagnosticConfidence(input, {
  confidenceModes = DIAGNOSTIC_CONFIDENCE_MODES,
  confidenceFallbackMode = DEFAULT_DIAGNOSTIC_CONFIDENCE.mode,
} = {}) {
  const modes = Array.isArray(confidenceModes) && confidenceModes.length
    ? confidenceModes : DIAGNOSTIC_CONFIDENCE_MODES;
  const fallback = modes.includes(confidenceFallbackMode)
    ? confidenceFallbackMode
    : (modes.includes(DEFAULT_DIAGNOSTIC_CONFIDENCE.mode)
      ? DEFAULT_DIAGNOSTIC_CONFIDENCE.mode : modes[0]);
  if (typeof input === 'string') {
    return { mode: modes.includes(input) ? input : fallback };
  }
  const mode = input && typeof input === 'object' ? input.mode : null;
  return { mode: modes.includes(mode) ? mode : fallback };
}

export function resultTargetId(result, target) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (typeof result === 'number') return String(result);
  if (target === 'chunk') {
    return String(result.chunkId ?? result.locator?.chunkId ?? result.itemId ?? '');
  }
  return String(result.itemId ?? result.chunkId ?? result.locator?.chunkId ?? '');
}

export function textFromResult(result, textMap, target) {
  const id = resultTargetId(result, target);
  if (textMap instanceof Map && id && textMap.has(id)) return String(textMap.get(id) ?? '');
  if (textMap && !(textMap instanceof Map) && id && textMap[id] != null) return String(textMap[id]);
  if (result && typeof result === 'object') {
    const candidates = [
      result.text, result.content, result.snippet, result.chunk?.text,
      result.meta?.text, result.metadata?.text
    ];
    for (const value of candidates) if (typeof value === 'string' && value) return value;
  }
  return '';
}

export function queryKeyTerms(query) {
  const tokens = tokenize(query);
  return [...new Set(tokens.filter((t) => String(t).length >= 1))];
}

export function termCoverageOf(text, terms) {
  if (!terms.length) return { matched: 0, total: 0, coverage: 0 };
  const normalized = normalizeQuery(text);
  let matched = 0;
  for (const term of terms) if (normalized.includes(term)) matched += 1;
  return { matched, total: terms.length, coverage: matched / terms.length };
}

/** Fail-closed source visibility predicate; any denial flag/signal denies. */
export function isSourceDenied(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.allowed === false || result.admitted === false || result.visible === false) return true;
  if (result.withdrawn === true || result.tombstone === true || result.deleted === true) return true;
  if (result.admissible === false) return true;
  if (['withdrawn', 'deleted', 'superseded'].includes(result.status)) return true;
  return false;
}

/**
 * Build a public source record from one retrieval result.
 * Input: result entry, 0-based index, target ('item'|'chunk'), optional text map,
 * key identifiers, query terms, optional coverage recorder map.
 * Output: source record; `_text` is internal only and must be stripped before
 * returning to callers (sources expose metadata + coverage, not full text).
 */
export function buildSourceRecord(result, index, target, textMap, identifiers, queryTerms, coverageById) {
  const id = resultTargetId(result, target);
  const text = textFromResult(result, textMap, target);
  const hasText = text.length > 0;
  const idCoverage = identifiers.length
    ? identifierCoverageForText(text, identifiers)
    : null;
  const termCoverage = termCoverageOf(text, queryTerms);
  if (coverageById) coverageById.set(id, { text, idCoverage, termCoverage });
  const obj = result && typeof result === 'object' ? result : {};
  const itemId = obj.itemId ?? (target === 'item' ? (typeof result === 'string' ? result : null) : null);
  const chunkId = obj.chunkId ?? obj.locator?.chunkId ?? (target === 'chunk' ? (typeof result === 'string' ? result : null) : null);
  const revision = obj.revision ?? obj.item?.revision ?? null;
  const cite = obj.cite ?? (itemId && revision != null ? `[${itemId}@${revision}]` : null);
  const source = obj.source && typeof obj.source === 'object' ? obj.source : {};
  const locator = obj.locator && typeof obj.locator === 'object'
    ? { ...obj.locator }
    : (chunkId ? { chunkId } : null);
  return {
    rank: index + 1,
    targetId: id || null,
    itemId: itemId != null ? String(itemId) : null,
    chunkId: chunkId != null ? String(chunkId) : null,
    revision,
    cite,
    displayCitation: obj.displayCitation ?? null,
    docId: obj.docId ?? source.docId ?? obj.doc?.docId ?? null,
    topicId: obj.topicId ?? source.topicId ?? null,
    title: obj.title ?? source.title ?? obj.doc?.title ?? null,
    org: source.org ?? obj.org ?? null,
    sourceType: source.sourceType ?? null,
    authority: source.authority ?? obj.authority ?? null,
    url: source.url ?? obj.url ?? null,
    visibility: source.visibility ?? null,
    locator,
    identity: obj.identity ?? null,
    publishedAt: obj.publishedAt ?? null,
    effectiveFrom: obj.effectiveFrom ?? null,
    effectiveUntil: obj.effectiveUntil ?? null,
    freshness: obj.freshness ?? null,
    notYetEffective: obj.notYetEffective === true,
    expired: obj.expired === true,
    admitted: !isSourceDenied(result),
    corroboration: obj.corroboration ?? null,
    conflicts: Array.isArray(obj.conflicts) ? obj.conflicts.slice() : [],
    warnings: Array.isArray(obj.warnings) ? obj.warnings.slice() : [],
    status: obj.status ?? null,
    score: typeof result === 'object' && result !== null && Number.isFinite(result.score)
      ? result.score : (typeof result === 'number' ? result : null),
    scoreKind: 'ranking_diagnostic_not_correctness_probability',
    protection: obj.identifierProtection && typeof obj.identifierProtection === 'object'
      ? {
        active: obj.identifierProtection.active === true,
        tier: obj.identifierProtection.tier ?? null,
        reason: obj.identifierProtection.reason ?? null,
        matched: obj.identifierProtection.matched ?? null,
        total: obj.identifierProtection.total ?? null,
        coverage: obj.identifierProtection.coverage ?? null
      } : null,
    hasText,
    textLength: text.length,
    snippet: typeof obj.snippet === 'string' ? obj.snippet : null,
    identifierCoverage: idCoverage ? {
      matched: idCoverage.matched, total: idCoverage.total, coverage: idCoverage.coverage,
      matchedIdentifiers: idCoverage.matchedIdentifiers.slice()
    } : null,
    termCoverage,
    _text: text,
  };
}

/**
 * Build evidence diagnostics over retrieval results.
 * Strictly separates retrieval state, evidence admission/diagnostics and answer
 * grounding. Similarity/RRF scores are never treated as factual correctness.
 * Default confidence mode is diagnostic-only. confidenceModes /
 * confidenceFallbackMode allow a host wrapper to inject config policy.
 */
export function buildEvidenceDiagnostics({
  query = '', results, target = 'item', candidates = null,
  identifiers: precomputedIdentifiers = null, entities = [],
  candidateTextById = null, lexicalRanking = null, denseRanking = null,
  confidence = null, retrieval = null, corpus = null, evalDate = '2026-12-17',
  admission = null, multiEvidenceExpected = false,
  confidenceModes = DIAGNOSTIC_CONFIDENCE_MODES,
  confidenceFallbackMode = DEFAULT_DIAGNOSTIC_CONFIDENCE.mode,
} = {}) {
  const confidencePolicy = normalizeDiagnosticConfidence(confidence, {
    confidenceModes, confidenceFallbackMode,
  });
  const rawResults = candidates ?? results;
  const retrievalMeta = retrieval && typeof retrieval === 'object' ? retrieval : {};
  const requestedMode = retrievalMeta.requestedMode ?? retrievalMeta.mode ?? 'lexical';
  const effectiveMode = retrievalMeta.effectiveMode ?? requestedMode;
  const fallbackReason = retrievalMeta.fallbackReason ?? null;

  const identifiers = precomputedIdentifiers ?? extractKeyIdentifiers(query, { entities });
  const queryTerms = queryKeyTerms(query);
  const reasons = [];
  let status = 'unknown';

  if (!Array.isArray(rawResults)) {
    const layers = {
      retrieval: {
        status: 'unavailable',
        requestedMode,
        effectiveMode,
        fallbackReason,
        degraded: Boolean(fallbackReason),
        candidateCount: 0,
        resultCount: 0,
      },
      admission: {
        mode: confidencePolicy.mode,
        status: 'unavailable',
        reasons: ['retrieval_unavailable'],
        diagnosticSufficient: false,
        changesRanking: false,
      },
      answerGrounding: {
        status: 'unknown',
        verified: false,
        generationStatus: 'not_run',
        reason: 'answer_grounding_not_verified_in_retrieval_layer',
      },
    };
    return {
      status: 'unavailable',
      reasons: ['retrieval_unavailable'],
      coverage: {
        resultCount: 0, admittedCount: 0, sourcesWithText: 0, textAvailable: false,
        identifierCoverage: identifiers.length ? { matched: 0, total: identifiers.length, coverage: 0 } : null,
        unionIdentifierCoverage: identifiers.length ? { matched: 0, total: identifiers.length, coverage: 0 } : null,
        lexicalCoverage: 0, unionLexicalCoverage: 0,
        termCoverage: { matched: 0, total: queryTerms.length, coverage: 0 },
        unionTermCoverage: { matched: 0, total: queryTerms.length, coverage: 0 },
        lexicalDenseTop1Agreement: null, lexicalDenseOverlapAt5: null, distinctDocs: 0,
      },
      sources: [],
      confidence: {
        mode: confidencePolicy.mode, diagnosticOnly: true, sufficient: false, status: 'unavailable',
        reasons: ['retrieval_unavailable'], score: null,
        semantics: 'diagnostic_evidence_sufficiency_not_factual_correctness_probability',
      },
      layers,
      retrieval: layers.retrieval,
      semantics: 'diagnostic_evidence_sufficiency_not_factual_correctness_probability',
    };
  }

  const textMap = candidateTextById instanceof Map
    ? candidateTextById
    : (candidateTextById && typeof candidateTextById === 'object' ? candidateTextById : null);
  const coverageById = new Map();
  const internalSources = rawResults.map((result, index) => buildSourceRecord(
    result, index, target, textMap, identifiers, queryTerms, coverageById
  ));
  const sources = internalSources.map(({ _text, ...rest }) => rest);
  const admitted = internalSources.filter((s) => s.admitted);
  const sourcesWithText = internalSources.filter((s) => s.hasText).length;
  const textAvailable = sourcesWithText > 0;
  const distinctDocs = new Set(internalSources.map((s) => s.docId).filter(Boolean)).size;

  const top = admitted[0] ?? null;
  const topIdCoverage = top?.identifierCoverage ?? null;
  const topTermCoverage = top?.termCoverage ?? { matched: 0, total: queryTerms.length, coverage: 0 };
  let unionIdMatched = 0;
  if (identifiers.length) {
    const matchedSet = new Set();
    for (const s of admitted) {
      for (const raw of s.identifierCoverage?.matchedIdentifiers ?? []) matchedSet.add(raw);
    }
    unionIdMatched = matchedSet.size;
  }
  const unionIdCoverage = identifiers.length
    ? { matched: unionIdMatched, total: identifiers.length, coverage: unionIdMatched / identifiers.length }
    : null;
  let unionTermsMatched = 0;
  if (queryTerms.length) {
    const admittedText = admitted.map((s) => s._text).join(' ');
    unionTermsMatched = termCoverageOf(admittedText, queryTerms).matched;
  }
  const unionTermCoverage = {
    matched: unionTermsMatched, total: queryTerms.length,
    coverage: queryTerms.length ? unionTermsMatched / queryTerms.length : 0,
  };

  const lexicalDense = (() => {
    if (!Array.isArray(lexicalRanking) || !Array.isArray(denseRanking)) {
      return { top1Agreement: null, overlapAt5: null };
    }
    const lexIds = lexicalRanking.map((e) => resultTargetId(e, target)).filter(Boolean);
    const denseIds = denseRanking.map((e) => resultTargetId(e, target)).filter(Boolean);
    if (!lexIds.length || !denseIds.length) return { top1Agreement: false, overlapAt5: 0 };
    const a = new Set(lexIds.slice(0, 5));
    const b = new Set(denseIds.slice(0, 5));
    let inter = 0;
    for (const id of a) if (b.has(id)) inter += 1;
    const union = a.size + b.size - inter;
    return {
      top1Agreement: Boolean(lexIds[0] && denseIds[0] && lexIds[0] === denseIds[0]),
      overlapAt5: union > 0 ? inter / union : 0,
    };
  })();

  const coverage = {
    resultCount: internalSources.length,
    admittedCount: admitted.length,
    sourcesWithText,
    textAvailable,
    identifierCoverage: topIdCoverage ? {
      matched: topIdCoverage.matched, total: topIdCoverage.total, coverage: topIdCoverage.coverage
    } : (identifiers.length ? { matched: 0, total: identifiers.length, coverage: 0 } : null),
    unionIdentifierCoverage: identifiers.length ? unionIdCoverage : null,
    lexicalCoverage: topTermCoverage.coverage,
    unionLexicalCoverage: unionTermCoverage.coverage,
    termCoverage: topTermCoverage,
    unionTermCoverage,
    lexicalDenseTop1Agreement: lexicalDense.top1Agreement,
    lexicalDenseOverlapAt5: lexicalDense.overlapAt5,
    distinctDocs,
  };

  // Detached layers are always returned even on early statuses.
  const makeLayers = (finalStatus, finalReasons) => ({
    retrieval: {
      status: 'ok',
      requestedMode,
      effectiveMode,
      fallbackReason,
      degraded: Boolean(fallbackReason),
      candidateCount: internalSources.length,
      resultCount: internalSources.length,
    },
    admission: {
      mode: confidencePolicy.mode,
      status: finalStatus,
      reasons: finalReasons.slice(),
      diagnosticSufficient: finalStatus === 'sufficient',
      changesRanking: false,
      external: admission ?? null,
    },
    answerGrounding: {
      status: 'unknown',
      verified: false,
      generationStatus: 'not_run',
      reason: 'answer_grounding_not_verified_in_retrieval_layer',
    },
  });
  const finish = (finalStatus, finalReasons) => {
    const uniqueReasons = [...new Set(finalReasons)];
    const layers = makeLayers(finalStatus, uniqueReasons);
    return {
      status: finalStatus,
      reasons: uniqueReasons,
      coverage,
      sources,
      confidence: {
        mode: confidencePolicy.mode,
        diagnosticOnly: confidencePolicy.mode !== 'enforce',
        sufficient: finalStatus === 'sufficient',
        status: finalStatus,
        reasons: uniqueReasons,
        score: null,
        semantics: 'diagnostic_evidence_sufficiency_not_factual_correctness_probability',
      },
      layers,
      retrieval: layers.retrieval,
      semantics: 'diagnostic_evidence_sufficiency_not_factual_correctness_probability',
    };
  };

  if (internalSources.length === 0) {
    return finish('insufficient', ['no_results']);
  }

  // Conflict / stale-version detection from result/corpus metadata only.
  const conflictReasons = [];
  for (const s of internalSources) {
    if (s.corroboration === 'conflict' || s.conflicts.length > 0) conflictReasons.push('conflicting_evidence');
    if (s.warnings.includes('conflict')) conflictReasons.push('conflicting_evidence');
    if (s.status && !['active', 'ok', null].includes(s.status)) conflictReasons.push(`top_status:${s.status}`);
    if (s.effectiveUntil && String(s.effectiveUntil) < String(evalDate)) conflictReasons.push('expired_evidence');
    if (s.expired === true) conflictReasons.push('expired_evidence');
  }
  if (corpus && Array.isArray(corpus.items)) {
    const topItemId = top?.itemId ?? null;
    const returnedItemIds = new Set(internalSources.map((s) => s.itemId).filter(Boolean));
    const topMeta = corpus.items.find((it) => it.itemId === topItemId);
    if (topMeta) {
      if (topMeta.status && topMeta.status !== 'active') conflictReasons.push(`top_status:${topMeta.status}`);
      if (topMeta.effectiveUntil && String(topMeta.effectiveUntil) < String(evalDate)) conflictReasons.push('expired_evidence');
      const topContradicts = Array.isArray(topMeta.contradicts) ? topMeta.contradicts : [];
      const otherContradicts = corpus.items.some((it) => Array.isArray(it.contradicts)
        && it.contradicts.includes(topMeta.itemId) && returnedItemIds.has(it.itemId));
      const ownContradictsInTop = topContradicts.some((id) => returnedItemIds.has(id) && id !== topMeta.itemId);
      if (otherContradicts || ownContradictsInTop) conflictReasons.push('conflicting_candidates_in_top');
    }
  }
  if (conflictReasons.length) {
    return finish('conflicting', conflictReasons);
  }

  if (admitted.length === 0) {
    return finish('insufficient', ['no_admitted_sources']);
  }
  if (!textAvailable) {
    return finish('unknown', ['missing_evidence_text']);
  }

  const stale = admitted.filter((s) => s.freshness === 'stale' || s.notYetEffective
    || (s.status && !['active', 'ok', null].includes(s.status)));
  const staleReasons = stale.length ? ['stale_evidence'] : [];

  if (identifiers.length > 0) {
    const topCov = topIdCoverage?.coverage ?? 0;
    const unionCov = unionIdCoverage?.coverage ?? 0;
    if (topCov === 1) {
      if (stale.length) return finish('partial', ['stale_evidence']);
      return finish('sufficient', ['exact_identifier_grounded']);
    }
    if (unionCov === 1) {
      return finish('partial', ['exact_evidence_not_top1']);
    }
    if (topCov >= 0.5 || unionCov >= 0.5) {
      const rs = ['partial_identifier_coverage'];
      if (topCov === 0) rs.push('identifier_not_in_top1');
      if (stale.length) rs.push('stale_evidence');
      return finish('partial', rs);
    }
    const rs = ['missing_identifiers'];
    if (topCov === 0 && unionCov === 0 && internalSources.some((s) => s.score != null)) {
      rs.push('similarity_not_sufficient');
    }
    if (stale.length) rs.push('stale_evidence');
    return finish('insufficient', rs);
  }

  if (!queryTerms.length) {
    return finish('unknown', ['no_verifiable_query_terms']);
  }
  const topCov = topTermCoverage.coverage;
  const unionCov = unionTermCoverage.coverage;
  if (topCov >= 0.75) {
    if (stale.length) return finish('partial', ['stale_evidence']);
    if (multiEvidenceExpected && distinctDocs < 2) return finish('partial', ['multi_evidence_source_missing']);
    return finish('sufficient', ['term_coverage_grounded']);
  }
  if (unionCov >= 0.75 && unionCov > topCov) {
    const rs = ['multi_source_evidence'];
    if (stale.length) rs.push('stale_evidence');
    return finish('partial', rs);
  }
  if (topCov > 0 || unionCov > 0) {
    const rs = ['partial_term_coverage'];
    if (lexicalDense.top1Agreement === false) rs.push('retrieval_sources_disagree');
    if (stale.length) rs.push('stale_evidence');
    return finish('partial', rs);
  }
  const noOverlapReasons = ['no_term_overlap'];
  if (internalSources.some((s) => s.score != null)) noOverlapReasons.push('similarity_not_sufficient');
  if (stale.length) noOverlapReasons.push('stale_evidence');
  return finish('insufficient', noOverlapReasons);
}
