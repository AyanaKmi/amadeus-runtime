// Labs thin adapter over the formal identifier extraction/protection module.
// All parsing, coverage, query-type and post-fusion protection logic lives in
// src/bot/corpus/hybrid-identifiers.js; this file only preserves the labs
// export surface (notably the frozen QUERY_TYPES list).
//
// Rules remain shape/metadata driven (quoted spans, multipart keys, CLI flags,
// versions, filenames, error/model codes, quantities, sections, mixed scripts,
// title-case/corpus entity names); no fixture answer mapping is hardcoded.

export {
  IDENTIFIER_PROTECTION_DEFAULTS,
  deriveCorpusEntityNames,
  extractKeyIdentifiers,
  identifierKindSummary,
  classifyQueryType,
  identifierCoverageForText,
  applyIdentifierProtection,
  countKeyIdentifierRegressions
} from '../../../src/bot/corpus/hybrid-identifiers.js';

export const QUERY_TYPES = Object.freeze([
  'identifier_heavy', 'identifier_mixed', 'named_entity', 'mixed_script', 'natural_language',
]);
