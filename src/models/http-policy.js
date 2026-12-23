// Shared narrow pure HTTP policy for model clients.
// Clients stay separate; this module only centralizes endpoint trust, auth header
// routing, bounded body reads and secret redaction (no config reads, no network).
import { redactSensitiveText } from '../../shared/redaction.js';

const fail = (code = 'PROVIDER_TEST_BINDING_REQUIRED') => {
  throw Object.assign(Error(code === 'PROVIDER_TEST_INVALID_INPUT'
    ? '测试端点或模型格式无效；不允许凭据、查询参数或片段出现在端点中'
    : '测试密钥未提供，且无法确认唯一的已保存端点凭据绑定；请提供测试密钥或保存正确的 Provider 绑定'), { code });
};

export function providerTestEndpointIdentity(value) {
  if (typeof value !== 'string') fail('PROVIDER_TEST_INVALID_INPUT');
  const raw = value.trim();
  if (!/^https?:\/\//i.test(raw) || /[\\\s?#\x00-\x1f\x7f]/.test(raw)) fail('PROVIDER_TEST_INVALID_INPUT');
  let url;
  try { url = new URL(raw); } catch { fail('PROVIDER_TEST_INVALID_INPUT'); }
  if (url.username || url.password || /^https?:\/\/[^/]*@/i.test(raw)) fail('PROVIDER_TEST_INVALID_INPUT');
  // URL canonicalizes scheme/host/default port and dot segments; retain the full
  // path (including case/encoding). Match the existing client's trailing slash rule.
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}
/**
 * The repo's single trusted-transport rule for saved endpoints: HTTPS, or a
 * loopback host. Shared by the M3 binding preview and any outbound adapter that
 * must reuse the same policy instead of inventing its own list.
 * @param {string} identity - a normalized endpoint identity (see providerTestEndpointIdentity).
 * @returns {boolean} whether the transport is admitted.
 */
export function isTrustedTransport(identity) {
  try {
    const url = new URL(identity);
    return url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export const MODEL_RESPONSE_LIMITS = Object.freeze({
  structured: 65536,
  notification: 32768,
  providerProbe: 1024 * 1024,
  visionProbe: 1024 * 1024,
  modelList: 2 * 1024 * 1024,
  subtitleSummary: 1024 * 1024,
  priceFeed: 1024 * 1024,
  chat: 8 * 1024 * 1024
});

/**
 * Validate model endpoint format + trusted transport (HTTPS or loopback HTTP).
 * Returns { ok:true, identity, url } or { ok:false, reason:'invalid'|'untrusted' }.
 * Never echoes raw URLs or credentials.
 */
export function modelEndpointPolicy(raw, { requireTrusted = true, maxLength = 2048 } = {}) {
  if (typeof raw !== 'string' || raw.length > maxLength) return { ok: false, reason: 'invalid' };
  let identity;
  try { identity = providerTestEndpointIdentity(raw); } catch { return { ok: false, reason: 'invalid' }; }
  if (requireTrusted && !isTrustedTransport(identity)) return { ok: false, reason: 'untrusted' };
  let url;
  try { url = new URL(identity); } catch { return { ok: false, reason: 'invalid' }; }
  return { ok: true, identity, url };
}

export function isOpenCodeEndpoint(baseUrl = '', model = '') {
  return /opencode\.ai/i.test(String(baseUrl || '')) || /^opencode-go\//i.test(String(model || ''));
}

/**
 * Shared auth header construction. Caller supplies its client-specific session/UA
 * values; routing detection itself is single-sourced here.
 */
export function buildModelAuthHeaders(apiKey, { baseUrl = '', model = '', opencodeSession = '', userAgent = '', extra = {} } = {}) {
  const headers = { ...(extra || {}) };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (isOpenCodeEndpoint(baseUrl, model)) {
    if (opencodeSession) headers['x-opencode-session'] = String(opencodeSession);
    if (userAgent) headers['user-agent'] = String(userAgent);
  }
  return headers;
}

/** Redact known secrets and common token shapes via shared/redaction.js; always bounded. */
export function redactSecrets(value, secrets = [], { maxLength = 300, placeholder = '***' } = {}) {
  return redactSensitiveText(value, { secrets, maxLength, placeholder });
}

function tooLarge(maxBytes) {
  return Object.assign(new Error('model-response-too-large'), { code: 'MODEL_RESPONSE_TOO_LARGE', maxBytes });
}

/**
 * Read a Response-like body with a hard byte cap (streaming when possible,
 * falling back to text() for lightweight test transports).
 * `errorFactory(kind, detail)` lets each client keep its own stable error shape.
 */
export async function readResponseBytesBounded(response, maxBytes, { errorFactory = null } = {}) {
  const limit = Math.max(1, Number(maxBytes) || 1);
  const fail = (kind, detail = {}) => {
    if (typeof errorFactory === 'function') return errorFactory(kind, detail);
    if (kind === 'too_large') return tooLarge(limit);
    const error = new Error(kind);
    error.code = String(kind).toUpperCase();
    return error;
  };
  if (!response) throw fail('empty-response');
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel?.().catch?.(() => {});
    throw fail('too_large', { maxBytes: limit, declared });
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = value instanceof Uint8Array ? value : Buffer.from(value);
        size += bytes.byteLength;
        if (size > limit) throw fail('too_large', { maxBytes: limit, receivedBytes: size });
        chunks.push(Buffer.from(bytes));
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, size);
  }
  if (typeof response.text === 'function') {
    let text;
    try { text = await response.text(); } catch (error) {
      if (error && typeof error === 'object' && /too large|TOO_LARGE/i.test(`${error.code || ''} ${error.message || ''}`)) {
        throw fail('too_large', { maxBytes: limit });
      }
      throw error;
    }
    const buffer = Buffer.from(String(text ?? ''), 'utf8');
    if (buffer.length > limit) throw fail('too_large', { maxBytes: limit, receivedBytes: buffer.length });
    return buffer;
  }
  throw fail('empty-response');
}

export async function readResponseTextBounded(response, maxBytes, options = {}) {
  return (await readResponseBytesBounded(response, maxBytes, options)).toString('utf8');
}

export async function readResponseJsonBounded(response, maxBytes, options = {}) {
  const limit = Math.max(1, Number(maxBytes) || 1);
  const hasBodyReader = Boolean(response?.body && typeof response.body.getReader === 'function');
  const hasText = typeof response?.text === 'function';
  if (!hasBodyReader && !hasText && typeof response?.json === 'function') {
    let data;
    try { data = await response.json(); } catch (error) { throw error; }
    let bytes;
    try { bytes = Buffer.byteLength(JSON.stringify(data) ?? ''); } catch { bytes = 0; }
    if (bytes > limit) {
      const error = Object.assign(new Error('model-response-too-large'), { code: 'MODEL_RESPONSE_TOO_LARGE', maxBytes: limit });
      if (typeof options.errorFactory === 'function') throw options.errorFactory('too_large', { maxBytes: limit, receivedBytes: bytes });
      throw error;
    }
    return data;
  }
  const buffer = await readResponseBytesBounded(response, maxBytes, options);
  return JSON.parse(buffer.toString('utf8'));
}
