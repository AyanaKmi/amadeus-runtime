// QQ identity resolver: single runtime authority for ordinary QQ / Owner ids.
//
// Canonical form is a 5–20 digit string with no leading zero. Strings are
// trimmed; numbers are accepted only when they are positive safe integers
// (unless explicitly disabled). Arrays, objects, booleans, symbols, functions,
// NaN/Infinity/floats and unsafe integers are rejected without coercion.
//
// Protocol conversion lives at the adapter boundary via toProtocolQQNumber,
// which fails closed with code QQ_ID_UNSAFE_FOR_PROTOCOL instead of silently
// losing precision through Number().
import { QQ_ID_PATTERN, isQqIdString, parseChatKey } from '../../shared/identity-lexical.js';

export { QQ_ID_PATTERN, isQqIdString };

function resolveQQIdInternal(value, allowSafeNumber) {
  if (typeof value === 'string') {
    const text = value.trim();
    return isQqIdString(text) ? text : '';
  }
  if (allowSafeNumber && typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return '';
    const text = String(value);
    return isQqIdString(text) ? text : '';
  }
  return '';
}

/**
 * Normalize a raw QQ value into its canonical string, or '' when invalid.
 * @param {unknown} value
 * @param {{allowSafeNumber?: boolean}} [options]
 */
export function resolveQQId(value, { allowSafeNumber = true } = {}) {
  return resolveQQIdInternal(value, allowSafeNumber === true);
}

export function isQQId(value, options = undefined) {
  return resolveQQId(value, options) !== '';
}

/**
 * Canonical QQ number of a private QQ ChatKey (`private:<QQ>`), or '' when the
 * key is not a canonical QQ private chat (connection keys, groups, invalid).
 */
export function qqPrivateChatId(chatKey) {
  const parsed = parseChatKey(chatKey);
  return parsed.ok && parsed.shape === 'qq' && parsed.kind === 'private' ? parsed.externalId : '';
}

/**
 * True only when chatKey is a private QQ chat with the same canonical QQ as
 * senderId. Group chats, connection-scoped platforms, other users and
 * invalid sender IDs all return false.
 */
export function isOwnQqPrivateChat(chatKey, senderId) {
  const qq = resolveQQId(senderId);
  if (!qq) return false;
  return qqPrivateChatId(chatKey) === qq;
}

/**
 * Explicit legacy compatibility for historical 1-4 digit test/synthetic IDs
 * (e.g. private:804, send_poke target 114) that existing product tests and
 * fixtures use. Not part of the canonical 5-20 digit identity space; isolated
 * here pending Owner decision to tighten acceptance. Returns canonical string
 * digits or '' — never rounds, never accepts leading zeros.
 */
export function resolveLegacyShortQQId(value) {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value > 0 && value < 10000) return String(value);
    return '';
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^[1-9]\d{0,3}$/.test(text)) return text;
  }
  return '';
}

/**
 * Centralized legacy short ChatKey compatibility (1-4 digits, no leading zero)
 * used only by explicit protocol compat callers. Returns { kind, id } or null.
 * Not part of canonical ChatKey identity space (parseChatKey rejects these).
 */
export function resolveLegacyShortChatTarget(chatKey) {
  if (typeof chatKey !== 'string') return null;
  const colon = chatKey.indexOf(':');
  if (colon <= 0 || chatKey.indexOf(':', colon + 1) !== -1) return null;
  const kind = chatKey.slice(0, colon);
  if (kind !== 'private' && kind !== 'group') return null;
  const raw = chatKey.slice(colon + 1);
  const id = resolveLegacyShortQQId(raw);
  return id && id === raw ? { kind, id } : null;
}

export const LEGACY_PROTOCOL_QQ_COMPAT_POLICY = Object.freeze({
  name: 'legacy-protocol-qq-compat',
  allowLegacyShort: true,
});

/**
 * Convert a QQ / group id into the JSON integer required by the messaging
 * protocol adapter. Canonical 5-20 digit IDs are converted only when exact in
 * Number.MAX_SAFE_INTEGER (for example 1234567890123456 is safe and exact,
 * while 9007199254740991 is the max safe integer and 9007199254740992+ is
 * rejected; never silently rounded or formatted scientifically). Legacy 1-4
 * digit test IDs are accepted only when the caller explicitly opts into the
 * named compatibility policy. Throws typed error QQ_ID_UNSAFE_FOR_PROTOCOL
 * otherwise; no transport call may proceed on failure.
 */
export function toProtocolQQNumber(id, { allowLegacyShort = false } = {}) {
  const canonical = resolveQQId(id, { allowSafeNumber: true })
    || (allowLegacyShort === true ? resolveLegacyShortQQId(id) : '');
  if (!canonical) {
    throw Object.assign(new TypeError(`QQ ID 不合法，无法转换为协议整数：${String(id)}`), {
      code: 'QQ_ID_UNSAFE_FOR_PROTOCOL',
      field: 'qqId',
      reason: 'invalid-id',
      protocol: 'qq-adapter-integer-v11',
    });
  }
  const number = Number(canonical);
  const canonicalNumberText = String(number);
  if (!Number.isSafeInteger(number) || number <= 0 || canonicalNumberText !== canonical) {
    throw Object.assign(new RangeError(`QQ ID 超出协议安全整数范围，协议不支持该整数：${canonical}`), {
      code: 'QQ_ID_UNSAFE_FOR_PROTOCOL',
      field: 'qqId',
      reason: 'unsafe-integer',
      canonicalId: canonical,
      maxSafeInteger: Number.MAX_SAFE_INTEGER,
      protocol: 'qq-adapter-integer-v11',
    });
  }
  return number;
}
