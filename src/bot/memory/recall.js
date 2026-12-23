// Pure cross-chat memory recall and pre-send reference verification.
// No chat/prompt/observability/identity/runtime imports: callers provide an
// explicit gateway over memory/profile storage and their authorization boundary.
import { createHash } from 'node:crypto';
import { isQqIdString, parseChatKey } from '../../../shared/identity-lexical.js';

const sourceDigest = item => createHash('sha256').update(JSON.stringify([item.createdAt, item.content])).digest('hex');
// 记忆印象的稳定记录身份是 impressionId = chatKey:memberKey:sha256(content)。
// createdAt 是可变投影元数据（历史 member_json 与 SQLite 投影可能不同步），
// 不参与来源身份核对；内容/来源会话/主体/身份引用另行校验。
export const memorySourceDigest = item => createHash('sha256').update(String(item?.content ?? ''), 'utf8').digest('hex');

export const DEFAULT_RECALL_LIMITS = Object.freeze({
  maxLines: 6,
  groupMemoryLimit: 4,
  privateMemoryLimit: 6,
  contentLimit: 120,
});

// S8/A01：解析 pending_review 身份引用行；任一缺失/非法 impressionId 视为无效结果。
export function parsePendingRows(rows) {
  if (!Array.isArray(rows)) return null;
  const pending = new Set();
  for (const row of rows) {
    const id = String(row?.impressionId ?? '').trim();
    if (!id) return null;
    pending.add(id);
  }
  return pending;
}

// 读取当前账号的 pending_review 身份引用，并保留状态。查询失败、能力缺失
// 或结果被 limit 截断都不能当成“没有 pending 引用”。
export function readPendingRefs(memory, userId) {
  const failed = (status, reasonCode) => ({ status, reasonCode, pending: new Set(), complete: false });
  try {
    if (typeof memory?.identityRefsState === 'function') {
      const result = memory.identityRefsState(userId, { state: 'pending_review' });
      if (!result || typeof result !== 'object') return failed('error', 'identity-refs-invalid-result');
      if (result.status === 'ok') {
        const pending = parsePendingRows(result.refs);
        if (!pending) return failed('error', 'identity-refs-invalid-result');
        return { status: 'ok', reasonCode: null, pending, complete: result.complete !== false };
      }
      if (result.status === 'not-applicable') {
        return {
          status: 'not-applicable', reasonCode: result.reasonCode ?? 'not-applicable',
          pending: new Set(), complete: true,
        };
      }
      if (result.status === 'unavailable') {
        return failed('unavailable', result.reasonCode ?? 'identity-refs-unavailable');
      }
      return failed('error', result.reasonCode ?? 'identity-refs-query-failed');
    }
    if (typeof memory?.identityRefs === 'function') {
      const pending = parsePendingRows(memory.identityRefs(userId, { state: 'pending_review' }));
      if (!pending) return failed('error', 'identity-refs-invalid-result');
      return { status: 'ok', reasonCode: null, pending, complete: true };
    }
    return failed('unavailable', 'identity-capability-missing');
  } catch {
    return failed('error', 'identity-refs-query-failed');
  }
}

// 只有成功且完整的查询能证明单条 memory 印象不是 pending_review；旧 JSON 后端
// 没有该机制，属于合法不适用。其余未知状态一律按不可证明处理。
export function memoryPendingProvable(state) {
  return state.status === 'not-applicable' || (state.status === 'ok' && state.complete === true);
}

export function memoryItemAllowed(state, item) {
  if (state.status === 'not-applicable') return true;
  if (state.status !== 'ok' || state.complete !== true) return false;
  const id = String(item?.impressionId ?? '').trim();
  // 无 impressionId 无法逐条核对：只有在确认不存在任何 pending 引用时才安全。
  if (!id) return state.pending.size === 0;
  return !state.pending.has(id);
}

function readSourceCandidates(gateway, chatKey, userId, memberKey, cache) {
  const key = `${chatKey}\u0000${userId}\u0000${memberKey}`;
  if (cache.has(key)) return cache.get(key);
  let result = null;
  try {
    const value = gateway.readImpressionSource(chatKey, userId, memberKey);
    result = Array.isArray(value) ? value : null;
  } catch { result = null; }
  cache.set(key, result);
  return result;
}

function matchingMemorySource(candidates, digest) {
  return Array.isArray(candidates) && candidates.some(item => memorySourceDigest(item) === digest);
}

// 装配前逐条核对可选跨会话印象的来源。能力缺失时保持既有调用契约；
// 来源查询失败/不可核对只排除该条可选记忆，不阻断不依赖它的正常聊天。
export function memorySourceProvable(gateway, item, userId, cache) {
  if (typeof gateway.hasSourceCapability === 'function' && !gateway.hasSourceCapability()) return true;
  const candidates = readSourceCandidates(gateway, item.chatKey, userId, item.memberKey ?? '', cache);
  if (!Array.isArray(candidates)) return false;
  return matchingMemorySource(candidates, memorySourceDigest(item));
}

// QQ recall subjects come only from canonical QQ ChatKeys. Connection-level
// keys (`<kind>:<connTag>_<encoded>`) and legacy short ids are never QQ
// subjects, even when their external id equals a QQ number.
function canonicalQqChat(chatKey, kind) {
  const parsed = parseChatKey(chatKey);
  return parsed.ok && parsed.shape === 'qq' && parsed.kind === kind ? parsed : null;
}

function recallPrivateSubject(chatKey, chatId) {
  const parsed = canonicalQqChat(chatKey, 'private');
  if (!parsed || !isQqIdString(parsed.externalId)) return '';
  // A missing/empty chatId is derived from the canonical key; an explicit
  // chatId must be the same canonical string (numeric chatId is rejected).
  if (chatId !== undefined && chatId !== null && chatId !== '') {
    if (typeof chatId !== 'string' || chatId !== parsed.externalId) return '';
  }
  return parsed.externalId;
}

// Explicit trusted-boundary adapter over existing memory/profile implementations.
export function createMemoryRecallGateway({ memory, profiles } = {}) {
  return {
    readPendingRefs: userId => readPendingRefs(memory, userId),
    readUserImpressions: (userId, options) => memory.userImpressions(userId, options),
    readImpressionSource: (chatKey, userId, memberKey) => memory.readSharedImpressionSource(chatKey, userId, memberKey),
    hasSourceCapability: () => typeof memory?.readSharedImpressionSource === 'function',
    getProfile: userId => profiles.get(userId),
    readGroupMemoryShare: userId => profiles.readGroupMemoryShare(userId),
  };
}

export function recallCrossChat({
  kind, chatKey, chatId, triggers, profilesEnabled, profilesReady,
  readSet = null, gateway = null, limits = {},
} = {}) {
  if (!profilesEnabled) return { text: '', references: [], count: 0, reason: 'profiles-disabled' };
  if (!profilesReady) return { text: '', references: [], count: 0, reason: 'profiles-unavailable' };
  const maxLines = limits.maxLines ?? DEFAULT_RECALL_LIMITS.maxLines;
  const groupMemoryLimit = limits.groupMemoryLimit ?? DEFAULT_RECALL_LIMITS.groupMemoryLimit;
  const privateMemoryLimit = limits.privateMemoryLimit ?? DEFAULT_RECALL_LIMITS.privateMemoryLimit;
  const contentLimit = limits.contentLimit ?? DEFAULT_RECALL_LIMITS.contentLimit;
  // 群聊没有生效域；只有私聊按来源域收窄跨会话印象（群来源仍可见）。
  const crossReadSet = kind === 'private' ? readSet : null;
  const lines = [];
  const references = [];
  const sourceCache = new Map();
  const offset = () => lines.join('\n').length + Number(lines.length > 0);
  // S8：拆分后旧 link_revision 的印象引用是 pending_review；在跨会话投影里
  // 这些印象不再注入。只按当前账号查，不展开同一 Person 的其他账号（默认禁止跨账号）。
  try {
    if (kind === 'group') {
      // Only canonical QQ group chats have QQ member profile/memory subjects.
      // Fail closed before reading shares/impressions for connector groups.
      if (!canonicalQqChat(chatKey, 'group')) {
        return { text: '', count: 0, references: [], reason: 'no-qq-group-subject' };
      }
      const seen = new Set();
      for (const entry of triggers) {
        // Group member subjects are strict canonical QQ ids; connection external
        // ids or numeric/coerced senderRef values must not collide with QQ users.
        if (!isQqIdString(entry?.senderRef) || entry?.role === 'assistant' || seen.has(entry.senderRef)) continue;
        const userId = entry.senderRef;
        seen.add(userId);
        const share = gateway.readGroupMemoryShare(userId);
        if (!share.allowed) continue;
        // 资料侧全局印象是用户手动晋升并显式开启进群共享的独立记录，不写入
        // memory_impression_refs，因此 pending_review 查询状态不影响它们。
        const pending = gateway.readPendingRefs(userId);
        for (const item of share.impressions) {
          references.push({ userId, source: 'profile', sourceChatKey: item.sourceChatKey ?? '',
            recordId: item.id, digest: sourceDigest(item), revision: share.version,
            offset: offset() });
          lines.push(`- 用户 ${userId}（全局印象）：${String(item.content).slice(0, contentLimit)}`);
          if (lines.length >= maxLines) break;
        }
        if (lines.length >= maxLines) break;
        if (memoryPendingProvable(pending)) {
          for (const item of gateway.readUserImpressions(userId, { excludeChatKey: chatKey, limit: groupMemoryLimit })) {
            if (!canonicalQqChat(item.chatKey, 'private')) continue;
            if (!memoryItemAllowed(pending, item)) continue;
            if (!memorySourceProvable(gateway, item, userId, sourceCache)) continue;
            references.push({ userId, source: 'memory', sourceChatKey: item.chatKey,
              memberKey: item.memberKey ?? '', recordId: item.impressionId ?? '',
              digest: memorySourceDigest(item), revision: share.version,
              offset: offset() });
            lines.push(`- 用户 ${userId}（来自私聊，已授权）：${String(item.content).slice(0, contentLimit)}`);
            if (lines.length >= maxLines) break;
          }
        }
        if (lines.length >= maxLines) break;
      }
    } else if (kind === 'private') {
      // Only canonical QQ private chats have a QQ memory/profile subject. A
      // connector private chat must not read QQ impressions through a colliding
      // numeric external id or a non-canonical/inconsistent chatId.
      const userId = recallPrivateSubject(chatKey, chatId);
      if (!userId) return { text: '', count: 0, references: [], reason: 'no-qq-private-subject' };
      const pending = gateway.readPendingRefs(userId);
      const profile = gateway.getProfile(userId);
      for (const item of profile?.globalImpressions || []) {
        lines.push(`- 用户 ${userId}（全局印象）：${String(item.content).slice(0, contentLimit)}`);
        if (lines.length >= maxLines) break;
      }
      if (lines.length < maxLines && memoryPendingProvable(pending)) {
        for (const item of gateway.readUserImpressions(userId, {
          excludeChatKey: chatKey, limit: privateMemoryLimit, readSet: crossReadSet,
        })) {
          // Cross-session private recall only accepts canonical QQ group sources;
          // connector/other-platform group memories must not enter QQ private context.
          if (!canonicalQqChat(item.chatKey, 'group')) continue;
          if (!memoryItemAllowed(pending, item)) continue;
          if (!memorySourceProvable(gateway, item, userId, sourceCache)) continue;
          // 私聊跨会话印象同样保留来源依赖：发送前复核身份引用、来源会话与正文摘要。
          references.push({ userId, source: 'memory', sourceChatKey: item.chatKey,
            memberKey: item.memberKey ?? '', recordId: item.impressionId ?? '',
            digest: memorySourceDigest(item), revision: null,
            offset: offset() });
          lines.push(`- 用户 ${userId}（来自群聊）：${String(item.content).slice(0, contentLimit)}`);
          if (lines.length >= maxLines) break;
        }
      }
    }
  } catch { return { text: '', count: 0, references: [], reason: 'cross-chat-read-failed' }; }
  return { text: lines.join('\n'), references, count: lines.length, reason: lines.length ? 'selected' : 'no-authorized-impressions' };
}

/**
 * Recheck selected cross-chat references before sending. Verifies target chat
 * scope, group share revocation/revision, profile source digest, pending_review
 * state and memory source digest. Returns exact fail-closed reason codes.
 */
export function verifySharedMemoryReferences({
  kind, chatKey, targetChatKey, references = [], gateway = null,
} = {}) {
  let version;
  const privateCrossSession = kind === 'private';
  const targetParsed = parseChatKey(targetChatKey);
  const kindChat = canonicalQqChat(chatKey, kind);
  // The guard is only valid for a canonical QQ chat of the same kind; illegal
  // keys, connection-level keys and kind/target mismatches fail closed.
  const targetMatches = targetParsed.ok && targetParsed.shape === 'qq' && targetParsed.kind === kind;
  let reason = !kindChat || !targetMatches || targetChatKey !== chatKey
    ? 'shared-memory-target-out-of-scope' : null;
  if (!reason) {
    try {
      for (const ref of references) {
        if (privateCrossSession) {
          if (ref?.source !== 'memory') {
            reason = 'private-memory-source-unavailable';
            break;
          }
          if (ref.userId !== kindChat.externalId) {
            reason = 'shared-memory-target-out-of-scope';
            break;
          }
          // Private cross-session refs come only from canonical QQ group sources.
          if (!canonicalQqChat(ref.sourceChatKey, 'group')) {
            reason = 'private-memory-source-unavailable';
            break;
          }
          const pending = gateway.readPendingRefs(ref.userId);
          if (!memoryPendingProvable(pending)) {
            reason = 'private-memory-state-unavailable';
            break;
          }
          if (!memoryItemAllowed(pending, { impressionId: ref.recordId })) {
            reason = 'private-memory-pending-review';
            break;
          }
          const candidates = gateway.readImpressionSource(ref.sourceChatKey, ref.userId, ref.memberKey);
          if (!Array.isArray(candidates)) {
            reason = 'private-memory-state-unavailable';
            break;
          }
          if (!matchingMemorySource(candidates, ref.digest)) {
            reason = 'private-memory-source-changed';
            break;
          }
          continue;
        }
        if (!isQqIdString(ref?.userId)) {
          reason = 'shared-memory-target-out-of-scope';
          break;
        }
        const share = gateway.readGroupMemoryShare(ref.userId);
        version = share.version;
        if (!Number.isSafeInteger(version) || version < 0) {
          reason = 'share-revision-unavailable';
          break;
        }
        if (!share.allowed) {
          reason = 'group-share-revoked';
          break;
        }
        if (ref.source === 'profile') {
          const candidates = share.impressions.filter(item => item.id === ref.recordId
            && (item.sourceChatKey ?? '') === ref.sourceChatKey);
          if (!candidates.some(item => sourceDigest(item) === ref.digest)) {
            reason = 'shared-memory-source-changed';
            break;
          }
          continue;
        }
        // Group recall only projects canonical QQ private sources as cross-session memory.
        if (!canonicalQqChat(ref.sourceChatKey, 'private')) {
          reason = 'shared-memory-source-changed';
          break;
        }
        // 投影后若发生身份拆分，memory 印象会变为 pending_review；发送前重新
        // 确认待复核状态可证明且该条未被标记，失败按授权不可确认中止。
        const pending = gateway.readPendingRefs(ref.userId);
        if (!memoryPendingProvable(pending)) {
          reason = 'share-state-unavailable';
          break;
        }
        if (!memoryItemAllowed(pending, { impressionId: ref.recordId })) {
          reason = 'shared-memory-pending-review';
          break;
        }
        const candidates = gateway.readImpressionSource(ref.sourceChatKey, ref.userId, ref.memberKey);
        if (!Array.isArray(candidates)) {
          reason = 'share-state-unavailable';
          break;
        }
        if (!matchingMemorySource(candidates, ref.digest)) {
          reason = 'shared-memory-source-changed';
          break;
        }
      }
    } catch {
      reason = privateCrossSession ? 'private-memory-state-unavailable' : 'share-state-unavailable';
    }
  }
  return { ok: !reason, reason: reason ?? null, version };
}
