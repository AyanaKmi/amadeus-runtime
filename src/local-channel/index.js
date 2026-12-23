// Local Channel (minimal platform-neutral ingress/outbound adapter).
//
// Scope:
// - synthetic user identity (`local-user`);
// - local message intake producing the normalized chat entry shape;
// - local text delivery receipts (explicitly marked local);
// - cancel/closed errors.
// It does not implement LocalChannel/ExternalProtocol or any remote protocol and never opens a
// network socket.
import {
  LOCAL_PLATFORM,
  LOCAL_DEFAULT_USER_NAME,
  isValidLocalId,
  resolveLocalIdentity
} from './identity.js';
import { createLocalSender } from './sender.js';

const MAX_INPUT_CHARS = 32_000;
const DEFAULT_SYNTHETIC_IDENTITY = resolveLocalIdentity();

function localError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {{
 *   now?: () => number,
 *   onMessage?: (chatKey: string, entry: object) => void|Promise<void>,
 *   sender?: object,
 *   maxHistory?: number,
 *   userId?: string,
 *   chatKey?: string
 * }} [options]
 */
export function createLocalChannel(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxHistory = Number.isSafeInteger(options.maxHistory) && options.maxHistory > 0
    ? options.maxHistory
    : 1000;
  const onMessage = typeof options.onMessage === 'function' ? options.onMessage : null;
  const inbox = [];
  let boundIdentity = (options.userId !== undefined || options.chatKey !== undefined)
    ? resolveLocalIdentity({ userId: options.userId, chatKey: options.chatKey })
    : null;
  let messageSequence = 0;
  let closed = false;
  const detachByChat = new Map();

  function bindIdentity(identity) {
    if (!boundIdentity) {
      boundIdentity = identity;
      return boundIdentity;
    }
    if (boundIdentity.userId !== identity.userId || boundIdentity.chatKey !== identity.chatKey) {
      throw localError('LOCAL_CHANNEL_IDENTITY_MISMATCH', 'LOCAL_CHANNEL_IDENTITY_MISMATCH:channel identity scope');
    }
    return boundIdentity;
  }

  function bindChatKey(chatKey) {
    return bindIdentity(resolveLocalIdentity({ chatKey }));
  }

  const sender = options.sender ?? createLocalSender({
    now,
    maxHistory,
    authorizeTarget: (chatKey) => { bindChatKey(chatKey); }
  });

  function assertOpen() {
    if (closed) throw localError('LOCAL_CHANNEL_CLOSED');
  }

  function normalizeInput(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw localError('LOCAL_CHANNEL_INVALID_INPUT');
    }
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw localError('LOCAL_CHANNEL_EMPTY_MESSAGE');
    if (text.length > MAX_INPUT_CHARS) throw localError('LOCAL_CHANNEL_MESSAGE_TOO_LARGE');
    const identity = resolveLocalIdentity({ userId: input.userId, chatKey: input.chatKey });
    let senderId = identity.userId;
    if (input.senderId !== undefined) {
      if (!isValidLocalId(input.senderId) || input.senderId !== identity.userId) {
        throw localError('LOCAL_CHANNEL_INVALID_SENDER', 'LOCAL_CHANNEL_INVALID_SENDER:senderId');
      }
      senderId = input.senderId;
    }
    const senderName = String(input.senderName ?? LOCAL_DEFAULT_USER_NAME).slice(0, 80);
    return {
      identity,
      chatKey: identity.chatKey,
      text,
      senderId,
      senderName,
      at: Number.isFinite(Number(input.at)) ? Number(input.at) : now()
    };
  }

  /**
   * Submit a synthetic inbound message. Returns the normalized entry and, when
   * an `onMessage` listener is registered, the awaited listener result.
   */
  async function submit(input) {
    assertOpen();
    const { identity, chatKey, text, senderId, senderName, at } = normalizeInput(input);
    bindIdentity(identity);
    messageSequence += 1;
    const mid = `local-in-${messageSequence}`;
    const entry = Object.freeze({
      id: mid,
      mid,
      ts: at,
      senderId,
      senderName,
      text,
      directText: text,
      reply: null,
      media: Object.freeze([]),
      atMe: input.atMe === true,
      atNames: Object.freeze([]),
      self: false,
      read: false,
      local: true
    });
    inbox.push(entry);
    if (inbox.length > maxHistory) inbox.splice(0, inbox.length - maxHistory);
    let listenerResult;
    if (onMessage) listenerResult = await onMessage(chatKey, entry);
    return { chatKey, entry, listenerResult };
  }

  function bindChat(chatKey, handler) {
    assertOpen();
    const identity = resolveLocalIdentity({ chatKey });
    if (typeof handler !== 'function') throw localError('LOCAL_CHANNEL_INVALID_HANDLER');
    bindIdentity(identity);
    detachByChat.set(identity.chatKey, handler);
    return () => detachByChat.delete(identity.chatKey);
  }

  function start() {
    assertOpen();
    return channel;
  }

  function close() {
    if (closed) return { ok: true, local: true, closed: true };
    closed = true;
    detachByChat.clear();
    try { sender.close(); } catch { /* best-effort close */ }
    return { ok: true, local: true, closed: true };
  }

  const channel = {
    platform: LOCAL_PLATFORM,
    local: true,
    get syntheticIdentity() { return boundIdentity ?? DEFAULT_SYNTHETIC_IDENTITY; },
    capabilities: Object.freeze({
      text: true,
      toolCalls: true,
      images: false,
      externalNetwork: false
    }),
    sender,
    ingress: Object.freeze({
      submit,
      bindChat,
      get entries() { return Object.freeze([...inbox]); },
      drainInbox() { return inbox.splice(0, inbox.length); }
    }),
    get closed() { return closed; },
    start,
    close
  };
  return Object.freeze(channel);
}
