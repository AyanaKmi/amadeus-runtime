// Host-independent H5 hybrid ranking orchestration (pure, zero host imports).
//
// Input: lexical/dense rankings, candidate text map (or metadata on entries),
// and either an already-resolved config or explicit numeric knobs.
// Output: fused + identifier-protected ranking with diagnostics and the exact
// field shape of the production hybrid contract.
//
// Standalone default policy matches the frozen H5 retrieval defaults so this
// module can run without host config; callers may inject a resolved config
// (e.g. from host RETRIEVAL_DEFAULTS) and it is re-normalized here.

import { targetIdOf, fuseRankings } from './rank-fusion.js';
import {
  extractKeyIdentifiers,
  classifyQueryType,
  applyIdentifierProtection,
} from './hybrid-identifiers.js';
import { buildEvidenceDiagnostics } from './hybrid-routing.js';

export const HYBRID_VARIANT = 'H5';

/** Standalone H5 retrieval policy (same values as host RETRIEVAL_DEFAULTS.hybrid). */
export const DEFAULT_HYBRID_POLICY = Object.freeze({
  candidateK: 50,
  finalK: 10,
  rrfK: 60,
  lexicalWeight: 0.5,
  denseWeight: 0.5,
  identifierProtection: Object.freeze({
    enabled: true,
    retentionK: 1,
    applyToAll: false,
  }),
});

/**
 * Normalize partial overrides against DEFAULT_HYBRID_POLICY.
 * Same clamping/validation contract as the host resolveHybridConfig.
 */
export function resolveStandaloneHybridConfig(overrides = {}, base = DEFAULT_HYBRID_POLICY) {
  const src = overrides && typeof overrides === 'object' ? overrides : {};
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const candidateK = Math.max(1, Math.trunc(num(src.candidateK, base.candidateK)));
  const finalK = Math.max(1, Math.trunc(num(src.finalK, base.finalK)));
  const rrfK = Math.max(0.0001, num(src.rrfK, base.rrfK));
  const lexicalWeight = Math.max(0, num(src.lexicalWeight, base.lexicalWeight));
  const denseWeight = Math.max(0, num(src.denseWeight, base.denseWeight));
  if (lexicalWeight === 0 && denseWeight === 0) {
    throw new RangeError('lexicalWeight and denseWeight cannot both be zero');
  }
  const ip = src.identifierProtection && typeof src.identifierProtection === 'object'
    ? src.identifierProtection : {};
  const identifierProtection = {
    enabled: ip.enabled == null ? base.identifierProtection.enabled : ip.enabled !== false,
    retentionK: Math.max(0, Math.trunc(num(ip.retentionK, base.identifierProtection.retentionK))),
    applyToAll: ip.applyToAll == null ? base.identifierProtection.applyToAll : ip.applyToAll === true,
  };
  return { candidateK, finalK, rrfK, lexicalWeight, denseWeight, identifierProtection };
}

function rrfFuse({
  rankings,
  lexicalRanking,
  denseRanking,
  lexicalWeight,
  denseWeight,
  rrfK,
  candidateK,
  finalK,
  target = 'item',
} = {}) {
  const sourcesInput = Array.isArray(rankings)
    ? rankings
    : [
      { name: 'lexical', ranking: lexicalRanking ?? [], weight: lexicalWeight },
      { name: 'dense', ranking: denseRanking ?? [], weight: denseWeight },
    ];
  return fuseRankings({ rankings: sourcesInput, rrfK, candidateK, finalK, target });
}

/**
 * Resolve candidate text for protection/diagnostics.
 * Input: optional Map/plain object by target id, or fall back to entry text
 * fields (`text`/`content`/`snippet`/`chunk.text`) in ranking order.
 * Output: Map<targetId, string>.
 */
export function resolveCandidateTextMap(candidateTextById, target, ...rankings) {
  if (candidateTextById instanceof Map) return candidateTextById;
  if (candidateTextById && typeof candidateTextById === 'object') {
    return new Map(Object.entries(candidateTextById));
  }
  const map = new Map();
  for (const ranking of rankings) {
    for (const entry of ranking ?? []) {
      if (!entry || typeof entry !== 'object') continue;
      const id = targetIdOf(entry, target);
      if (!id || map.has(id)) continue;
      const text = entry.text ?? entry.content ?? entry.snippet ?? entry.chunk?.text ?? '';
      if (text) map.set(id, String(text));
    }
  }
  return map;
}

function isAbortedSignal(signal) {
  return Boolean(signal && signal.aborted);
}

function abortError(code = 'CANCELLED', message = 'hybrid retrieval cancelled') {
  const err = new Error(message);
  err.name = 'HybridRetrievalError';
  err.code = code;
  return err;
}

/**
 * Pure H5 hybrid ranking:
 * weighted RRF (lexical 0.5, dense 0.5, rrfK 60, candidateK 50) ->
 * deterministic identifier protection -> finalK 10 + diagnostics.
 *
 * Options:
 * - `config`: already-resolved partial/full policy (normalized against
 *   DEFAULT_HYBRID_POLICY); explicit numeric knobs below override it.
 * - `variant`: policy variant label reported in retrieval metadata (default H5).
 * - `signal`: abort signal; pre-aborted throws HybridRetrievalError CANCELLED.
 */
export function runHybridRanking({
  query = '',
  lexicalRanking = [],
  denseRanking = [],
  target = 'item',
  candidateTextById = null,
  entities = [],
  config: configInput = null,
  candidateK,
  finalK,
  rrfK,
  lexicalWeight,
  denseWeight,
  identifierProtection,
  confidence = null,
  retrieval = null,
  requestedMode = 'hybrid',
  effectiveMode = 'hybrid',
  fallbackReason = null,
  signal = null,
  corpus = null,
  evalDate = '2026-12-17',
  identifiers: precomputedIdentifiers = null,
  admission = null,
  multiEvidenceExpected = false,
  variant = HYBRID_VARIANT,
  buildDiagnostics = buildEvidenceDiagnostics,
} = {}) {
  if (isAbortedSignal(signal)) throw abortError('CANCELLED', 'hybrid ranking cancelled');
  const config = resolveStandaloneHybridConfig({
    ...(configInput && typeof configInput === 'object' ? configInput : {}),
    ...(candidateK != null ? { candidateK } : {}),
    ...(finalK != null ? { finalK } : {}),
    ...(rrfK != null ? { rrfK } : {}),
    ...(lexicalWeight != null ? { lexicalWeight } : {}),
    ...(denseWeight != null ? { denseWeight } : {}),
    ...(identifierProtection != null ? { identifierProtection } : {}),
  });
  const lex = Array.isArray(lexicalRanking) ? lexicalRanking : [];
  const dense = Array.isArray(denseRanking) ? denseRanking : [];
  const depth = config.candidateK;
  const fused = rrfFuse({
    lexicalRanking: lex, denseRanking: dense,
    lexicalWeight: config.lexicalWeight, denseWeight: config.denseWeight,
    rrfK: config.rrfK,
    candidateK: config.candidateK,
    finalK: depth,
    target,
  });
  const baseRanking = fused.ranking;
  const textMap = resolveCandidateTextMap(candidateTextById, target, baseRanking, lex, dense);
  let protection = null;
  let ranking;
  if (config.identifierProtection.enabled) {
    protection = applyIdentifierProtection({
      query,
      fusedRanking: baseRanking,
      lexicalRanking: lex,
      denseRanking: dense,
      candidateTextById: textMap,
      entities,
      target,
      finalK: config.finalK,
      retentionK: config.identifierProtection.retentionK,
      identifiers: precomputedIdentifiers,
    });
    ranking = protection.ranking.slice(0, config.finalK);
  } else {
    ranking = baseRanking.slice(0, config.finalK);
  }
  const identifiers = protection?.identifiers
    ?? (precomputedIdentifiers ?? extractKeyIdentifiers(query, { entities }));
  const queryType = protection?.queryType ?? classifyQueryType(query, identifiers);
  const protectionStats = protection?.stats ?? null;
  const improvement = Boolean(protectionStats && !protectionStats.baseTop1Exact && protectionStats.finalTop1Exact);
  const regression = Boolean(protectionStats && protectionStats.keyIdentifierRegressionCount > 0);
  const keyIdentifierStats = {
    checked: identifiers.length > 0,
    identifierCount: identifiers.length,
    active: Boolean(protectionStats?.active),
    exactMatches: protectionStats?.exactMatches ?? 0,
    promotedExactToTop1: protectionStats?.promotedExactToTop1 ?? 0,
    rescuedExact: protectionStats?.rescuedExact ?? 0,
    lexicalRetained: protectionStats?.lexicalRetained ?? 0,
    keyIdentifierRegressionCount: protectionStats?.keyIdentifierRegressionCount ?? 0,
    improvedTop1: improvement,
    regressedTop1: regression,
    baseTop1Exact: protectionStats?.baseTop1Exact ?? null,
    finalTop1Exact: protectionStats?.finalTop1Exact ?? null,
  };
  const retrievalBase = retrieval && typeof retrieval === 'object' ? { ...retrieval } : {};
  const retrievalMeta = {
    ...retrievalBase,
    requestedMode: retrievalBase.requestedMode ?? requestedMode,
    effectiveMode: retrievalBase.effectiveMode ?? effectiveMode,
    fallbackReason: retrievalBase.fallbackReason ?? fallbackReason ?? null,
    degraded: Boolean(retrievalBase.fallbackReason ?? fallbackReason ?? null),
    candidateK: config.candidateK,
    finalK: config.finalK,
    rrfK: config.rrfK,
    lexicalWeight: config.lexicalWeight,
    denseWeight: config.denseWeight,
    lexicalCandidateCount: fused.stats.sources[0].size,
    denseCandidateCount: fused.stats.sources[1].size,
    fusedCandidateCount: fused.all.length,
    returnedCount: ranking.length,
    variant,
  };
  const evidenceDiagnostics = buildDiagnostics({
    query,
    results: ranking,
    target,
    identifiers,
    entities,
    candidateTextById: textMap,
    lexicalRanking: lex,
    denseRanking: dense,
    confidence,
    retrieval: retrievalMeta,
    corpus,
    evalDate,
    admission,
    multiEvidenceExpected,
  });
  return {
    ok: true,
    cancelled: false,
    query: String(query ?? ''),
    target,
    config: {
      candidateK: config.candidateK,
      finalK: config.finalK,
      rrfK: config.rrfK,
      lexicalWeight: config.lexicalWeight,
      denseWeight: config.denseWeight,
      identifierProtection: { ...config.identifierProtection },
    },
    ranking,
    fusedRanking: baseRanking,
    identifiers,
    queryType,
    stats: {
      candidateK: config.candidateK,
      finalK: config.finalK,
      rrfK: config.rrfK,
      lexicalWeight: config.lexicalWeight,
      denseWeight: config.denseWeight,
      lexicalCandidates: retrievalMeta.lexicalCandidateCount,
      denseCandidates: retrievalMeta.denseCandidateCount,
      fusedCandidates: fused.all.length,
      returned: ranking.length,
      fusion: fused.stats,
      protection: protectionStats,
      identifierProtection: protectionStats,
      keyIdentifierStats,
    },
    protection: protection ? {
      identifiers: protection.identifiers,
      queryType: protection.queryType,
      stats: protection.stats,
    } : null,
    retrieval: retrievalMeta,
    evidenceDiagnostics,
    confidence: evidenceDiagnostics.confidence,
  };
}
