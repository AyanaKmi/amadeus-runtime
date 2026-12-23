// Public document RAG entry (`amadeus-runtime/document-rag`).
//
// Aggregates the public-safe temporary document RAG consumer with the formal
// citation helpers. Callers provide already-extracted documents and explicit
// scope; nothing here reads files, persists data, spawns Python/workers or
// connects to a network. The public consumer wraps the formal temporary RAG
// implementation with stable error codes and citation decoration.

export {
  createPublicDocumentRag,
  mapExtractedDocument,
  decorateSearchResult,
  extractAndAdd,
  toPublicDocumentRagError,
  TempRagError,
  TEMP_RAG_FORMATS,
  DEFAULT_TEMP_RAG_LIMITS
} from './public-document-rag.js';

export {
  CITATION_FIELDS,
  buildCitationLocator,
  formatLocatorSuffix,
  renderCitationLabel,
  renderCitation,
  validateCitationLocator
} from './citation-locator.js';

export { citationLabel } from './citation-label.js';
