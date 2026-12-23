// Independently callable single-attempt model transport/protocol executor.
// No configuration reads, no global credentials and no retry loop: callers pass
// endpoint, credential/auth context, body and transport explicitly. Endpoint
// trust, auth headers, bounded reads and redaction reuse the shared HTTP policy.
import {
  MODEL_RESPONSE_LIMITS, buildModelAuthHeaders, modelEndpointPolicy, readResponseBytesBounded
} from './http-policy.js';
import {
  MODEL_ERROR_KINDS as K, createModelError, redactModelErrorText
} from './model-errors.js';

export const DEFAULT_CHAT_PATH = '/chat/completions';

const RESERVED_AUTH_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'x-auth-token', 'cookie'
]);
const CREDENTIAL_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'x-auth-token', 'cookie'
]);

function normalizeSecrets(secrets) {
  const out = [];
  for (const item of Array.isArray(secrets) ? secrets : [secrets]) {
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out;
}

function mergeSecrets(...groups) {
  const out = [];
  for (const group of groups) out.push(...normalizeSecrets(group));
  return [...new Set(out)];
}

function attachStatus(error, status) {
  if (!error || typeof error !== 'object' || !Number.isInteger(status)) return;
  try {
    if (error.status === undefined) error.status = status;
    if (error.httpStatus === undefined) error.httpStatus = status;
  } catch { /* frozen/foreign error object */ }
}

function safePreview(text, secrets, limit) {
  const raw = String(text ?? '');
  const list = normalizeSecrets(secrets);
  const maxSecret = Math.max(0, ...list.filter(value => value.length >= 6).map(value => value.length));
  const region = raw.slice(0, limit + maxSecret).replace(/\s+/g, ' ').trim();
  return redactModelErrorText(region, { secrets: list, maxLength: limit });
}

function abortError() {
  return createModelError('aborted', { code: 'MODEL_CANCELLED', kind: K.CANCELLED, cancelled: true });
}

function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

/**
 * Validate an explicit base URL with the shared trusted-transport policy and
 * append the protocol path. Never returns or echoes credentials.
 * @returns {{ok:true,url:URL}|{ok:false,reason:'invalid'|'untrusted'}}
 */
export function resolveTrustedModelEndpoint(baseUrl, path = DEFAULT_CHAT_PATH) {
  const policy = modelEndpointPolicy(baseUrl, { requireTrusted: true });
  if (!policy.ok) return { ok: false, reason: policy.reason };
  if (path !== undefined && path !== null && path !== '') {
    if (typeof path !== 'string' || !path.startsWith('/') || /[\s?#\u0000-\u001f\u007f]/.test(path)) {
      return { ok: false, reason: 'invalid' };
    }
    policy.url.pathname = `${stripTrailingSlashes(policy.url.pathname)}${path}`;
  }
  return { ok: true, url: policy.url };
}

function normalizeHeaders(input, { allowCredentialHeaders = false } = {}) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw createModelError('model-request-headers-invalid', { code: 'MODEL_REQUEST_HEADERS_INVALID', kind: K.CONFIGURATION });
  }
  const out = {};
  for (const [rawName, rawValue] of Object.entries(input)) {
    if (rawValue === undefined || rawValue === null) continue;
    const name = String(rawName).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
      throw createModelError('model-request-header-invalid', { code: 'MODEL_REQUEST_HEADERS_INVALID', kind: K.CONFIGURATION });
    }
    const value = String(rawValue);
    if (/[\r\n\u0000]/.test(value)) {
      throw createModelError('model-request-header-invalid', { code: 'MODEL_REQUEST_HEADERS_INVALID', kind: K.CONFIGURATION });
    }
    const lower = name.toLowerCase();
    if (!allowCredentialHeaders && RESERVED_AUTH_HEADERS.has(lower)) {
      throw createModelError('model-auth-header-reserved', { code: 'MODEL_AUTH_HEADER_RESERVED', kind: K.CONFIGURATION });
    }
    out[lower] = value;
  }
  return out;
}

function optionApiKey(options) {
  const auth = options?.auth;
  if (auth && typeof auth === 'object' && auth.apiKey !== undefined) return auth.apiKey;
  return options?.apiKey;
}

function buildRequestHeaders({ apiKey, endpointBase, model, auth, headers, secrets }) {
  const extra = normalizeHeaders(headers);
  let out;
  if (typeof auth === 'function') {
    let produced;
    try { produced = auth({ baseUrl: endpointBase, model, apiKey }); }
    catch (error) {
      const detail = safePreview(error?.message ?? error, secrets, 300);
      throw createModelError(`模型请求认证头失败：${detail}`, {
        code: 'MODEL_AUTH_STRATEGY_FAILED', kind: K.CONFIGURATION, secrets
      });
    }
    out = { ...extra, ...normalizeHeaders(produced, { allowCredentialHeaders: true }) };
  } else {
    const context = auth && typeof auth === 'object' ? auth : {};
    const key = context.apiKey !== undefined ? context.apiKey : apiKey;
    out = buildModelAuthHeaders(key, {
      baseUrl: endpointBase,
      model,
      opencodeSession: context.opencodeSession ?? '',
      userAgent: context.userAgent ?? '',
      extra
    });
    out = normalizeHeaders(out, { allowCredentialHeaders: true });
  }
  if (!Object.hasOwn(out, 'content-type')) out['content-type'] = 'application/json';
  return out;
}

function headerSecretList(headers, apiKey) {
  const list = [];
  if (typeof apiKey === 'string' && apiKey) list.push(apiKey);
  for (const [name, value] of Object.entries(headers || {})) {
    if (!CREDENTIAL_HEADERS.has(name) || typeof value !== 'string') continue;
    const token = value.replace(/^Bearer\s+/i, '').trim();
    if (token) list.push(token);
    if (value) list.push(value);
  }
  return list;
}

function normalizeDuration(value, name) {
  if (value === undefined || value === null || value === '') return 0;
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) {
    throw createModelError(`${name}-invalid`, { code: 'MODEL_TIMEOUT_INVALID', kind: K.CONFIGURATION });
  }
  if (ms <= 0) return 0;
  return Math.min(Math.floor(ms), 2147483647);
}

function wrapNetworkError(error, secrets) {
  const detail = error?.cause?.message ?? error?.message ?? error;
  const message = `模型请求失败：${redactModelErrorText(detail, { secrets, maxLength: 300 })}`;
  let code = 'MODEL_NETWORK_ERROR';
  if (typeof error?.code === 'string' && /^[A-Za-z][A-Za-z0-9_-]{1,40}$/.test(error.code)
    && !secrets.some(secret => secret.length >= 6 && error.code.includes(secret))) {
    code = error.code;
  }
  return createModelError(message, { code, kind: K.NETWORK, secrets, maxLength: 600 });
}

async function cancelResponseBody(response) {
  try {
    const pending = response?.body?.cancel?.();
    if (pending && typeof pending.catch === 'function') await pending.catch(() => {});
  } catch { /* best effort */ }
}

/**
 * Execute one explicit HTTP attempt (no retry/fallback/degrade policy).
 * Returns { ok, status, text, bodyRead, contentType, responseBytes } for any
 * received HTTP response; throws classified errors for configuration, endpoint
 * policy, cancellation, timeout, network and oversized-response failures.
 */
export async function executeModelRequest(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const callerSignal = opts.signal ?? null;
  if (callerSignal?.aborted) throw callerSignal.reason ?? abortError();

  const endpoint = opts.endpoint ?? opts.baseUrl ?? opts.url;
  const requestedModel = typeof opts.model === 'string' ? opts.model.trim() : '';
  const bodyModel = opts.body && typeof opts.body === 'object' && !Array.isArray(opts.body)
    && typeof opts.body.model === 'string' ? opts.body.model.trim() : '';
  const model = requestedModel || bodyModel;
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw createModelError('model-endpoint-not-configured', { code: 'MODEL_ENDPOINT_INVALID', kind: K.CONFIGURATION });
  }
  if (!model) {
    throw createModelError('model-not-configured', { code: 'MODEL_NOT_CONFIGURED', kind: K.CONFIGURATION });
  }

  const resolved = resolveTrustedModelEndpoint(endpoint, opts.path === undefined ? DEFAULT_CHAT_PATH : opts.path);
  if (!resolved.ok) {
    throw createModelError('端点地址无效或不受信任（仅支持 HTTPS 或本机回环 HTTP）', {
      code: resolved.reason === 'untrusted' ? 'MODEL_ENDPOINT_UNTRUSTED' : 'MODEL_ENDPOINT_INVALID',
      kind: K.CONFIGURATION
    });
  }
  const url = resolved.url.toString();

  let serialized;
  if (typeof opts.body === 'string') {
    serialized = opts.body;
  } else {
    try { serialized = JSON.stringify(opts.body); }
    catch { throw createModelError('model-request-body-invalid', { code: 'MODEL_REQUEST_BODY_INVALID', kind: K.CONFIGURATION }); }
    if (typeof serialized !== 'string') {
      throw createModelError('model-request-body-invalid', { code: 'MODEL_REQUEST_BODY_INVALID', kind: K.CONFIGURATION });
    }
  }

  const apiKey = optionApiKey(opts);
  const baseSecrets = mergeSecrets(opts.secrets, apiKey);
  const headers = buildRequestHeaders({
    apiKey, endpointBase: endpoint, model, auth: opts.auth, headers: opts.headers, secrets: baseSecrets
  });
  const secrets = mergeSecrets(baseSecrets, headerSecretList(headers, apiKey));

  const transport = typeof opts.transport === 'function' ? opts.transport
    : typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  if (typeof transport !== 'function') {
    throw createModelError('model-transport-invalid', { code: 'MODEL_TRANSPORT_INVALID', kind: K.CONFIGURATION });
  }

  const maxResponseBytes = Number.isFinite(Number(opts.maxResponseBytes)) && Number(opts.maxResponseBytes) > 0
    ? Math.floor(Number(opts.maxResponseBytes)) : MODEL_RESPONSE_LIMITS.chat;
  const totalTimeoutMs = normalizeDuration(opts.timeoutMs, 'timeoutMs');
  const responseTimeouts = opts.responseTimeouts && typeof opts.responseTimeouts === 'object' ? opts.responseTimeouts : {};
  const headersTimeoutMs = normalizeDuration(responseTimeouts.headersMs, 'responseTimeouts.headersMs');
  const bodyTimeoutMs = normalizeDuration(responseTimeouts.bodyMs, 'responseTimeouts.bodyMs');
  const readErrorBody = opts.readErrorBody !== false;
  const notify = (phase, info = {}) => { try { opts.onRequestPhase?.(phase, info); } catch { /* optional observation */ } };

  let controller = null;
  let totalTimer = null;
  let headersTimer = null;
  let bodyTimer = null;
  const clearHeadersTimer = () => { if (headersTimer) { clearTimeout(headersTimer); headersTimer = null; } };
  const clearBodyTimer = () => { if (bodyTimer) { clearTimeout(bodyTimer); bodyTimer = null; } };
  const abortWithTimeout = (kind, ms) => {
    if (!controller || controller.signal.aborted) return;
    const message = kind === 'total' ? `模型请求超时（${ms}ms）`
      : `模型${kind === 'response-headers' ? '响应头' : '响应正文'}超时（${ms}ms）`;
    controller.abort(createModelError(message, {
      code: kind === 'total' ? 'MODEL_REQUEST_TIMEOUT' : 'MODEL_RESPONSE_TIMEOUT',
      kind: K.TIMEOUT, timeoutKind: kind
    }));
  };
  const onCallerAbort = () => {
    if (controller && !controller.signal.aborted) controller.abort(callerSignal?.reason ?? abortError());
  };
  const throwIfAborted = (statusForTimeout = null) => {
    if (callerSignal?.aborted) throw callerSignal.reason ?? abortError();
    if (controller?.signal.aborted) {
      const reason = controller.signal.reason ?? abortError();
      if (statusForTimeout !== null) attachStatus(reason, statusForTimeout);
      throw reason;
    }
  };

  try {
    if (totalTimeoutMs > 0 || headersTimeoutMs > 0 || bodyTimeoutMs > 0) {
      controller = new AbortController();
      if (callerSignal) callerSignal.addEventListener?.('abort', onCallerAbort, { once: true });
      if (totalTimeoutMs > 0) {
        totalTimer = setTimeout(() => abortWithTimeout('total', totalTimeoutMs), totalTimeoutMs);
      }
    }
    const fetchSignal = controller ? controller.signal : (callerSignal ?? undefined);
    throwIfAborted();

    notify('fetch-started');
    throwIfAborted();
    if (headersTimeoutMs > 0) {
      headersTimer = setTimeout(() => abortWithTimeout('response-headers', headersTimeoutMs), headersTimeoutMs);
    }
    let response;
    try {
      response = await transport(url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: serialized,
        signal: fetchSignal
      });
    } catch (error) {
      if (callerSignal?.aborted) throw callerSignal.reason ?? abortError();
      if (controller?.signal.aborted) throw controller.signal.reason ?? abortError();
      if (error?.code === 'PRIVACY_CHANGED' || error?.code === 'CHAT_INPUT_BUDGET_EXCEEDED'
        || error?.code === 'MANAGED_CHAT_UNAVAILABLE' || error?.bindingSendOutcomeUnknown) throw error;
      throw wrapNetworkError(error, secrets);
    }
    clearHeadersTimer();
    throwIfAborted();

    const status = Number.isInteger(response?.status) ? response.status : 0;
    const ok = typeof response?.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
    let contentType = '';
    try {
      const header = response?.headers?.get?.('content-type');
      if (typeof header === 'string') contentType = header.slice(0, 200);
    } catch { /* optional response metadata */ }
    notify('headers-received', { httpStatus: status });
    try { opts.onResponseHeaders?.(response?.headers ?? null); } catch { /* optional observation */ }
    throwIfAborted(status);

    if (!ok && !readErrorBody) {
      await cancelResponseBody(response);
      return { ok: false, status, text: '', bodyRead: false, contentType, responseBytes: 0 };
    }

    let text = '';
    let bodyRead = true;
    let responseBytes = 0;
    if (bodyTimeoutMs > 0) {
      bodyTimer = setTimeout(() => abortWithTimeout('response-body', bodyTimeoutMs), bodyTimeoutMs);
    }
    try {
      let buffer;
      try {
        buffer = await readResponseBytesBounded(response, maxResponseBytes);
      } catch (error) {
        if (callerSignal?.aborted) throw callerSignal.reason ?? abortError();
        if (controller?.signal.aborted) {
          const reason = controller.signal.reason ?? abortError();
          attachStatus(reason, status);
          throw reason;
        }
        if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') {
          attachStatus(error, status);
          throw error;
        }
        bodyRead = false;
        text = '';
        responseBytes = 0;
        notify('body-failed', { httpStatus: status });
      }
      if (bodyRead) {
        text = buffer.toString('utf8');
        responseBytes = buffer.length;
        notify('body-completed', { httpStatus: status });
      }
    } finally {
      clearBodyTimer();
    }
    throwIfAborted(status);
    return { ok, status, text, bodyRead, contentType, responseBytes };
  } finally {
    if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
    clearHeadersTimer();
    clearBodyTimer();
    callerSignal?.removeEventListener?.('abort', onCallerAbort);
  }
}

/**
 * Parse a Chat Completions JSON envelope. Payload text is bounded by the caller
 * and never included raw in errors; a redacted preview is kept for diagnosis.
 */
export function parseChatCompletionText(text, { contentType = '', secrets = [], fallbackModel = '', requireChoice = true, status = 200 } = {}) {
  const rawText = typeof text === 'string' ? text : String(text ?? '');
  const safeContentType = typeof contentType === 'string' ? contentType.slice(0, 200) : '';
  const secretList = normalizeSecrets(secrets);
  const responseStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200;
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    const preview = safePreview(rawText, secretList, 200);
    const looksLikeHtml = /^\s*</.test(rawText);
    const hint = !rawText.trim()
      ? '响应体为空（网关可能提前断流）'
      : looksLikeHtml
        ? '响应是 HTML 而非 JSON（可能是网关错误页/鉴权页）'
        : '响应不是合法 JSON（可能被截断）';
    const error = createModelError(
      `模型 API 返回了无法解析的 JSON：${hint}。content-type=${safeContentType || '未知'}，长度=${rawText.length}，内容预览：${preview || '（空）'}`,
      { code: 'MODEL_RESPONSE_INVALID_JSON', kind: K.PARSE, status: responseStatus, secrets: secretList, maxLength: 600 }
    );
    error.contentType = safeContentType;
    error.responseLength = rawText.length;
    error.preview = preview;
    throw error;
  }
  const choice = data?.choices?.[0] ?? null;
  if (!choice && requireChoice) {
    const preview = safePreview(rawText, secretList, 300);
    throw createModelError(`模型 API 响应缺少 choices：${preview}`, {
      code: 'MODEL_RESPONSE_MISSING_CHOICES', kind: K.CONTRACT, status: responseStatus, secrets: secretList, maxLength: 600
    });
  }
  return {
    message: choice?.message ?? {},
    finishReason: choice?.finish_reason ?? null,
    usage: data?.usage ?? null,
    model: data?.model ?? fallbackModel,
    raw: data,
    choice
  };
}

/** Parse the JSON object embedded in a structured Chat message content string. */
export function parseJsonContent(content) {
  try {
    return JSON.parse(content);
  } catch {
    throw createModelError('model-response-invalid-json', { code: 'MODEL_RESPONSE_INVALID_JSON', kind: K.PARSE });
  }
}

/**
 * Validate the structured-output response contract on a parsed choice and
 * return its parsed JSON content (length/contract/invalid-json failures are typed).
 */
export function parseStructuredJsonChoice(choice) {
  if (choice?.finish_reason === 'length') {
    throw createModelError('model-response-length', { code: 'MODEL_RESPONSE_LENGTH', kind: K.LENGTH });
  }
  if (choice?.finish_reason !== 'stop' || choice.message?.tool_calls || typeof choice.message?.content !== 'string') {
    throw createModelError('model-response-contract', { code: 'MODEL_RESPONSE_CONTRACT', kind: K.CONTRACT });
  }
  return parseJsonContent(choice.message.content);
}

/**
 * Single-attempt Chat Completions helper over an explicit endpoint/transport.
 * HTTP, network, timeout, parse and contract failures carry classified codes;
 * caller cancellation preserves the original signal reason.
 */
export async function executeChatCompletion(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const secrets = mergeSecrets(opts.secrets, optionApiKey(opts));
  const result = await executeModelRequest(opts);
  if (!result.ok) {
    const preview = safePreview(result.text, secrets, 500);
    const kind = result.status === 429 ? K.RATE_LIMIT : result.status === 408 ? K.TIMEOUT
      : result.status >= 500 ? K.HTTP_SERVER : K.HTTP_CLIENT;
    throw createModelError(`模型 API HTTP ${result.status}${preview ? `：${preview}` : ''}`, {
      code: 'MODEL_HTTP_ERROR', kind, status: result.status, secrets, maxLength: 600
    });
  }
  const parsed = parseChatCompletionText(result.text, {
    contentType: result.contentType,
    secrets,
    fallbackModel: typeof opts.model === 'string' ? opts.model : '',
    status: result.status
  });
  return { ...parsed, status: result.status, responseBytes: result.responseBytes };
}

/** Wait for retry backoff, rejecting immediately with the caller's abort reason. */
export function waitForRetryDelay(delayMs, signal = null) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
  const ms = Number.isFinite(Number(delayMs)) && Number(delayMs) > 0 ? Number(delayMs) : 0;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}
