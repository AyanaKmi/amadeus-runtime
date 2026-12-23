// 可见性代数：own / all / include 展开、环检测、深度与数量上限。
// 纯核心；输入只能是通过 Scope 实体或 `{ id, read, enabled }` 形状。

import { ScopeError } from './errors.js';
import {
  MAX_INCLUDE_DEPTH,
  MAX_INCLUDE_TARGETS,
  includeTargetsOf,
  readModeOf,
} from './scope.js';

const ALL = Object.freeze({
  mode: 'all',
  ids: Object.freeze([]),
  truncated: false,
  cycle: null,
});

/**
 * 把 root scope 展开成读取集合。
 *
 * - `all`：通配，不缓存当前域列表（新增域自动可见）；
 * - `own`：只含自身；
 * - `include`：自身 + 递归展开；停用目标忽略，未知目标忽略（不扩大可见范围）。
 *
 * 读取路径的环不抛错，而是截断并返回 `cycle` 证据（PROMPT-SCOPES §5.5）；
 * 写入路径用 validateIncludeGraph 直接拒绝。
 */
export function expandScope(scope, getScope, { maxDepth = MAX_INCLUDE_DEPTH, maxCount = MAX_INCLUDE_TARGETS } = {}) {
  if (!scope?.id) throw ScopeError('SCOPE_MISSING', { detail: { reason: 'root-scope-missing' } });
  if (scope.enabled === false) throw ScopeError('SCOPE_DISABLED', { detail: { scopeId: scope.id } });
  if (readModeOf(scope.read) === 'all') return ALL;

  const ids = new Set();
  const expanded = new Set();
  let truncated = false;
  let cycle = null;
  const path = [];

  const add = id => {
    if (ids.has(id)) return true;
    if (ids.size >= maxCount) {
      truncated = true;
      return false;
    }
    ids.add(id);
    return true;
  };

  const visit = (current, depth) => {
    if (!current?.id || cycle) return;
    const seenAt = path.indexOf(current.id);
    if (seenAt >= 0) {
      cycle = Object.freeze([...path.slice(seenAt), current.id]);
      truncated = true;
      return;
    }
    // 同一节点从多条 include 路径到达时只展开一次，避免指数级重复遍历。
    if (expanded.has(current.id)) return;
    if (depth > maxDepth) {
      truncated = true;
      return;
    }
    if (!add(current.id)) return;
    // 停用域保留自身标签，但不再顺着它的 include 扩大可见范围。
    if (!current.enabled || readModeOf(current.read) !== 'include') return;
    expanded.add(current.id);
    path.push(current.id);
    for (const includeId of includeTargetsOf(current.read)) {
      const target = getScope(includeId);
      if (!target || target.enabled === false) continue;
      visit(target, depth + 1);
      if (cycle) break;
    }
    path.pop();
  };

  visit(scope, 0);
  return Object.freeze({
    mode: 'set',
    ids: Object.freeze([...ids].sort()),
    truncated,
    cycle,
  });
}

/**
 * 写入侧校验：include 目标必须存在、已启用、不构成环、不超上限。
 * 候选 scope 尚未落库时，由调用方把它放进 lookup。
 */
export function validateIncludeGraph(
  scope,
  getScope,
  { maxDepth = MAX_INCLUDE_DEPTH, maxCount = MAX_INCLUDE_TARGETS } = {},
) {
  if (readModeOf(scope.read) !== 'include') return { depth: 0, count: 1 };
  const seen = new Set();
  const path = [];
  const memo = new Map();

  // 返回该节点到最深后代的后代边数；memo 让菱形依赖只算一次。
  const deepest = (current) => {
    const seenAt = path.indexOf(current.id);
    if (seenAt >= 0) {
      throw ScopeError('SCOPE_CYCLE', {
        detail: { scopeId: scope.id, cycle: [...path.slice(seenAt), current.id] },
      });
    }
    if (memo.has(current.id)) return memo.get(current.id);
    if (!seen.has(current.id)) {
      if (seen.size >= maxCount) {
        throw ScopeError('SCOPE_LIMIT', { detail: { reason: 'include-count', maxCount, scopeId: scope.id } });
      }
      seen.add(current.id);
    }
    if (readModeOf(current.read) !== 'include') {
      memo.set(current.id, 0);
      return 0;
    }
    path.push(current.id);
    let childDepth = 0;
    for (const includeId of includeTargetsOf(current.read)) {
      const target = getScope(includeId);
      if (!target) {
        throw ScopeError('SCOPE_MISSING', { detail: { scopeId: scope.id, includeId } });
      }
      if (target.enabled === false) {
        throw ScopeError('SCOPE_DISABLED', { detail: { scopeId: scope.id, includeId } });
      }
      childDepth = Math.max(childDepth, 1 + deepest(target));
    }
    path.pop();
    memo.set(current.id, childDepth);
    return childDepth;
  };

  const depth = deepest(scope);
  if (depth > maxDepth) {
    throw ScopeError('SCOPE_LIMIT', { detail: { reason: 'include-depth', maxDepth, scopeId: scope.id } });
  }
  return { depth, count: seen.size };
}

/** 读取集合是否允许一条消息域标签；legacy(null) 仅 all 可见。 */
export function readSetAllows(readSet, messageScopeId) {
  if (!readSet) return false;
  if (readSet.mode === 'all') return true;
  if (readSet.mode !== 'set') return false;
  if (messageScopeId == null) return false;
  return readSet.ids.includes(messageScopeId);
}

/** legacy 消息（无域标签）默认只对 all 可见（PROMPT-SCOPES §8.3）。 */
export function legacyAllowed(readSet) {
  return Boolean(readSet) && readSet.mode === 'all';
}

/** 失败关闭用的空读取集合：不读任何历史，但不等于 all。 */
export const NO_HISTORY = Object.freeze({
  mode: 'none',
  ids: Object.freeze([]),
  truncated: false,
  cycle: null,
});
