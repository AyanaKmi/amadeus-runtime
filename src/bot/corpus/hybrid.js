// Host-facing hybrid retrieval facade (C2-05/06/07A/08A/09A).
//
// All algorithms live in host-independent ESM modules with zero host imports:
//   rank-fusion.js         weighted RRF / target-id normalization
//   hybrid-identifiers.js  identifier extraction, query type, protection, regressions
//   hybrid-routing.js      language detection, routeQuery, evidence diagnostics
//   hybrid-ranking.js      pure hybrid ranking orchestration
//   hybrid-provider.js     provider execution, cancellation, fallback classification
//   hybrid-drift.js        embedding drift statistics
//
// This file is the only host integration point: it injects frozen H5 defaults
// from RETRIEVAL_DEFAULTS and re-exports the stable domain API.

import {
  normalizeRanking, rankMap, fuseRankings
} from './rank-fusion.js';
import {
  deriveCorpusEntityNames,
  extractKeyIdentifiers,
  identifierKindSummary,
  classifyQueryType,
  identifierCoverageForText,
  applyIdentifierProtection as applyIdentifierProtectionModule,
  countKeyIdentifierRegressions
} from './hybrid-identifiers.js';
import {
  QUERY_TYPES,
  ROUTE_SUGGESTIONS,
  ROUTE_REASON_CODES,
  detectQueryLanguage,
  routeQuery,
  EVIDENCE_DIAGNOSTIC_STATUSES,
  buildEvidenceDiagnostics as buildEvidenceDiagnosticsModule
} from './hybrid-routing.js';
import {
  HYBRID_VARIANT,
  resolveStandaloneHybridConfig,
  runHybridRanking as runHybridRankingModule
} from './hybrid-ranking.js';
import {
  HYBRID_FAILURE_CATEGORIES,
  HYBRID_FALLBACK_REASONS,
  classifyHybridFailure,
  awaitWithAbort,
  sanitizeDenseResults,
  runHybridWithProvider as runHybridWithProviderModule
} from './hybrid-provider.js';
import {
  summarizeEmbeddingDelta,
  classifyEmbeddingDrift
} from './hybrid-drift.js';
import { RETRIEVAL_DEFAULTS, CONFIDENCE_MODES } from '../../runtime/config-domains/retrieval-defaults.js';

export {
  normalizeRanking, rankMap,
  QUERY_TYPES, ROUTE_SUGGESTIONS, ROUTE_REASON_CODES, detectQueryLanguage, routeQuery,
  EVIDENCE_DIAGNOSTIC_STATUSES,
  HYBRID_VARIANT,
  HYBRID_FAILURE_CATEGORIES, HYBRID_FALLBACK_REASONS, classifyHybridFailure,
  awaitWithAbort, sanitizeDenseResults,
  deriveCorpusEntityNames, extractKeyIdentifiers, identifierKindSummary, classifyQueryType,
  identifierCoverageForText, countKeyIdentifierRegressions,
  summarizeEmbeddingDelta, classifyEmbeddingDrift
};

// Single source: typed retrieval descriptor defaults (also consumed by the
// formal config domain and HTTP retrieval route). No local default table here.
export const HYBRID_CONFIG = RETRIEVAL_DEFAULTS.hybrid;

export const DEFAULT_DIAGNOSTIC_CONFIDENCE = Object.freeze({
  mode: RETRIEVAL_DEFAULTS.confidence.mode,
});

export function resolveHybridConfig(overrides = {}) {
  return resolveStandaloneHybridConfig(overrides, HYBRID_CONFIG);
}

/**
 * Reciprocal Rank Fusion over named rankings.
 * Accepts either `{ rankings: [{name, ranking, weight}], rrfK, candidateK, finalK, target }`
 * or the H5 convenience form `{ lexicalRanking, denseRanking, lexicalWeight, denseWeight, ... }`.
 */
export function rrfFuse({
  rankings,
  lexicalRanking,
  denseRanking,
  lexicalWeight = HYBRID_CONFIG.lexicalWeight,
  denseWeight = HYBRID_CONFIG.denseWeight,
  rrfK = HYBRID_CONFIG.rrfK,
  candidateK = HYBRID_CONFIG.candidateK,
  finalK = HYBRID_CONFIG.finalK,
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

export function weightedRrf({
  lexicalRanking = [], denseRanking = [], lexicalWeight = HYBRID_CONFIG.lexicalWeight,
  denseWeight = HYBRID_CONFIG.denseWeight, rrfK = HYBRID_CONFIG.rrfK,
  candidateK = HYBRID_CONFIG.candidateK, finalK = HYBRID_CONFIG.finalK, target = 'item',
} = {}) {
  return rrfFuse({
    lexicalRanking, denseRanking, lexicalWeight, denseWeight,
    rrfK, candidateK, finalK, target,
  });
}

export function standardRrf({
  lexicalRanking = [], denseRanking = [], rrfK = HYBRID_CONFIG.rrfK,
  candidateK = HYBRID_CONFIG.candidateK, finalK = HYBRID_CONFIG.finalK, target = 'item',
} = {}) {
  return weightedRrf({
    lexicalRanking, denseRanking, lexicalWeight: 1, denseWeight: 1,
    rrfK, candidateK, finalK, target,
  });
}

export function rankingToIds(ranking, target = 'item') {
  return normalizeRanking(ranking, target).map((e) => e.id);
}

/** Host wrapper injects configured finalK/retentionK defaults into the pure algorithm. */
export function applyIdentifierProtection(options = {}) {
  return applyIdentifierProtectionModule({
    finalK: HYBRID_CONFIG.finalK,
    retentionK: HYBRID_CONFIG.identifierProtection.retentionK,
    ...(options && typeof options === 'object' ? options : {}),
  });
}

/** Host wrapper injects configuration-domain confidence modes/default. */
export function buildEvidenceDiagnostics(options = {}) {
  return buildEvidenceDiagnosticsModule({
    confidenceModes: CONFIDENCE_MODES,
    confidenceFallbackMode: RETRIEVAL_DEFAULTS.confidence.mode,
    ...(options && typeof options === 'object' ? options : {}),
  });
}

/** Host wrapper resolves config against RETRIEVAL_DEFAULTS before pure ranking. */
export function runHybridRanking(options = {}) {
  const src = options && typeof options === 'object' ? options : {};
  const configInput = src.config && typeof src.config === 'object' ? src.config : {};
  const config = resolveHybridConfig({
    ...configInput,
    ...(src.candidateK != null ? { candidateK: src.candidateK } : {}),
    ...(src.finalK != null ? { finalK: src.finalK } : {}),
    ...(src.rrfK != null ? { rrfK: src.rrfK } : {}),
    ...(src.lexicalWeight != null ? { lexicalWeight: src.lexicalWeight } : {}),
    ...(src.denseWeight != null ? { denseWeight: src.denseWeight } : {}),
    ...(src.identifierProtection != null ? { identifierProtection: src.identifierProtection } : {}),
  });
  return runHybridRankingModule({
    ...src,
    config,
    variant: HYBRID_VARIANT,
    buildDiagnostics: buildEvidenceDiagnostics,
  });
}

/** Host wrapper injects config resolution, ranking, diagnostics and variant. */
export function runHybridWithProvider(options = {}) {
  return runHybridWithProviderModule({
    ...(options && typeof options === 'object' ? options : {}),
    resolveConfig: resolveHybridConfig,
    rankHybrid: runHybridRanking,
    buildDiagnostics: buildEvidenceDiagnostics,
    variant: HYBRID_VARIANT,
  });
}

export default {
  HYBRID_CONFIG,
  HYBRID_VARIANT,
  QUERY_TYPES,
  ROUTE_SUGGESTIONS,
  ROUTE_REASON_CODES,
  resolveHybridConfig,
  normalizeRanking,
  rankMap,
  rrfFuse,
  weightedRrf,
  standardRrf,
  rankingToIds,
  deriveCorpusEntityNames,
  extractKeyIdentifiers,
  identifierKindSummary,
  classifyQueryType,
  identifierCoverageForText,
  applyIdentifierProtection,
  countKeyIdentifierRegressions,
  routeQuery,
  buildEvidenceDiagnostics,
  runHybridRanking,
  runHybridWithProvider,
  classifyHybridFailure,
  summarizeEmbeddingDelta,
  classifyEmbeddingDrift,
};
