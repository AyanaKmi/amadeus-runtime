// Public-safe consumer of the formal temporary document RAG.
// Thin adapter only: chunking, indexing, BM25/semantic/RRF retrieval, authorization
// callbacks, lifecycle and citation construction all live in the formal modules
// (`./temporary-document-rag.js`, `./citation-locator.js`).
// This module never reads files/directories, never touches a data directory and
// never persists anything: callers pass already-extracted, scope-bound input.
import {
  createTemporaryDocumentRag,
  TempRagError,
  TEMP_RAG_FORMATS,
  DEFAULT_TEMP_RAG_LIMITS
} from './temporary-document-rag.js';
import { buildCitationLocator, renderCitation } from './citation-locator.js';

export { TempRagError, TEMP_RAG_FORMATS, DEFAULT_TEMP_RAG_LIMITS };

const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const defined = source => {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
};

// Stable public error codes/messages. Messages are fixed per code so raw
// underlying error text (which could contain local filesystem paths) is never
// echoed back to the caller.
const TEMP_RAG_ERROR_CODES = new Set([
  'INVALID_INPUT', 'INVALID_SCOPE', 'UNAUTHORIZED', 'EXPIRED',
  'CANCELLED', 'CAPACITY_EXCEEDED', 'UNSUPPORTED_FORMAT'
]);

const DOCUMENT_WORKER_ERROR_CODES = new Set([
  'UNAVAILABLE', 'DEPENDENCY_MISSING', 'UNSUPPORTED_FORMAT', 'INVALID_INPUT', 'FILE_CORRUPT',
  'EMPTY_CONTENT', 'NO_TEXT_LAYER', 'EXTENSION_MISMATCH', 'TOO_LARGE', 'OUTPUT_LIMIT',
  'TIMEOUT', 'INTERNAL_ERROR', 'UNKNOWN_METHOD', 'INVALID_JSON',
  'WORKER_EXITED', 'WORKER_TIMEOUT', 'WORKER_START_FAILED', 'WORKER_START_TIMEOUT',
  'WORKER_CLOSED', 'INVALID_WORKER_OUTPUT', 'WORKER_BUSY', 'CANCELLED'
]);

const ERROR_MESSAGES = Object.freeze({
  INVALID_INPUT: 'invalid input',
  INVALID_SCOPE: 'chatKey and sessionId are required',
  UNAUTHORIZED: 'document is not authorized',
  EXPIRED: 'document reference is expired',
  CANCELLED: 'operation cancelled',
  CAPACITY_EXCEEDED: 'temporary document capacity exceeded',
  UNSUPPORTED_FORMAT: 'unsupported document format',
  UNAVAILABLE: 'document worker is unavailable',
  DEPENDENCY_MISSING: 'document worker dependency is missing',
  FILE_CORRUPT: 'document is corrupt',
  EMPTY_CONTENT: 'document has no extractable content',
  NO_TEXT_LAYER: 'document has no text layer',
  EXTENSION_MISMATCH: 'document extension does not match its format',
  TOO_LARGE: 'document exceeds the size limit',
  OUTPUT_LIMIT: 'document worker output limit exceeded',
  TIMEOUT: 'document operation timed out',
  INTERNAL_ERROR: 'document operation failed',
  UNKNOWN_METHOD: 'unknown document worker method',
  INVALID_JSON: 'invalid document worker response',
  WORKER_EXITED: 'document worker exited',
  WORKER_TIMEOUT: 'document worker timed out',
  WORKER_START_FAILED: 'document worker failed to start',
  WORKER_START_TIMEOUT: 'document worker startup timed out',
  WORKER_CLOSED: 'document worker is closed',
  INVALID_WORKER_OUTPUT: 'invalid document worker output',
  WORKER_BUSY: 'document worker is busy'
});

const errorMessageFor = code => ERROR_MESSAGES[code] ?? ERROR_MESSAGES.INTERNAL_ERROR;

/**
 * Map an underlying TempRagError / DocumentWorkerError (or unknown failure)
 * to the stable public `{code, message}` shape. Underlying messages are not
 * copied, so filesystem paths never leak.
 *
 * @param {unknown} error
 * @returns {{code: string, message: string}}
 */
export function toPublicDocumentRagError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const isTempRagError = error instanceof TempRagError || error?.name === 'TempRagError';
  const isWorkerError = error?.name === 'DocumentWorkerError';
  if (isTempRagError && TEMP_RAG_ERROR_CODES.has(code)) {
    return { code, message: errorMessageFor(code) };
  }
  if (isWorkerError && DOCUMENT_WORKER_ERROR_CODES.has(code)) {
    return { code, message: errorMessageFor(code) };
  }
  return { code: 'INTERNAL_ERROR', message: errorMessageFor('INTERNAL_ERROR') };
}

function errorResult(error) {
  return { ok: false, error: toPublicDocumentRagError(error) };
}

function errorResultForCode(code) {
  const normalized = ERROR_MESSAGES[code] ? code : 'INTERNAL_ERROR';
  return { ok: false, error: { code: normalized, message: errorMessageFor(normalized) } };
}

function explicitScope(scope) {
  if (!plainObject(scope)) return null;
  const chatKey = typeof scope.chatKey === 'string' ? scope.chatKey.trim() : '';
  const sessionId = typeof scope.sessionId === 'string' ? scope.sessionId.trim() : '';
  if (!chatKey || !sessionId) return null;
  return { chatKey: scope.chatKey, sessionId: scope.sessionId };
}

/**
 * Map an already-extracted document (Document Worker `extract` result or an
 * explicit caller-supplied extraction) into a formal `rag.addDocument` input.
 * Only evidenced fields are forwarded; extracted metadata/warnings are not
 * copied verbatim, so host-side paths cannot enter the index or citations.
 *
 * @param {object} extracted `{format, segments?, text?, contentSha256?, ...}`
 * @param {object} meta `{refId, scope:{chatKey,sessionId}, title?, revision?, format?, expiresAt?, authorized?, signal?}`
 * @returns {object} formal addDocument input
 */
export function mapExtractedDocument(extracted, meta = {}) {
  if (!plainObject(extracted)) {
    throw new TempRagError('INVALID_INPUT', 'extracted document must be an object');
  }
  const info = plainObject(meta) ? meta : {};
  const scope = explicitScope(info.scope);
  if (!scope) {
    throw new TempRagError('INVALID_SCOPE', 'chatKey and sessionId are required');
  }
  const segments = Array.isArray(extracted.segments) ? extracted.segments
    : Array.isArray(info.segments) ? info.segments : undefined;
  const text = typeof extracted.text === 'string' ? extracted.text
    : typeof info.text === 'string' ? info.text : undefined;
  if (!segments && text === undefined) {
    throw new TempRagError('INVALID_INPUT', 'extracted document requires segments or text');
  }
  const contentSha256 = typeof extracted.contentSha256 === 'string' ? extracted.contentSha256 : undefined;
  const revision = info.revision ?? extracted.revision ?? contentSha256;
  return defined({
    refId: info.refId,
    scope,
    title: info.title ?? info.fileName ?? info.refId,
    format: info.format ?? extracted.format,
    revision,
    contentSha256,
    segments,
    text,
    expiresAt: Number.isFinite(info.expiresAt) ? info.expiresAt : undefined,
    authorized: typeof info.authorized === 'boolean' ? info.authorized : undefined,
    signal: info.signal
  });
}

function canonicalCitation(hit) {
  const existing = plainObject(hit.citation) ? hit.citation : {};
  const locator = plainObject(hit.locator) ? hit.locator : {};
  return buildCitationLocator({
    sourceType: existing.sourceType ?? hit.sourceType,
    sourceId: existing.sourceId ?? hit.sourceId ?? hit.refId,
    title: existing.title ?? hit.title,
    itemId: existing.itemId ?? hit.itemId,
    chunkId: existing.chunkId ?? hit.chunkId,
    revision: existing.revision ?? hit.revision,
    page: existing.page,
    sheet: existing.sheet,
    rowRange: existing.rowRange,
    slide: existing.slide,
    paragraph: existing.paragraph,
    url: existing.url,
    publishedAt: existing.publishedAt,
    retrievedAt: existing.retrievedAt,
    locator
  });
}

function decorateHit(hit) {
  if (!plainObject(hit)) return hit;
  const citation = canonicalCitation(hit);
  return { ...hit, citation, label: renderCitation({ citation }) };
}

/**
 * Decorate a formal `rag.search` result without replacing any formal facts.
 * Each hit gains canonical `citation` (formal buildCitationLocator) and
 * `label` (formal renderCitation); top-level `citations` are rebuilt through
 * the same locator projection. Missing locator fields stay absent.
 *
 * @param {object} result formal search result
 * @returns {object}
 */
export function decorateSearchResult(result) {
  if (!plainObject(result)) return result;
  const results = Array.isArray(result.results) ? result.results.map(decorateHit) : result.results;
  const citations = Array.isArray(result.citations)
    ? result.citations.map(citation => buildCitationLocator(citation))
    : result.citations;
  const decorated = { ...result, results, citations };
  if (decorated.ok === false && decorated.reason === 'cancelled') {
    decorated.error = { code: 'CANCELLED', message: errorMessageFor('CANCELLED') };
  }
  return decorated;
}

async function performExtractAndAdd(consumer, client, params, meta, extractOptions) {
  if (!plainObject(consumer) || typeof consumer.addExtractedDocument !== 'function') {
    return errorResultForCode('INVALID_INPUT');
  }
  if (!client || typeof client.extract !== 'function') {
    return errorResultForCode('INVALID_INPUT');
  }
  let extracted;
  try {
    extracted = await client.extract(params, plainObject(extractOptions) ? extractOptions : {});
  } catch (error) {
    return errorResult(error);
  }
  return consumer.addExtractedDocument(extracted, meta);
}

/**
 * Optional thin bridge for the public DocumentWorkerClient: forwards explicit
 * `extract` params to the caller-provided client, then maps its validated
 * structured result through `addExtractedDocument` / `mapExtractedDocument`.
 * No interpreter, path or file access is added here.
 */
export function extractAndAdd(consumer, client, params, meta = {}, extractOptions = {}) {
  return performExtractAndAdd(consumer, client, params, meta, extractOptions);
}

/**
 * Create a public document RAG consumer backed by the formal
 * `createTemporaryDocumentRag` implementation. All options (limits, now,
 * authorize, embeddingProvider, semantic) are forwarded unchanged.
 */
export function createPublicDocumentRag(options = {}) {
  const rag = createTemporaryDocumentRag(options);

  const consumer = {
    async addDocument(input, addOptions = {}) {
      if (!plainObject(input)) return errorResultForCode('INVALID_INPUT');
      if (!explicitScope(input.scope)) return errorResultForCode('INVALID_SCOPE');
      try {
        return await rag.addDocument(input, plainObject(addOptions) ? addOptions : {});
      } catch (error) {
        return errorResult(error);
      }
    },

    async addExtractedDocument(extracted, meta = {}, addOptions = {}) {
      try {
        const mapped = mapExtractedDocument(extracted, meta);
        return await rag.addDocument(mapped, plainObject(addOptions) ? addOptions : {});
      } catch (error) {
        return errorResult(error);
      }
    },

    async search(query, searchOptions = {}) {
      if (typeof query !== 'string' || !query.trim()) {
        return errorResultForCode('INVALID_INPUT');
      }
      if (!plainObject(searchOptions) || !explicitScope(searchOptions.scope)) {
        return errorResultForCode('INVALID_SCOPE');
      }
      try {
        const result = await rag.search(query, searchOptions);
        if (result?.reason === 'empty-query') return errorResultForCode('INVALID_INPUT');
        return decorateSearchResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },

    async inspectDocument(refId, scope) {
      try {
        const result = await rag.inspectDocument(refId, scope);
        return { ok: true, ...result };
      } catch (error) {
        return errorResult(error);
      }
    },

    revoke(refId, scope = null) {
      try {
        return { ok: true, removed: rag.revoke(refId, scope) };
      } catch (error) {
        return errorResult(error);
      }
    },

    clearScope(scope) {
      try {
        return { ok: true, removed: rag.clearScope(scope) };
      } catch (error) {
        return errorResult(error);
      }
    },

    clear() {
      try {
        rag.clear();
        return { ok: true };
      } catch (error) {
        return errorResult(error);
      }
    },

    purgeExpired() {
      try {
        return { ok: true, removed: rag.purgeExpired() };
      } catch (error) {
        return errorResult(error);
      }
    },

    getStatus() {
      try {
        return { ok: true, ...rag.getStatus() };
      } catch (error) {
        return errorResult(error);
      }
    },

    extractAndAdd(client, params, meta = {}, extractOptions = {}) {
      return performExtractAndAdd(consumer, client, params, meta, extractOptions);
    }
  };

  return consumer;
}
