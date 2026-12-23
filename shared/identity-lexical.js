// Pure QQ / ChatKey lexical base shared by server (Node) and renderer (browser).
//
// Single lexical authority:
//   - QQ ids: 5–20 decimal digits, no leading zero, strict string input.
//   - ChatKey: `<private|group>:<qq-id>` or `<private|group>:<connTag>_<encoded-id>`.
//
// This module only defines shapes / parsing / serialization. It performs no
// permission checks, storage access, or numeric protocol conversion. Identity
// resolvers (e.g. src/identity/qq.js, src/identity/chat-key.js) wrap it.

export const CHAT_KINDS = Object.freeze(['private', 'group']);
export const CHAT_SHAPES = Object.freeze(['qq', 'connection', 'unknown']);

export const QQ_ID_MIN_LENGTH = 5;
export const QQ_ID_MAX_LENGTH = 20;
export const QQ_ID_PATTERN = /^[1-9]\d{4,19}$/;
export const CONN_TAG_PATTERN = /^[a-z][a-z0-9]{0,15}$/;

// Explicit legacy compatibility for existing prompt-binding/chatKey bindings
// that predate canonical 5-20 QQ id length (1-20 digits, no leading zero).
// Isolated here pending OWNER-01; new identity code must use isQqIdString/parseChatKey.
export const LEGACY_BINDING_CHAT_PATTERN = /^(?:private|group):[1-9]\d{0,19}$/;
export const LEGACY_BINDING_QQ_PATTERN = /^[1-9]\d{0,19}$/;
export function isLegacyBindingChatKey(value) {
  return typeof value === 'string' && LEGACY_BINDING_CHAT_PATTERN.test(value);
}
export function isLegacyBindingQqId(value) {
  return typeof value === 'string' && LEGACY_BINDING_QQ_PATTERN.test(value);
}

// Preserve the RegExp interface of exported legacy matchers while refusing
// implicit String() coercion: arrays/objects/numbers are never valid identity
// strings (callers may still pass an explicit string to .test/.exec).
class StringOnlyRegExp extends RegExp {
  test(value) {
    return typeof value === 'string' && super.test(value);
  }
  exec(value) {
    return typeof value === 'string' ? super.exec(value) : null;
  }
}
export function strictStringPattern(pattern) {
  if (!(pattern instanceof RegExp)) throw new TypeError('strictStringPattern expects a RegExp');
  return new StringOnlyRegExp(pattern.source, pattern.flags);
}

/** Strict canonical QQ-id string test (no coercion, no trimming). */
export function isQqIdString(value) {
  return typeof value === 'string' && QQ_ID_PATTERN.test(value);
}

/** Strict connection-tag string test (no coercion). */
export function isConnTag(text) {
  return typeof text === 'string' && CONN_TAG_PATTERN.test(text);
}

export function chatKeyError(code, message) {
  return Object.assign(new TypeError(message), { code });
}

/**
 * Parse a ChatKey. Never throws: unrecognized/invalid input returns
 * `{ ok:false, shape:'unknown' }`. Non-string input is rejected without
 * coercion (arrays/objects/numbers are never stringified into identity keys).
 *
 * @returns {{ok:boolean, kind:'private'|'group'|'', shape:'qq'|'connection'|'unknown',
 *   rawId:string, externalId:string, connTag:string|null, reason:string|null}}
 */
export function parseChatKey(chatKey) {
  const base = { ok: false, kind: '', shape: 'unknown', rawId: '', externalId: '', connTag: null, reason: null };
  if (typeof chatKey !== 'string') return { ...base, reason: 'NOT_A_STRING' };
  const match = /^(private|group):(.+)$/.exec(chatKey);
  if (!match) return { ...base, reason: 'NO_KIND_PREFIX' };
  const kind = match[1];
  const rawId = match[2];
  if (isQqIdString(rawId)) {
    return { ok: true, kind, shape: 'qq', rawId, externalId: rawId, connTag: null, reason: null };
  }
  const conn = /^([a-z][a-z0-9]{0,15})_(.+)$/.exec(rawId);
  if (!conn) return { ...base, kind, rawId, reason: 'UNRECOGNIZED_ID' };
  const connTag = conn[1];
  if (!isConnTag(connTag)) return { ...base, kind, rawId, reason: 'INVALID_CONN_TAG' };
  const encoded = conn[2];
  // Connection suffix is canonical makeChatKey output: percent-encoded, and a
  // raw ':' must never appear (the second ChatKey segment never contains ':').
  if (encoded.includes(':')) return { ...base, kind, rawId, reason: 'UNENCODED_COLON' };
  let externalId;
  try {
    externalId = decodeURIComponent(encoded);
  } catch {
    return { ...base, kind, rawId, connTag, reason: 'BAD_ENCODING' };
  }
  if (!externalId) return { ...base, kind, rawId, connTag, reason: 'EMPTY_ID' };
  if (encodeURIComponent(externalId) !== encoded) {
    return { ...base, kind, rawId, connTag, reason: 'NON_CANONICAL_ENCODING' };
  }
  return { ok: true, kind, shape: 'connection', rawId, externalId, connTag, reason: null };
}

/**
 * Construct a ChatKey. Strict inputs: `kind`/`externalId`/`connTag` must be
 * strings; arrays/objects/numbers are rejected instead of being coerced.
 *
 * @param {object} args
 * @param {'private'|'group'} args.kind
 * @param {string} args.externalId  QQ number (digits) or connection external ID
 * @param {string|null} [args.connTag] connection prefix; when provided,
 *   constructs a connection-level key, otherwise validates a QQ key.
 */
export function makeChatKey({ kind = 'private', externalId = '', connTag = null } = {}) {
  if (typeof kind !== 'string' || !CHAT_KINDS.includes(kind)) {
    throw chatKeyError('INVALID_CHAT_KIND', `未知会话类型：${typeof kind === 'string' ? kind : typeof kind}`);
  }
  if (typeof externalId !== 'string') {
    throw chatKeyError('INVALID_EXTERNAL_ID', '外部 ID 必须是字符串');
  }
  const id = externalId;
  if (!id) throw chatKeyError('INVALID_EXTERNAL_ID', '外部 ID 不能为空');
  if (connTag !== null && connTag !== undefined && typeof connTag !== 'string') {
    throw chatKeyError('INVALID_CONN_TAG', `非法连接前缀：${typeof connTag}`);
  }
  if (connTag) {
    if (!isConnTag(connTag)) throw chatKeyError('INVALID_CONN_TAG', `非法连接前缀：${connTag}`);
    return `${kind}:${connTag}_${encodeURIComponent(id)}`;
  }
  if (!isQqIdString(id)) throw chatKeyError('INVALID_QQ_ID', `不是合法 平台账号：${id}`);
  return `${kind}:${id}`;
}
