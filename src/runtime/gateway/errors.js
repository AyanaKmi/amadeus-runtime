// Gateway error contract.
//
// Reuses the existing bounded execution error base (`ModelExecutionError`, which in turn
// derives category/retryable/phase from the shared reason registry) and adds the
// gateway-level fields required by the Model Gateway contract: providerId/status/requestId.
// Messages and JSON projections never include credentials, prompts, raw request bodies,
// raw provider response bodies or tool arguments.
import { ModelExecutionError } from '../model-execution/failure.js';

export const MODEL_ERROR_CODES = Object.freeze([
  'CONFIG_ERROR',
  'CREDENTIAL_MISSING',
  'UNAUTHORIZED',
  'INVALID_REQUEST',
  'RATE_LIMITED',
  'PROVIDER_ERROR',
  'NETWORK_ERROR',
  'TIMEOUT',
  'CANCELLED',
  'MALFORMED_RESPONSE',
  'BUDGET_EXHAUSTED',
  'PROVIDER_NOT_FOUND',
  'PROVIDER_EXISTS'
]);

/** Static classification for each public gateway error code. */
export const ERROR_META = Object.freeze({
  CONFIG_ERROR: Object.freeze({ retryable: false, category: 'configuration', phase: 'request' }),
  CREDENTIAL_MISSING: Object.freeze({ retryable: false, category: 'configuration', phase: 'request' }),
  UNAUTHORIZED: Object.freeze({ retryable: false, category: 'transport', phase: 'provider' }),
  INVALID_REQUEST: Object.freeze({ retryable: false, category: 'validation', phase: 'request' }),
  RATE_LIMITED: Object.freeze({ retryable: true, category: 'quota', phase: 'provider' }),
  PROVIDER_ERROR: Object.freeze({ retryable: true, category: 'transport', phase: 'provider' }),
  NETWORK_ERROR: Object.freeze({ retryable: true, category: 'transport', phase: 'provider' }),
  TIMEOUT: Object.freeze({ retryable: false, category: 'timeout', phase: 'provider' }),
  CANCELLED: Object.freeze({ retryable: false, category: 'interrupted', phase: 'provider' }),
  MALFORMED_RESPONSE: Object.freeze({ retryable: false, category: 'protocol', phase: 'parse' }),
  BUDGET_EXHAUSTED: Object.freeze({ retryable: false, category: 'budget', phase: 'request' }),
  PROVIDER_NOT_FOUND: Object.freeze({ retryable: false, category: 'configuration', phase: 'request' }),
  PROVIDER_EXISTS: Object.freeze({ retryable: false, category: 'configuration', phase: 'request' })
});

/** Only these codes may ever be retried by the gateway (and only when retryable === true). */
export const RETRYABLE_ERROR_CODES = Object.freeze(['NETWORK_ERROR', 'RATE_LIMITED', 'PROVIDER_ERROR']);

const CONTROL = /[\u0000-\u001f\u007f]/;
const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const FIELD_RE = /^[A-Za-z0-9_.\[\]-]{1,80}$/;
const PROVIDER_CODE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

// OpenAI-compatible error bodies often carry codes/types. We keep only an allowlisted
// identifier; the raw message/body is never copied into an error.
export const SAFE_PROVIDER_CODES = Object.freeze([
  'api_error',
  'authentication_error',
  'bad_request',
  'context_length_exceeded',
  'insufficient_quota',
  'invalid_api_key',
  'invalid_request_error',
  'model_not_found',
  'not_found_error',
  'overloaded_error',
  'permission_error',
  'rate_limit_exceeded',
  'rate_limit_error',
  'request_too_large',
  'server_error'
]);

export function isModelErrorCode(value) {
  return typeof value === 'string' && Object.hasOwn(ERROR_META, value);
}

function safeProviderId(value) {
  return typeof value === 'string' && PROVIDER_ID_RE.test(value) ? value : null;
}

function safeRequestId(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length <= 64 && REQUEST_ID_RE.test(text) ? text : null;
}

function safeField(value) {
  return typeof value === 'string' && FIELD_RE.test(value) ? value : null;
}

function safeStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

function safeProviderCode(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return text.length <= 64 && PROVIDER_CODE_RE.test(text) && SAFE_PROVIDER_CODES.includes(text) ? text : null;
}

function safeNonNegativeInt(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

export class ModelError extends ModelExecutionError {
  /**
   * @param {string} code one of MODEL_ERROR_CODES
   * @param {{ providerId?: string|null, status?: number|null, requestId?: string|null,
   *           retryable?: boolean|null, field?: string|null, providerCode?: string|null,
   *           retryAfterMs?: number|null, cause?: Error|null, attempt?: number|null }} [options]
   */
  constructor(code = 'PROVIDER_ERROR', options = {}) {
    const safeCode = isModelErrorCode(code) ? code : 'PROVIDER_ERROR';
    const meta = ERROR_META[safeCode];
    const providerId = safeProviderId(options?.providerId);
    const status = safeStatus(options?.status);
    const requestId = safeRequestId(options?.requestId);
    const retryable = typeof options?.retryable === 'boolean' ? options.retryable : meta.retryable;
    const cause = options?.cause instanceof Error ? options.cause : null;
    super({ code: safeCode, phase: meta.phase, retryable, cause });

    this.name = 'ModelError';
    this.category = meta.category;
    this.phase = meta.phase;
    this.failurePhase = meta.phase;
    this.retryable = retryable;
    this.providerId = providerId;
    this.status = status;
    this.requestId = requestId;

    const field = safeField(options?.field);
    if (field) this.field = field;
    const providerCode = safeProviderCode(options?.providerCode);
    if (providerCode) this.providerCode = providerCode;
    const retryAfterMs = safeNonNegativeInt(options?.retryAfterMs, 60000);
    if (retryAfterMs !== null) this.retryAfterMs = retryAfterMs;
    const attempt = Number.isSafeInteger(options?.attempt) && options.attempt >= 0 ? options.attempt : null;
    if (attempt !== null) this.attempt = attempt;

    // Safe, fixed-context message (never copies arbitrary error/body text).
    let message = safeCode;
    if (providerId) message += ` provider=${providerId}`;
    if (status !== null) message += ` status=${status}`;
    if (field) message += ` field=${field}`;
    if (requestId) message += ` request=${requestId}`;
    this.message = message;
  }

  toJSON() {
    return {
      name: 'ModelError',
      code: this.code,
      retryable: this.retryable,
      providerId: this.providerId,
      status: this.status,
      requestId: this.requestId,
      category: this.category,
      phase: this.phase,
      ...(this.field ? { field: this.field } : {}),
      ...(this.providerCode ? { providerCode: this.providerCode } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.attempt !== undefined ? { attempt: this.attempt } : {})
    };
  }
}

/**
 * Map an HTTP status from an OpenAI-compatible endpoint onto the public gateway code family.
 * Never includes the response body.
 */
export function mapHttpStatus(status) {
  const code = safeStatus(status);
  if (code === null) return { code: 'PROVIDER_ERROR', retryable: true };
  if (code === 401 || code === 403) return { code: 'UNAUTHORIZED', retryable: false };
  if (code === 429) return { code: 'RATE_LIMITED', retryable: true };
  if (code === 408) return { code: 'TIMEOUT', retryable: false };
  if (code === 404) return { code: 'CONFIG_ERROR', retryable: false };
  if (code >= 400 && code < 500) return { code: 'INVALID_REQUEST', retryable: false };
  if (code >= 300 && code < 400) return { code: 'PROVIDER_ERROR', retryable: false };
  if (code >= 500) return { code: 'PROVIDER_ERROR', retryable: true };
  return { code: 'PROVIDER_ERROR', retryable: true };
}

/**
 * Extract an allowlisted provider error identifier from a parsed JSON error body.
 * Unknown identifiers are dropped; raw text is never returned.
 */
export function providerCodeFromBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const error = body.error && typeof body.error === 'object' && !Array.isArray(body.error) ? body.error : null;
  const candidates = [error?.code, error?.type, body.code, body.type];
  for (const candidate of candidates) {
    const value = safeProviderCode(candidate);
    if (value) return value;
  }
  return null;
}

export function isRetryableGatewayError(error) {
  return Boolean(error)
    && error.retryable === true
    && RETRYABLE_ERROR_CODES.includes(error.code);
}

/**
 * Normalize any thrown value into a ModelError without copying its message/body.
 * @param {unknown} error
 * @param {{ providerId?: string|null }} [context]
 * @returns {ModelError}
 */
export function asModelError(error, context = {}) {
  if (error instanceof ModelError) return error;
  const providerId = safeProviderId(context.providerId) ?? safeProviderId(error?.providerId);
  if (isModelErrorCode(error?.code)) {
    return new ModelError(error.code, {
      providerId,
      status: Number.isInteger(error?.status) ? error.status : null,
      retryable: typeof error?.retryable === 'boolean' ? error.retryable : undefined,
      cause: error instanceof Error ? error : null
    });
  }
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'CREDENTIAL_MISSING') {
    return new ModelError('CREDENTIAL_MISSING', { providerId });
  }
  if (code === 'CREDENTIAL_BINDING_MISMATCH' || code === 'CREDENTIAL_INVALID') {
    return new ModelError('CONFIG_ERROR', { providerId, field: 'credentials' });
  }
  if (error?.name === 'AbortError' || code === 'ABORT_ERR') {
    return new ModelError('CANCELLED', { providerId });
  }
  if (error instanceof TypeError && /fetch failed/i.test(String(error?.message ?? ''))) {
    return new ModelError('NETWORK_ERROR', { providerId });
  }
  if (Number.isInteger(error?.status) || Number.isInteger(error?.statusCode)) {
    const httpStatus = Number.isInteger(error?.status) ? error.status : error.statusCode;
    const mapped = mapHttpStatus(httpStatus);
    return new ModelError(mapped.code, { providerId, status: httpStatus, retryable: mapped.retryable });
  }
  return new ModelError('PROVIDER_ERROR', {
    providerId,
    cause: error instanceof Error ? error : null
  });
}

export { CONTROL };
