// Local Channel sender (minimal delivery adapter).
//
// Implements the sender subset consumed by the migrated chat/tool runtime:
//   sendTextBatch(chatKey, messages, options) -> { sent, failed }
//   sendTextBatchWithOutcome(chatKey, messages, options)
//   withPolicy(policy, operation)
//
// Delivery is explicitly local: receipts are recorded in memory and marked
// `local: true`; nothing is sent to an external service. Batch outcomes use the
// shared platform-neutral DeliveryOutcome contract (no second result shape).
import { normalizeSendBatchResult, outcomeFromError } from '../capabilities/delivery/outcome.js';
import { isLocalChatKey } from './identity.js';

const DEFAULT_DEDUPE_WINDOW_MS = 60_000;
const MAX_MESSAGE_CHARS = 32_000;

function localError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function normalizeMessages(messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') throw localError('LOCAL_CHANNEL_INVALID_MESSAGE');
    const text = item.trim();
    if (!text) continue;
    if (text.length > MAX_MESSAGE_CHARS) throw localError('LOCAL_CHANNEL_MESSAGE_TOO_LARGE');
    out.push(text);
  }
  return out;
}

/**
 * @param {{
 *   now?: () => number,
 *   dedupeWindowMs?: number,
 *   maxHistory?: number,
 *   chatKey?: string,
 *   authorizeTarget?: (chatKey: string) => void
 * }} [options]
 */
export function createLocalSender(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const dedupeWindowMs = Number.isFinite(Number(options.dedupeWindowMs))
    ? Math.max(0, Number(options.dedupeWindowMs))
    : DEFAULT_DEDUPE_WINDOW_MS;
  const maxHistory = Number.isSafeInteger(options.maxHistory) && options.maxHistory > 0
    ? options.maxHistory
    : 1000;
  const scopedChatKey = options.chatKey;
  if (scopedChatKey !== undefined && !isLocalChatKey(scopedChatKey)) {
    throw localError('LOCAL_CHANNEL_INVALID_CHAT_KEY');
  }
  const authorizeTarget = typeof options.authorizeTarget === 'function' ? options.authorizeTarget : null;
  let sequence = 0;
  let closed = false;
  const outbox = [];
  const sentAt = new Map(); // `${chatKey}\0${text}` -> ts

  function assertOpen() {
    if (closed) throw localError('LOCAL_CHANNEL_CLOSED');
  }

  // Strict local ChatKey only: no trimming/coercion/reinterpretation, and a
  // scoped sender refuses targets outside its authorized chatKey.
  function normalizeChatKey(chatKey) {
    if (!isLocalChatKey(chatKey)) throw localError('LOCAL_CHANNEL_INVALID_CHAT_KEY');
    if (scopedChatKey !== undefined && chatKey !== scopedChatKey) {
      throw localError('LOCAL_CHANNEL_IDENTITY_MISMATCH', 'LOCAL_CHANNEL_IDENTITY_MISMATCH:sender target scope');
    }
    if (authorizeTarget) authorizeTarget(chatKey);
    return chatKey;
  }

  function remember(receipt) {
    outbox.push(Object.freeze(receipt));
    if (outbox.length > maxHistory) outbox.splice(0, outbox.length - maxHistory);
  }

  function recentlySent(chatKey, text, at) {
    if (dedupeWindowMs <= 0) return false;
    const key = `${chatKey}\0${text}`;
    const last = sentAt.get(key);
    if (last === undefined) return false;
    if (at - last > dedupeWindowMs) {
      sentAt.delete(key);
      return false;
    }
    return true;
  }

  function markSent(chatKey, text, at) {
    sentAt.set(`${chatKey}\0${text}`, at);
    if (sentAt.size > maxHistory * 2) {
      const cutoff = at - dedupeWindowMs;
      for (const [key, ts] of sentAt) {
        if (ts <= cutoff) sentAt.delete(key);
      }
    }
  }

  async function sendTextBatch(rawChatKey, messages, sendOptions = {}) {
    assertOpen();
    const chatKey = normalizeChatKey(rawChatKey);
    const parts = normalizeMessages(messages);
    const signal = sendOptions?.signal ?? null;
    if (signal?.aborted) throw localError('LOCAL_DELIVERY_ABORTED');
    if (typeof sendOptions?.beforeSend === 'function') {
      let verdict;
      try {
        verdict = await sendOptions.beforeSend();
      } catch (error) {
        throw Object.assign(
          localError(error?.code ? String(error.code) : 'SEND_BLOCKED', error?.message || 'pre-send gate rejected'),
          { deliveryPhase: 'pre-send', cause: error?.cause }
        );
      }
      if (verdict === false) {
        throw Object.assign(localError('SEND_BLOCKED', 'pre-send gate rejected'), { deliveryPhase: 'pre-send' });
      }
    }
    if (signal?.aborted) throw localError('LOCAL_DELIVERY_ABORTED');

    const sent = [];
    const failed = [];
    for (let index = 0; index < parts.length; index += 1) {
      const text = parts[index];
      const at = now();
      if (recentlySent(chatKey, text, at)) {
        sequence += 1;
        sent.push(Object.freeze({
          index, text, mid: `local-${sequence}`, messageId: `local-${sequence}`,
          at, deduped: true, dedupeSource: 'confirmed', local: true
        }));
        continue;
      }
      try {
        if (signal?.aborted) throw localError('LOCAL_DELIVERY_ABORTED');
        sequence += 1;
        const messageId = `local-${sequence}`;
        const receipt = Object.freeze({
          index, text, mid: messageId, messageId, at,
          chatKey, deduped: false, local: true
        });
        remember({ type: 'text', ...receipt });
        markSent(chatKey, text, at);
        sent.push(receipt);
      } catch (error) {
        failed.push(Object.freeze({
          index,
          code: error?.code ?? 'LOCAL_DELIVERY_FAILED',
          error: String(error?.message ?? error ?? 'LOCAL_DELIVERY_FAILED')
        }));
      }
    }
    return { sent, failed };
  }

  async function sendTextBatchWithOutcome(chatKey, messages, sendOptions = {}) {
    try {
      const result = await sendTextBatch(chatKey, messages, sendOptions);
      return withLegacyOutcomeView(normalizeSendBatchResult(result));
    } catch (error) {
      return withLegacyOutcomeView(outcomeFromError(error));
    }
  }

  // Formal DeliveryOutcome fields stay authoritative; `outcome` and the
  // confirmed/unconfirmed counters keep the existing public adapter shape.
  function withLegacyOutcomeView(delivery) {
    return {
      ...delivery,
      outcome: delivery.state,
      confirmedPartCount: delivery.confirmedPartCount,
      unconfirmedPartCount: delivery.failedPartCount + delivery.unknownPartCount
    };
  }

  async function unsupported(method) {
    throw localError('LOCAL_CHANNEL_METHOD_UNSUPPORTED', `LOCAL_CHANNEL_METHOD_UNSUPPORTED:${method}`);
  }

  return Object.freeze({
    platform: 'local',
    local: true,
    capabilities: Object.freeze({
      text: true,
      images: false,
      media: false,
      files: false,
      streaming: false,
      externalNetwork: false
    }),
    withPolicy(_policy, operation) {
      if (typeof operation !== 'function') throw localError('LOCAL_CHANNEL_INVALID_OPERATION');
      return operation();
    },
    sendTextBatch,
    sendTextBatchWithOutcome,
    sendImage() { return unsupported('sendImage'); },
    sendMedia() { return unsupported('sendMedia'); },
    sendGeneratedFile() { return unsupported('sendGeneratedFile'); },
    sendFlashFile() { return unsupported('sendFlashFile'); },
    sendOwnerFile() { return unsupported('sendOwnerFile'); },
    sendArtifact() { return unsupported('sendArtifact'); },
    sendSticker() { return unsupported('sendSticker'); },
    get outbox() { return Object.freeze([...outbox]); },
    drainOutbox() {
      const items = outbox.splice(0, outbox.length);
      return items;
    },
    close() {
      closed = true;
      return { ok: true, local: true, closed: true };
    }
  });
}
