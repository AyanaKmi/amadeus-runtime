// Identity only. Domain flags, project grants and persisted task ownership stay
// with their domains. Legacy nested identities never grant authority.
import { isDeepStrictEqual } from 'node:util';
import { resolveQQId } from './qq.js';

/**
 * Normalize a raw Owner QQ value into its canonical string, or '' when invalid.
 * Delegates to the single QQ identity authority (canonical 5–20 digits, no
 * leading zero; strings trimmed; safe positive integers stringified; invalid
 * shapes/types rejected fail-closed).
 */
export function resolveOwnerId(value) {
  return resolveQQId(value, { allowSafeNumber: true });
}

export function isOwnerId(value) {
  return resolveOwnerId(value) !== '';
}

/** True only when both sides are valid canonical Owner IDs and equal. */
export function sameOwner(left, right) {
  const a = resolveOwnerId(left);
  const b = resolveOwnerId(right);
  return a !== '' && a === b;
}

/**
 * Resolve Owner from a config object or directly from a raw value (string/number).
 * Invalid/abnormal values never throw and always resolve to ''.
 */
export function resolveOwner(config = {}) {
  if (config === undefined || config === null) return '';
  if (typeof config === 'string' || typeof config === 'number') return resolveOwnerId(config);
  if (typeof config !== 'object' || Array.isArray(config)) return '';
  let value;
  try { value = config.ownerId; } catch { return ''; }
  return resolveOwnerId(value);
}

export function withOwnerIdentity(config = {}) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const ownerId = resolveOwner(source);
  return { ...source, ownerId,
    taskBridge: { ...source.taskBridge, ownerId },
    externalAgentControl: { ...source.externalAgentControl, ownerId } };
}

/**
 * 「同一份运行时配置」的判定：Owner 身份是**派生值**（由 ownerId 注入到
 * taskBridge/externalAgentControl），不是持久化内容。因此比较两份配置时必须
 * 先把两边都归一化，否则会出现
 *   disk 快照（taskBridge.ownerId=''） vs 内存快照（'123456'）
 * 这种「其实是同一份配置」的伪冲突（S3b-P0 修 ACT/deACTIVATION_RUNTIME_CONFIG_CONFLICT）。
 *
 * 持久化/展示层仍按原样保存；只有「是不是同一份」的判断走这里。
 */
export function configIdentityMatches(left, right) {
  return isDeepStrictEqual(withOwnerIdentity(left ?? {}), withOwnerIdentity(right ?? {}));
}
