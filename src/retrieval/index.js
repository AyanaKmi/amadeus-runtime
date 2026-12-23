// Public retrieval entry (`amadeus-runtime/retrieval`).
//
// Thin aggregation of the formal retrieval primitives: query analysis,
// production lexical core index, deterministic rank fusion, standalone hybrid
// ranking/identifier protection, and the agent-runtime ranking provider
// helpers. Pure algorithms only: no storage, model, network, host config or
// automatic loading of agent-runtime when this entry is imported.

export {
  LEXICAL_CORE_SCORING,
  passageTextFor,
  isLexicallyEligibleItem,
  LexicalCoreIndex,
  buildLexicalCoreFromEvidence
} from '../bot/corpus/lexical-core.js';

export {
  normalizeQuery,
  tokenize,
  tokenizeSearch,
  analyzeQuery,
  extractIdentifiers,
  scoreLexicalRow,
  createIdfLookup,
  bm25Idf,
  termFrequency,
  tokenStats
} from '../bot/corpus/query-analysis.js';

export {
  codePointCompare,
  targetIdOf,
  normalizeRanking,
  rankMap,
  fuseRankings
} from '../bot/corpus/rank-fusion.js';

export {
  HYBRID_VARIANT,
  DEFAULT_HYBRID_POLICY,
  resolveStandaloneHybridConfig,
  runHybridRanking
} from '../bot/corpus/hybrid-ranking.js';

export {
  extractKeyIdentifiers,
  classifyQueryType,
  applyIdentifierProtection
} from '../bot/corpus/hybrid-identifiers.js';

export {
  rankRetrievalCandidates,
  createRankedRetrievalProvider
} from '../agent-runtime/retrieval-ranking.js';
