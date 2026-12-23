// Local Channel identity helpers (public adapter, no real messaging platform).
//
// The local channel uses a synthetic user/session identity and the canonical
// connection ChatKey shape (`<kind>:<connTag>_<encoded-id>`) shared with the
// platform-neutral identity contracts. It never talks to a real account or
// protocol endpoint.
import { makeChatKey, parseChatKey } from '../identity/chat-key.js';

export const LOCAL_PLATFORM = 'local';
export const LOCAL_DEFAULT_USER_ID = 'local-user';
export const LOCAL_DEFAULT_USER_NAME = 'Local User';
export const LOCAL_CHAT_KIND = 'private';
export const LOCAL_CONN_TAG = 'local';

const SAFE_ID_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

function identityError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

export function isValidLocalId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

export function localChatKey(userId = LOCAL_DEFAULT_USER_ID) {
  if (!isValidLocalId(userId)) {
    throw identityError('LOCAL_CHANNEL_INVALID_ID');
  }
  return makeChatKey({ kind: LOCAL_CHAT_KIND, externalId: userId, connTag: LOCAL_CONN_TAG });
}

export function isLocalChatKey(chatKey) {
  const parsed = parseChatKey(chatKey);
  return parsed.ok && parsed.shape === 'connection' && parsed.kind === LOCAL_CHAT_KIND
    && parsed.connTag === LOCAL_CONN_TAG && isValidLocalId(parsed.externalId);
}

export function localUserIdOf(chatKey) {
  const parsed = parseChatKey(chatKey);
  return isLocalChatKey(chatKey) ? parsed.externalId : '';
}

/**
 * Single local synthetic identity resolver shared by channel ingress and sender
 * scoping. Never coerces/trims/reinterprets an explicitly supplied userId or
 * chatKey into a different subject.
 *
 * @param {{ userId?: string, chatKey?: string }} [input]
 * @returns {Readonly<{ userId: string, userName: string, chatKey: string }>}
 */
export function resolveLocalIdentity(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw identityError('LOCAL_CHANNEL_INVALID_INPUT');
  }
  const hasUserId = input.userId !== undefined;
  const hasChatKey = input.chatKey !== undefined;

  if (hasUserId) {
    if (!isValidLocalId(input.userId)) throw identityError('LOCAL_CHANNEL_INVALID_ID');
    const chatKey = localChatKey(input.userId);
    if (hasChatKey) {
      if (!isLocalChatKey(input.chatKey)) throw identityError('LOCAL_CHANNEL_INVALID_CHAT_KEY');
      if (input.chatKey !== chatKey) {
        throw identityError('LOCAL_CHANNEL_IDENTITY_MISMATCH', 'LOCAL_CHANNEL_IDENTITY_MISMATCH:userId/chatKey');
      }
    }
    return Object.freeze({ userId: input.userId, userName: LOCAL_DEFAULT_USER_NAME, chatKey });
  }

  if (hasChatKey) {
    if (!isLocalChatKey(input.chatKey)) throw identityError('LOCAL_CHANNEL_INVALID_CHAT_KEY');
    const userId = localUserIdOf(input.chatKey);
    if (!isValidLocalId(userId)) throw identityError('LOCAL_CHANNEL_INVALID_ID');
    return Object.freeze({ userId, userName: LOCAL_DEFAULT_USER_NAME, chatKey: input.chatKey });
  }

  const userId = LOCAL_DEFAULT_USER_ID;
  return Object.freeze({ userId, userName: LOCAL_DEFAULT_USER_NAME, chatKey: localChatKey(userId) });
}
