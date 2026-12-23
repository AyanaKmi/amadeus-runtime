// ContextScope 实体与稳定身份约束（PROMPT-SCOPES §5.1）。
//
// 纯核心：只做校验与规范化，不读写存储、不认识 Prompt 版本或聊天通道。

import { ScopeError } from './errors.js';

// Core must stay self-contained (scripts/architecture-static/analyze.mjs
// context-scope-core-isolation), so this legacy binding shape cannot import
// shared/identity-lexical.js. Keep the accepted set identical to
// LEGACY_BINDING_CHAT_PATTERN + private: prefix; a test cross-checks equivalence.
const LEGACY_PRIVATE_CHAT_PATTERN = /^private:[1-9]\d{0,19}$/;

export const READ_MODES = Object.freeze(['own', 'all', 'include']);

/** 稳定 id：scope_<uuid> 一类，创建后不可变。 */
export const SCOPE_ID_PATTERN = /^scope_[A-Za-z0-9_-]{1,64}$/;

export const MAX_SCOPE_LABEL = 60;
export const MAX_PROMPT_VERSION_ID = 200;

/** include 深度与可见域集合上限（直接 include 目标另由 normalizeRead 限制）。 */
export const MAX_INCLUDE_DEPTH = 8;
export const MAX_INCLUDE_TARGETS = 64;

export function isScopeId(value) {
  return typeof value === 'string' && SCOPE_ID_PATTERN.test(value);
}

export function assertScopeId(value, field = 'scopeId') {
  if (!isScopeId(value)) {
    throw ScopeError('SCOPE_INVALID', { detail: { field, reason: 'invalid-scope-id' } });
  }
  return value;
}

/**
 * 生效域只对私聊生效；群聊必须在任何入口被拒绝。
 * 接受集为共享的 legacy 绑定形状（1-20 位无前导零的 private:<QQ>，兼容历史
 * 1-4 位测试/旧绑定）；严格拒绝非字符串，不做 String() 隐式转换，也不扩到连接级键。
 */
export function isPrivateChatKey(chatKey) {
  return typeof chatKey === 'string' && LEGACY_PRIVATE_CHAT_PATTERN.test(chatKey);
}

export function assertPrivateChatKey(chatKey) {
  if (!isPrivateChatKey(chatKey)) {
    throw ScopeError('SCOPE_FORBIDDEN', { detail: { field: 'chatKey', reason: 'private-only' } });
  }
  return chatKey;
}

export function normalizeLabel(label) {
  const value = String(label ?? '').replace(/\u0000/g, '').trim();
  if (!value || value.length > MAX_SCOPE_LABEL) {
    throw ScopeError('SCOPE_INVALID', { detail: { field: 'label', max: MAX_SCOPE_LABEL } });
  }
  return value;
}

/**
 * 规范化 read 策略。
 * 接受 `'own' | 'all' | { include: string[] }`；include 去重排序，
 * 空数组视为配置错误（空 include 与 own 等价，容易掩盖误操作）。
 */
export function normalizeRead(read) {
  if (read === 'own' || read === 'all') return read;
  const include = Array.isArray(read?.include) ? read.include : null;
  if (!include) throw ScopeError('SCOPE_INVALID', { detail: { field: 'read' } });
  const ids = [...new Set(include.map(value => String(value)))].sort();
  if (ids.length === 0) throw ScopeError('SCOPE_INVALID', { detail: { field: 'read.include', reason: 'empty' } });
  if (ids.length > MAX_INCLUDE_TARGETS) {
    throw ScopeError('SCOPE_LIMIT', { detail: { field: 'read.include', max: MAX_INCLUDE_TARGETS } });
  }
  for (const id of ids) assertScopeId(id, 'read.include');
  return Object.freeze({ include: Object.freeze(ids) });
}

export function readModeOf(read) {
  if (read === 'own' || read === 'all') return read;
  if (read && Array.isArray(read.include)) return 'include';
  throw ScopeError('SCOPE_INVALID', { detail: { field: 'read' } });
}

export function includeTargetsOf(read) {
  return readModeOf(read) === 'include' ? read.include : [];
}

function integer(value, field, { min = 0 } = {}) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw ScopeError('SCOPE_INVALID', { detail: { field } });
  }
  return value;
}

/**
 * 构造并冻结 Scope。`id/label/read/enabled/revision/createdAt/updatedAt`
 * 是完整事实；改名只改 label，不改 id。
 */
export function createScope({
  id,
  label,
  read = 'own',
  enabled = true,
  revision = 0,
  createdAt,
  updatedAt,
} = {}) {
  assertScopeId(id);
  if (typeof enabled !== 'boolean') {
    throw ScopeError('SCOPE_INVALID', { detail: { field: 'enabled' } });
  }
  return Object.freeze({
    id,
    label: normalizeLabel(label),
    read: normalizeRead(read),
    enabled,
    revision: integer(revision, 'revision'),
    createdAt: integer(createdAt, 'createdAt'),
    updatedAt: integer(updatedAt, 'updatedAt'),
  });
}

export function withScopeChanges(scope, changes = {}, now) {
  return createScope({
    ...scope,
    ...changes,
    id: scope.id,
    createdAt: scope.createdAt,
    updatedAt: now ?? changes.updatedAt ?? scope.updatedAt,
    revision: scope.revision + 1,
  });
}
