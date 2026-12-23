// Pure model error classification, retry decision and bounded secret redaction.
// No configuration reads, no network, no timers and no client-specific formatting.
// Redaction delegates to the shared HTTP/redaction authority instead of copying rules.
import { redactSecrets } from './http-policy.js';

export const MODEL_ERROR_KINDS = Object.freeze({
  CANCELLED: 'cancelled',
  TIMEOUT: 'timeout',
  RATE_LIMIT: 'rate-limit',
  HTTP_CLIENT: 'http-client',
  HTTP_SERVER: 'http-server',
  HTTP_ERROR: 'http-error',
  NETWORK: 'network',
  PARSE: 'parse',
  CONTRACT: 'contract',
  TOO_LARGE: 'too-large',
  EMPTY: 'empty',
  LENGTH: 'length',
  CONFIGURATION: 'configuration',
  BLOCKED: 'blocked',
  UNKNOWN: 'unknown'
});

const K = MODEL_ERROR_KINDS;

function toSecrets(secrets) {
  if (Array.isArray(secrets)) return secrets.filter(value => typeof value === 'string' && value.length > 0);
  return typeof secrets === 'string' && secrets ? [secrets] : [];
}

/** Redact known secrets/token shapes and bound the result (shared authority). */
export function redactModelErrorText(value, { secrets = [], maxLength = 300, placeholder = '***' } = {}) {
  const text = value === undefined || value === null ? '' : String(value);
  return redactSecrets(text, toSecrets(secrets), { maxLength, placeholder });
}

/** Build a bounded, classified model error object without raw causes/payloads. */
export function createModelError(message, {
  code = 'MODEL_ERROR', kind = null, status = null, httpStatus = null, timeoutKind = null,
  cancelled = false, retryable = null, secrets = [], maxLength = 600, placeholder = '***'
} = {}) {
  const safeCode = typeof code === 'string' && code.trim() ? code.trim().slice(0, 120) : 'MODEL_ERROR';
  const text = redactModelErrorText(message === undefined || message === null ? safeCode : message, {
    secrets, maxLength, placeholder
  });
  const error = new Error(text || safeCode);
  error.code = safeCode;
  if (kind) error.kind = kind;
  const normalized = normalizeStatus(status) ?? normalizeStatus(httpStatus);
  if (normalized !== null) { error.status = normalized; error.httpStatus = normalized; }
  if (timeoutKind) error.timeoutKind = timeoutKind;
  if (cancelled === true) error.cancelled = true;
  if (typeof retryable === 'boolean') error.retryable = retryable;
  return error;
}

export function normalizeStatus(value) {
  if (value === undefined || value === null || value === '') return null;
  const status = Number(value);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function statusFromMessage(message) {
  const match = /\bHTTP\s*(\d{3})\b/i.exec(message);
  return match ? normalizeStatus(Number(match[1])) : null;
}

const CANCEL_CODES = new Set([
  'MODEL_CANCELLED', 'ABORT_ERR', 'ABORTED', 'CANCELLED', 'REQUEST_CANCELLED'
]);
const TIMEOUT_CODES = new Set([
  'MODEL_REQUEST_TIMEOUT', 'MODEL_RESPONSE_TIMEOUT', 'MODEL_TIMEOUT', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
]);
const BLOCKED_CODES = new Set(['PRIVACY_CHANGED', 'CHAT_INPUT_BUDGET_EXCEEDED', 'MANAGED_CHAT_UNAVAILABLE']);
const CONFIG_CODES = new Set([
  'MODEL_NOT_CONFIGURED', 'MODEL_ENDPOINT_INVALID', 'MODEL_ENDPOINT_UNTRUSTED',
  'MODEL_AUTH_HEADER_RESERVED', 'MODEL_REQUEST_HEADERS_INVALID', 'MODEL_REQUEST_BODY_INVALID',
  'MODEL_TIMEOUT_INVALID', 'MODEL_AUTH_STRATEGY_FAILED', 'MODEL_TRANSPORT_INVALID'
]);
const NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
  'ENETUNREACH', 'EPIPE', 'MODEL_NETWORK_ERROR', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED'
]);

/**
 * Classify an error without reading configuration or contacting the network.
 * Cancellation takes priority over timeout and retryability; an explicit
 * caller signal abort always classifies as cancelled.
 * @returns {{kind:string,retryable:boolean,cancelled:boolean,timedOut:boolean,status:number|null,code:string,message:string}}
 */
export function classifyModelError(error, { signal = null, secrets = [], status = null } = {}) {
  const rawMessage = typeof error === 'string' ? error : String(error?.message ?? '');
  const code = typeof error?.code === 'string' ? error.code : '';
  const name = typeof error?.name === 'string' ? error.name : '';
  const detectedStatus = normalizeStatus(status) ?? normalizeStatus(error?.status) ?? normalizeStatus(error?.httpStatus)
    ?? normalizeStatus(error?.response?.status) ?? statusFromMessage(rawMessage);
  const message = redactModelErrorText(rawMessage, { secrets, maxLength: 300 });
  const safeCode = redactModelErrorText(code, { secrets, maxLength: 80 });
  const result = (kind, retryable) => ({
    kind,
    retryable: Boolean(retryable),
    cancelled: kind === K.CANCELLED,
    timedOut: kind === K.TIMEOUT,
    status: detectedStatus,
    code: safeCode,
    message
  });

  // 1. Cancellation: caller abort / explicit cancellation markers win over everything.
  if (signal?.aborted === true || error?.cancelled === true || CANCEL_CODES.has(code)) return result(K.CANCELLED, false);
  // 2. Explicit timeout markers (our timeout errors, TimeoutError, ETIMEDOUT).
  if (error?.timeoutKind || TIMEOUT_CODES.has(code) || name === 'TimeoutError') return result(K.TIMEOUT, true);
  // 3. Ambiguous non-timeout cancellation text/name (aborted DOMException etc).
  if (name === 'AbortError' || /aborted|中止|取消|cancel/i.test(rawMessage)) return result(K.CANCELLED, false);

  if (BLOCKED_CODES.has(code)) return result(K.BLOCKED, false);
  if (CONFIG_CODES.has(code) || /-model-not-configured$/.test(code) || /^model-not-configured$/i.test(rawMessage)) {
    return result(K.CONFIGURATION, false);
  }

  if (detectedStatus !== null) {
    if (detectedStatus === 429) return result(K.RATE_LIMIT, true);
    if (detectedStatus === 408) return result(K.TIMEOUT, true);
    if (detectedStatus >= 500 && detectedStatus <= 599) return result(K.HTTP_SERVER, true);
    if (detectedStatus >= 300 && detectedStatus <= 499) return result(K.HTTP_CLIENT, false);
  }

  // Explicit structured-response codes win over response-body preview text.
  if (code === 'MODEL_RESPONSE_TOO_LARGE' || /-model-response-too-large$/.test(code)) return result(K.TOO_LARGE, false);
  if (code === 'MODEL_RESPONSE_LENGTH' || /-model-length$/.test(code)) return result(K.LENGTH, false);
  if (code === 'MODEL_RESPONSE_CONTRACT' || code === 'MODEL_RESPONSE_MISSING_CHOICES' || /-model-contract$/.test(code)) {
    return result(K.CONTRACT, false);
  }
  if (code === 'MODEL_RESPONSE_EMPTY' || /-model-empty$/.test(code)) return result(K.EMPTY, true);
  if (code === 'MODEL_RESPONSE_INVALID_JSON' || /-model-invalid-json$/.test(code)) return result(K.PARSE, true);

  if (/unauthorized|forbidden|invalid api.?key|incorrect api.?key/i.test(rawMessage)) return result(K.HTTP_CLIENT, false);
  if (/(?:^|-)(?:model-http-error|MODEL_HTTP_ERROR|MODEL_API_HTTP_ERROR)$/.test(code)
    || /-model-http-error$/i.test(rawMessage)) {
    return result(K.HTTP_ERROR, false);
  }
  if (/响应过大|response-too-large/i.test(rawMessage)) return result(K.TOO_LARGE, false);
  if (/-model-length$/i.test(rawMessage)) return result(K.LENGTH, false);
  if (/-model-contract$/i.test(rawMessage)) return result(K.CONTRACT, false);
  if (/-model-empty$/i.test(rawMessage)) return result(K.EMPTY, true);
  if (/-model-invalid-json$/i.test(rawMessage) || /无法解析的 JSON|Unexpected end|unexpected token|JSON/i.test(rawMessage)) {
    return result(K.PARSE, true);
  }
  // Message-only timeout/rate-limit fallbacks; HTTP status and typed codes already won.
  if (/超时|timeout|timed out/i.test(rawMessage)) return result(K.TIMEOUT, true);
  if (/429|rate.?limit|限流|too many requests|quota/i.test(rawMessage)) return result(K.RATE_LIMIT, true);

  if (NETWORK_CODES.has(code)
    || /模型请求失败|受控绑定 network 请求失败|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|EPIPE|socket hang up|fetch failed|network/i.test(rawMessage)) {
    return result(K.NETWORK, true);
  }
  return result(K.UNKNOWN, false);
}

export function isRetryableModelError(error, options = {}) {
  return classifyModelError(error, options).retryable;
}

export function isCancellationError(error, options = {}) {
  return classifyModelError(error, options).cancelled;
}

/** Exponential retry backoff (1s, 2s, ...) bounded by maxDelayMs. */
export function retryDelayMs(attempt, { baseDelayMs = 1000, maxDelayMs = 30000 } = {}) {
  const index = Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : 0;
  const base = Number.isFinite(baseDelayMs) && baseDelayMs >= 0 ? baseDelayMs : 1000;
  const cap = Number.isFinite(maxDelayMs) && maxDelayMs >= 0 ? maxDelayMs : 30000;
  return Math.min(cap, base * Math.pow(2, index));
}
