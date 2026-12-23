// Host-independent hybrid provider orchestration (zero host imports).
//
// Input: lexical ranking plus injected embedQuery/vectorSearch (or provider /
// vectorIndex) and an optional AbortSignal. Host-specific concerns (config
// defaults, diagnostics, ranking) are injectable through options hooks:
// `resolveConfig`, `rankHybrid`, `buildDiagnostics`, `variant`.
// Output: hybrid ranking result, structured lexical fallback, or cancellation;
// permission/filter failures are rethrown and never bypassed.

import { normalizeRanking } from './rank-fusion.js';
import {
  runHybridRanking,
  resolveStandaloneHybridConfig,
  HYBRID_VARIANT,
} from './hybrid-ranking.js';
import { buildEvidenceDiagnostics } from './hybrid-routing.js';

export const HYBRID_FAILURE_CATEGORIES = Object.freeze({
  CANCELLED: 'cancelled',
  STOPPED: 'stopped',
  TIMEOUT: 'timeout',
  EMBEDDING_DISABLED: 'embedding_disabled',
  EMBEDDING_UNAVAILABLE: 'embedding_unavailable',
  MODEL_MISSING: 'model_missing',
  MODEL_RUNTIME_MISSING: 'model_runtime_missing',
  MODEL_LOAD_FAILED: 'model_load_failed',
  WORKER_CRASHED: 'worker_crashed',
  QUEUE_FULL: 'queue_full',
  INVALID_MODEL: 'invalid_model',
  INDEX_MISSING: 'index_missing',
  INDEX_CORRUPT: 'index_corrupt',
  MODEL_IDENTITY_MISMATCH: 'model_identity_mismatch',
  VECTOR_SEARCH_UNAVAILABLE: 'vector_search_unavailable',
  VECTOR_SEARCH_FAILED: 'vector_search_failed',
  EMBEDDING_FAILED: 'embedding_failed',
  PERMISSION_OR_FILTER: 'permission_or_filter',
  UNKNOWN: 'unknown_error',
});

export const HYBRID_FALLBACK_REASONS = Object.freeze({
  TIMEOUT: 'timeout',
  EMBEDDING_DISABLED: 'embedding_disabled',
  EMBEDDING_UNAVAILABLE: 'embedding_unavailable',
  MODEL_MISSING: 'model_missing',
  MODEL_RUNTIME_MISSING: 'model_runtime_missing',
  MODEL_LOAD_FAILED: 'model_load_failed',
  WORKER_CRASHED: 'worker_crashed',
  QUEUE_FULL: 'queue_full',
  INVALID_MODEL: 'invalid_model',
  INDEX_MISSING: 'index_missing',
  INDEX_CORRUPT: 'index_corrupt',
  MODEL_IDENTITY_MISMATCH: 'model_identity_mismatch',
  VECTOR_SEARCH_UNAVAILABLE: 'vector_search_unavailable',
  VECTOR_SEARCH_FAILED: 'vector_search_failed',
  EMBEDDING_FAILED: 'embedding_failed',
  UNKNOWN: 'unknown_error',
});

function abortError(code = 'CANCELLED', message = 'hybrid retrieval cancelled') {
  const err = new Error(message);
  err.name = 'HybridRetrievalError';
  err.code = code;
  return err;
}

function isAbortedSignal(signal) {
  return Boolean(signal && signal.aborted);
}

function makeHybridError(code, message, extra = null) {
  const err = new Error(message || code);
  err.name = 'HybridRetrievalError';
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

function errorText(error) {
  const parts = [
    error?.code, error?.name, error?.message, error?.error?.code, error?.error?.message
  ].filter((v) => v != null).map(String);
  return parts.join(' ').toLowerCase();
}

/**
 * Classify a hybrid retrieval failure for fallback decisions.
 * Cancellation/stop are never downgraded; permission/filter failures are
 * non-bypassable and must be propagated by the caller.
 */
export function classifyHybridFailure(error, { signal = null, stopped = false, timedOut = false, stage = null } = {}) {
  const code = String(error?.code ?? error?.error?.code ?? '').toUpperCase();
  const name = String(error?.name ?? '').toLowerCase();
  const text = errorText(error);
  const message = String(error?.message ?? '').slice(0, 300);
  const base = { code: code || null, message, stage, nonBypassable: false };

  if (code === 'STOPPED' || stopped === true) {
    return {
      ...base, category: HYBRID_FAILURE_CATEGORIES.STOPPED, fallbackReason: null,
      recoverable: false, shouldFallback: false, cancelled: true,
    };
  }
  const isPermission = /PERMISSION|ACCESS_DENIED|FORBIDDEN|UNAUTHORIZED|FILTER_REJECT|FILTER_DENIED|ACL_/.test(code)
    || /permission|forbidden|unauthorized|access denied|filter.reject|acl denied/.test(text);
  if (isPermission) {
    return {
      ...base, category: HYBRID_FAILURE_CATEGORIES.PERMISSION_OR_FILTER, fallbackReason: null,
      recoverable: false, shouldFallback: false, cancelled: false, nonBypassable: true,
    };
  }
  const signalAborted = Boolean(signal?.aborted);
  const externalCancel = (code === 'CANCELLED' || code === 'ABORT_ERR' || name === 'aborterror')
    && !timedOut && (signalAborted || code === 'CANCELLED' || name === 'aborterror');
  if (timedOut || code === 'TIMEOUT' || code === 'ETIMEDOUT' || /timed? ?out/.test(text) && /timeout/.test(code)) {
    return {
      ...base, category: HYBRID_FAILURE_CATEGORIES.TIMEOUT,
      fallbackReason: HYBRID_FALLBACK_REASONS.TIMEOUT,
      recoverable: true, shouldFallback: true, cancelled: false,
    };
  }
  if (externalCancel) {
    return {
      ...base, category: HYBRID_FAILURE_CATEGORIES.CANCELLED, fallbackReason: null,
      recoverable: false, shouldFallback: false, cancelled: true,
    };
  }

  const mapCode = (category, fallbackReason) => ({
    ...base, category, fallbackReason, recoverable: true, shouldFallback: true, cancelled: false,
  });
  if (code === 'EMBEDDING_DISABLED' || code === 'DISABLED') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.EMBEDDING_DISABLED, HYBRID_FALLBACK_REASONS.EMBEDDING_DISABLED);
  }
  if (code === 'EMBEDDING_UNAVAILABLE' || /embedd?ing.*unavailable|embedquery.*not/.test(text)) {
    return mapCode(HYBRID_FAILURE_CATEGORIES.EMBEDDING_UNAVAILABLE, HYBRID_FALLBACK_REASONS.EMBEDDING_UNAVAILABLE);
  }
  if (code === 'MODEL_NOT_FOUND' || code === 'MODEL_MISSING') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.MODEL_MISSING, HYBRID_FALLBACK_REASONS.MODEL_MISSING);
  }
  if (code === 'MODEL_RUNTIME_MISSING' || code === 'RUNTIME_MISSING') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.MODEL_RUNTIME_MISSING, HYBRID_FALLBACK_REASONS.MODEL_RUNTIME_MISSING);
  }
  if (code === 'MODEL_LOAD_FAILED' || code === 'LOAD_FAILED') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.MODEL_LOAD_FAILED, HYBRID_FALLBACK_REASONS.MODEL_LOAD_FAILED);
  }
  if (code === 'INVALID_MODEL') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.INVALID_MODEL, HYBRID_FALLBACK_REASONS.INVALID_MODEL);
  }
  if (code === 'WORKER_CRASHED' || code === 'WORKER_EXIT' || /worker.*(crash|exit)/.test(text)) {
    return mapCode(HYBRID_FAILURE_CATEGORIES.WORKER_CRASHED, HYBRID_FALLBACK_REASONS.WORKER_CRASHED);
  }
  if (code === 'QUEUE_FULL') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.QUEUE_FULL, HYBRID_FALLBACK_REASONS.QUEUE_FULL);
  }
  if (/INDEX_NOT_FOUND|INDEX_MISSING|MISSING_INDEX|NO_INDEX|MANIFEST_MISSING/.test(code)) {
    return mapCode(HYBRID_FAILURE_CATEGORIES.INDEX_MISSING, HYBRID_FALLBACK_REASONS.INDEX_MISSING);
  }
  if (/INDEX_CORRUPT|CORRUPT|INVALID_MANIFEST|CHECKSUM|BAD_GENERATION/.test(code)) {
    return mapCode(HYBRID_FAILURE_CATEGORIES.INDEX_CORRUPT, HYBRID_FALLBACK_REASONS.INDEX_CORRUPT);
  }
  if (/DIMENSION_MISMATCH|MODEL_MISMATCH|MODEL_FINGERPRINT|IDENTITY_MISMATCH/.test(code)) {
    return mapCode(HYBRID_FAILURE_CATEGORIES.MODEL_IDENTITY_MISMATCH, HYBRID_FALLBACK_REASONS.MODEL_IDENTITY_MISMATCH);
  }
  if (code === 'VECTOR_SEARCH_UNAVAILABLE') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.VECTOR_SEARCH_UNAVAILABLE, HYBRID_FALLBACK_REASONS.VECTOR_SEARCH_UNAVAILABLE);
  }
  if (stage === 'vector_search' || code === 'VECTOR_SEARCH_FAILED') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.VECTOR_SEARCH_FAILED, HYBRID_FALLBACK_REASONS.VECTOR_SEARCH_FAILED);
  }
  if (stage === 'embed' || code === 'EMBEDDING_FAILED') {
    return mapCode(HYBRID_FAILURE_CATEGORIES.EMBEDDING_FAILED, HYBRID_FALLBACK_REASONS.EMBEDDING_FAILED);
  }
  return mapCode(HYBRID_FAILURE_CATEGORIES.UNKNOWN, HYBRID_FALLBACK_REASONS.UNKNOWN);
}

/**
 * Await `factory()` but settle immediately as rejected when `signal` aborts.
 * Abort reason errors are preserved; otherwise a HybridRetrievalError
 * CANCELLED is emitted. Input: factory () => value|Promise, AbortSignal.
 */
export function awaitWithAbort(factory, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      const reason = signal.reason;
      if (reason instanceof Error) finish(reject, reason);
      else finish(reject, abortError('CANCELLED', 'hybrid retrieval aborted'));
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(factory).then(
      (value) => finish(resolve, value),
      (err) => finish(reject, err)
    );
  });
}

/**
 * Filter dense/vector results to admissible candidates only.
 * Rejects entries denied by visibility/admission flags, withdrawn/deleted/
 * tombstone markers, or withdrawn/deleted/superseded status.
 */
export function sanitizeDenseResults(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((entry) => {
    if (!entry) return false;
    if (typeof entry !== 'object') return true;
    if (entry.allowed === false || entry.admitted === false || entry.visible === false) return false;
    if (entry.withdrawn === true || entry.tombstone === true || entry.deleted === true) return false;
    if (['withdrawn', 'deleted', 'superseded'].includes(entry.status)) return false;
    return true;
  });
}

/**
 * Async hybrid helper with injected embedQuery/vectorSearch (or provider /
 * vectorIndex). Recoverable failures return a structured degraded result with
 * fallbackReason (effectiveMode: 'lexical'); cancellation/stop return
 * `{ cancelled: true, fallbackReason: null }` without retry/fallback; permission
 * or filter failures are rethrown and never bypassed.
 *
 * Injectable hooks (for host wiring):
 * - `resolveConfig(overrides)`: normalize merged config (default standalone policy).
 * - `rankHybrid(options)`: ranking implementation (default runHybridRanking).
 * - `buildDiagnostics(options)`: fallback diagnostics builder (default buildEvidenceDiagnostics).
 * - `variant`: policy variant label (default 'H5').
 */
export async function runHybridWithProvider({
  query = '',
  lexicalRanking = [],
  denseRanking = null,
  target = 'item',
  candidateTextById = null,
  entities = [],
  embedQuery = null,
  provider = null,
  vectorSearch = null,
  vectorIndex = null,
  filter = null,
  signal = null,
  timeoutMs = null,
  stopped = false,
  isStopped = null,
  requestedMode = 'hybrid',
  confidence = null,
  corpus = null,
  evalDate = '2026-12-17',
  identifiers = null,
  admission = null,
  multiEvidenceExpected = false,
  config: configInput = null,
  candidateK,
  finalK,
  rrfK,
  lexicalWeight,
  denseWeight,
  identifierProtection,
  resolveConfig = resolveStandaloneHybridConfig,
  rankHybrid = runHybridRanking,
  buildDiagnostics = buildEvidenceDiagnostics,
  variant = HYBRID_VARIANT,
} = {}) {
  const config = resolveConfig({
    ...(configInput && typeof configInput === 'object' ? configInput : {}),
    ...(candidateK != null ? { candidateK } : {}),
    ...(finalK != null ? { finalK } : {}),
    ...(rrfK != null ? { rrfK } : {}),
    ...(lexicalWeight != null ? { lexicalWeight } : {}),
    ...(denseWeight != null ? { denseWeight } : {}),
    ...(identifierProtection != null ? { identifierProtection } : {}),
  });
  const checkStopped = () => Boolean(stopped || (typeof isStopped === 'function' && isStopped()));
  const lexical = Array.isArray(lexicalRanking) ? lexicalRanking : [];
  const baseRetrieval = {
    requestedMode,
    effectiveMode: 'hybrid',
    fallbackReason: null,
    variant,
    providerInjected: Boolean(embedQuery || provider || vectorSearch || vectorIndex),
  };
  const normalizedFallback = () => normalizeRanking(lexical, target, { limit: config.finalK });

  const cancelResult = (reason, info = null, stage = null) => {
    const stopReason = reason === 'stopped' ? 'stopped' : 'cancelled';
    const errorInfo = info && typeof info === 'object' ? {
      code: info.code ?? (stopReason === 'stopped' ? 'STOPPED' : 'CANCELLED'),
      category: info.category ?? HYBRID_FAILURE_CATEGORIES[stopReason.toUpperCase()],
      message: String(info.message ?? (stopReason === 'stopped' ? 'hybrid retrieval stopped' : 'hybrid retrieval cancelled')).slice(0, 300),
    } : {
      code: stopReason === 'stopped' ? 'STOPPED' : 'CANCELLED',
      category: HYBRID_FAILURE_CATEGORIES[stopReason.toUpperCase()],
      message: stopReason === 'stopped' ? 'hybrid retrieval stopped' : 'hybrid retrieval cancelled',
    };
    return {
      ok: false,
      cancelled: true,
      stopped: stopReason === 'stopped',
      degraded: false,
      fallbackReason: null,
      query: String(query ?? ''),
      target,
      ranking: [],
      fallbackRanking: [],
      stats: {
        candidateK: config.candidateK,
        finalK: config.finalK,
        stage,
        cancelled: true,
        stopReason,
        retried: false,
        denseCandidateCount: 0,
        returned: 0,
      },
      retrieval: {
        requestedMode,
        effectiveMode: 'cancelled',
        fallbackReason: null,
        cancelled: true,
        stopReason,
        stage,
        variant,
      },
      error: errorInfo,
      evidenceDiagnostics: null,
      confidence: null,
    };
  };

  const failureResult = (classification, stage) => {
    const fallbackRanking = normalizedFallback();
    const retrievalMeta = {
      requestedMode,
      effectiveMode: 'lexical',
      fallbackReason: classification.fallbackReason,
      degraded: true,
      failureCategory: classification.category,
      failureCode: classification.code,
      stage,
      variant,
      candidateK: config.candidateK,
      finalK: config.finalK,
      lexicalCandidateCount: fallbackRanking.length,
      denseCandidateCount: 0,
      returnedCount: fallbackRanking.length,
    };
    const diagnostics = buildDiagnostics({
      query,
      results: fallbackRanking,
      target,
      identifiers,
      entities,
      candidateTextById,
      lexicalRanking: lexical,
      denseRanking: [],
      confidence,
      retrieval: retrievalMeta,
      corpus,
      evalDate,
      admission,
      multiEvidenceExpected,
    });
    return {
      ok: false,
      cancelled: false,
      stopped: false,
      degraded: true,
      fallbackReason: classification.fallbackReason,
      query: String(query ?? ''),
      target,
      ranking: [],
      fallbackRanking,
      stats: {
        candidateK: config.candidateK,
        finalK: config.finalK,
        lexicalWeight: config.lexicalWeight,
        denseWeight: config.denseWeight,
        lexicalCandidates: fallbackRanking.length,
        denseCandidates: 0,
        returned: 0,
        failureCategory: classification.category,
        errorCode: classification.code,
        stage,
        retried: false,
      },
      retrieval: retrievalMeta,
      error: {
        code: classification.code ?? classification.fallbackReason,
        category: classification.category,
        message: String(classification.message ?? '').slice(0, 300),
      },
      evidenceDiagnostics: diagnostics,
      confidence: diagnostics.confidence,
    };
  };

  const throwNonBypassable = (error, classification) => {
    const wrapped = error instanceof Error ? error : makeHybridError(
      classification.code ?? 'PERMISSION_FILTER_FAILED', classification.message
    );
    wrapped.failureCategory = classification.category;
    wrapped.nonBypassable = true;
    wrapped.hybridStage = classification.stage ?? null;
    throw wrapped;
  };

  if (checkStopped()) return cancelResult('stopped', null, 'preflight');
  if (isAbortedSignal(signal)) {
    const err = signal.reason instanceof Error ? signal.reason : abortError('CANCELLED');
    return cancelResult('cancelled', classifyHybridFailure(err, { signal, timedOut: false }), 'preflight');
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  const onExternalAbort = () => {
    try { controller.abort(signal.reason ?? abortError('CANCELLED')); } catch { controller.abort(); }
  };
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
  if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(makeHybridError('TIMEOUT', `hybrid retrieval timed out after ${timeoutMs}ms`));
    }, Number(timeoutMs));
  }

  try {
    let dense = null;
    let vectorSearchMeta = null;
    if (Array.isArray(denseRanking)) {
      dense = sanitizeDenseResults(denseRanking);
    } else {
      const embedFn = typeof embedQuery === 'function'
        ? embedQuery
        : (provider && typeof provider.embedQuery === 'function' ? provider.embedQuery.bind(provider) : null);
      if (typeof embedFn !== 'function') {
        return failureResult(classifyHybridFailure(
          makeHybridError('EMBEDDING_UNAVAILABLE', 'embedQuery or provider.embedQuery is required'),
          { stage: 'embed' }
        ), 'embed');
      }
      let vector;
      try {
        vector = await awaitWithAbort(
          () => embedFn(String(query ?? ''), { signal: controller.signal, timeoutMs: timeoutMs ?? null }),
          controller.signal
        );
      } catch (err) {
        if (checkStopped()) return cancelResult('stopped', null, 'embed');
        const cls = classifyHybridFailure(err, { signal: controller.signal, stopped: checkStopped(), timedOut, stage: 'embed' });
        if (cls.cancelled) return cancelResult(cls.category === 'stopped' ? 'stopped' : 'cancelled', cls, 'embed');
        if (cls.nonBypassable) throwNonBypassable(err, cls);
        return failureResult(cls, 'embed');
      }
      if (checkStopped()) return cancelResult('stopped', null, 'embed');
      if (controller.signal.aborted) {
        const err = controller.signal.reason instanceof Error ? controller.signal.reason : abortError('CANCELLED');
        const cls = classifyHybridFailure(err, { signal: controller.signal, timedOut, stage: 'embed' });
        if (cls.nonBypassable) throwNonBypassable(err, cls);
        if (cls.cancelled) return cancelResult(cls.category === 'stopped' ? 'stopped' : 'cancelled', cls, 'embed');
        return failureResult(cls, 'embed');
      }

      const searchInput = {
        query: String(query ?? ''),
        vector,
        topK: config.candidateK,
        filter,
        target,
        signal: controller.signal,
      };
      let raw;
      try {
        if (typeof vectorSearch === 'function') {
          raw = await awaitWithAbort(() => vectorSearch(searchInput), controller.signal);
        } else if (vectorIndex && typeof vectorIndex.query === 'function') {
          raw = await awaitWithAbort(() => vectorIndex.query({
            vector, topK: config.candidateK, filter, target, signal: controller.signal,
          }), controller.signal);
        } else {
          throw makeHybridError('VECTOR_SEARCH_UNAVAILABLE', 'vectorSearch or vectorIndex is required');
        }
      } catch (err) {
        if (checkStopped()) return cancelResult('stopped', null, 'vector_search');
        const cls = classifyHybridFailure(err, { signal: controller.signal, stopped: checkStopped(), timedOut, stage: 'vector_search' });
        if (cls.cancelled) return cancelResult(cls.category === 'stopped' ? 'stopped' : 'cancelled', cls, 'vector_search');
        if (cls.nonBypassable) throwNonBypassable(err, cls);
        return failureResult(cls, 'vector_search');
      }
      if (checkStopped()) return cancelResult('stopped', null, 'vector_search');
      if (controller.signal.aborted) {
        const err = controller.signal.reason instanceof Error ? controller.signal.reason : abortError('CANCELLED');
        const cls = classifyHybridFailure(err, { signal: controller.signal, timedOut, stage: 'vector_search' });
        if (cls.nonBypassable) throwNonBypassable(err, cls);
        if (cls.cancelled) return cancelResult(cls.category === 'stopped' ? 'stopped' : 'cancelled', cls, 'vector_search');
        return failureResult(cls, 'vector_search');
      }
      if (Array.isArray(raw)) {
        dense = sanitizeDenseResults(raw);
      } else if (raw && raw.ok === false) {
        const rawErr = raw.error && typeof raw.error === 'object' ? raw.error : {};
        const err = makeHybridError(
          rawErr.code ?? 'VECTOR_SEARCH_FAILED', rawErr.message ?? 'vector search failed'
        );
        const cls = classifyHybridFailure(err, { signal: controller.signal, stopped: checkStopped(), timedOut, stage: 'vector_search' });
        if (cls.cancelled) return cancelResult(cls.category === 'stopped' ? 'stopped' : 'cancelled', cls, 'vector_search');
        if (cls.nonBypassable) throwNonBypassable(err, cls);
        return failureResult(cls, 'vector_search');
      } else if (raw && Array.isArray(raw.results)) {
        dense = sanitizeDenseResults(raw.results);
        vectorSearchMeta = {
          ok: true,
          scanned: raw.scanned ?? null,
          eligible: raw.eligible ?? null,
          filtered: raw.filtered ?? null,
          duplicateSuppressed: raw.duplicateSuppressed ?? null,
          generation: raw.generation ?? null,
          modelFingerprint: raw.modelFingerprint ?? null,
        };
      } else {
        const err = makeHybridError('VECTOR_SEARCH_FAILED', 'vector search returned invalid result');
        const cls = classifyHybridFailure(err, { signal: controller.signal, stopped: checkStopped(), timedOut, stage: 'vector_search' });
        return failureResult(cls, 'vector_search');
      }
    }

    if (checkStopped()) return cancelResult('stopped', null, 'rank');
    const retrievalMeta = {
      ...baseRetrieval,
      ...(vectorSearchMeta ? { vectorSearch: vectorSearchMeta } : {}),
    };
    const result = rankHybrid({
      query,
      lexicalRanking: lexical,
      denseRanking: dense,
      target,
      candidateTextById,
      entities,
      config,
      confidence,
      retrieval: retrievalMeta,
      corpus,
      evalDate,
      identifiers,
      admission,
      multiEvidenceExpected,
      variant,
    });
    return {
      ...result,
      stats: {
        ...result.stats,
        denseCandidateCount: result.stats.denseCandidates,
        provider: vectorSearchMeta,
        retried: false,
      },
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}
