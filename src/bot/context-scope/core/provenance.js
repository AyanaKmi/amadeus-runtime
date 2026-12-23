// 派生资料来源域的正式纯契约（ContextScope §7.2）。
//
// 这里是所有来源域判定、写入归一化与读取可见性的唯一权威：
// - 写入（normalizeProvenance）：非法/冲突来源直接拒绝，不做静默降级；
// - 读取（parseStoredProvenance）：历史异常数据保守隔离——冲突、坏类型、
//   非法元素都按“无法证明完整来源”处理（仅 all 可读），绝不静默过滤成单域；
// - 可见性（derivedVisible）：set 读取必须包含全部来源；legacy/cross/异常仅 all。
//
// 纯核心：只依赖 ./errors.js 与 ./scope.js，不读写存储、不 import 外部模块。

import { ScopeError } from './errors.js';
import { isScopeId, assertScopeId } from './scope.js';

export const PROVENANCE_STATUS = Object.freeze({
  LEGACY: 'legacy',
  SINGLE: 'single',
  MULTI: 'multi',
  CROSS: 'cross',
  INVALID: 'invalid',
});

const EMPTY = Object.freeze({ scopeId: null, scopeIds: null, crossScope: false });
const CROSS = Object.freeze({ scopeId: null, scopeIds: null, crossScope: true });
const INVALID = Object.freeze({
  scopeId: null,
  scopeIds: null,
  crossScope: true,
  status: PROVENANCE_STATUS.INVALID,
});

function invalid(field, reason) {
  return ScopeError('SCOPE_INVALID', { detail: { field, ...(reason ? { reason } : {}) } });
}

function uniqueSorted(ids) {
  return [...new Set(ids)].sort();
}

/**
 * 写入侧严格归一化。返回值始终是冻结的 { scopeId, scopeIds, crossScope }。
 * - null / undefined / {} 表示 legacy（无来源标签）；
 * - 显式空 scopeIds 数组、非法 scopeId、非法类型、scopeId 与 scopeIds 并存、
 *   crossScope 与其他来源字段混用，全部拒绝（SCOPE_INVALID）。
 */
export function normalizeProvenance(input = null) {
  if (input === null || input === undefined) return EMPTY;
  if (typeof input !== 'object' || Array.isArray(input)) throw invalid('provenance');
  const hasScopeId = Object.hasOwn(input, 'scopeId') && input.scopeId !== null && input.scopeId !== undefined;
  const hasScopeIds = Object.hasOwn(input, 'scopeIds') && input.scopeIds !== null && input.scopeIds !== undefined;
  const rawCross = input.crossScope;
  if (rawCross !== undefined && rawCross !== null && typeof rawCross !== 'boolean') {
    throw invalid('crossScope', 'invalid-type');
  }
  const crossScope = rawCross === true;
  if (crossScope) {
    if (hasScopeId || hasScopeIds) throw invalid('crossScope', 'cross-scope-with-provenance');
    return CROSS;
  }
  if (hasScopeIds) {
    if (!Array.isArray(input.scopeIds)) throw invalid('scopeIds', 'not-array');
    if (input.scopeIds.length === 0) throw invalid('scopeIds', 'empty');
    // Array.from 会访问稀疏洞（undefined），确保洞也被严格拒绝而不是被 map 跳过。
    const ids = uniqueSorted(Array.from(input.scopeIds, (id) => assertScopeId(id, 'scopeIds')));
    if (hasScopeId) {
      assertScopeId(input.scopeId, 'scopeId');
      throw invalid('scopeIds', 'both-single-and-multi');
    }
    return Object.freeze({ scopeId: null, scopeIds: Object.freeze(ids), crossScope: false });
  }
  if (hasScopeId) {
    return Object.freeze({ scopeId: assertScopeId(input.scopeId, 'scopeId'), scopeIds: null, crossScope: false });
  }
  return EMPTY;
}

function frozenStatus(status, scopeId = null, scopeIds = null, crossScope = false) {
  return Object.freeze({ status, scopeId, scopeIds, crossScope });
}

/**
 * 读取侧保守解析（用于既有记录/历史异常数据）。永不因坏数据抛错：
 * 任何无法证明完整来源的形态都返回 status=invalid（crossScope=true，仅 all 可读）。
 */
export function parseStoredProvenance(record) {
  if (!record || typeof record !== 'object') return frozenStatus(PROVENANCE_STATUS.LEGACY);
  const hasScopeId = Object.hasOwn(record, 'scopeId') && record.scopeId !== null && record.scopeId !== undefined;
  const hasScopeIds = Object.hasOwn(record, 'scopeIds') && record.scopeIds !== null && record.scopeIds !== undefined;
  const rawCross = record.crossScope;
  if (rawCross !== undefined && rawCross !== null && typeof rawCross !== 'boolean') return INVALID;
  if (rawCross === true) {
    if (hasScopeId || hasScopeIds) return INVALID;
    return frozenStatus(PROVENANCE_STATUS.CROSS, null, null, true);
  }
  if (hasScopeId && hasScopeIds) return INVALID;
  if (hasScopeIds) {
    if (!Array.isArray(record.scopeIds) || record.scopeIds.length === 0) return INVALID;
    const rawIds = Array.from(record.scopeIds);
    if (rawIds.some((id) => !isScopeId(id))) return INVALID;
    const ids = uniqueSorted(rawIds);
    if (ids.length === 1) return frozenStatus(PROVENANCE_STATUS.SINGLE, ids[0], null, false);
    return frozenStatus(PROVENANCE_STATUS.MULTI, null, Object.freeze(ids), false);
  }
  if (hasScopeId) {
    if (!isScopeId(record.scopeId)) return INVALID;
    return frozenStatus(PROVENANCE_STATUS.SINGLE, record.scopeId, null, false);
  }
  return frozenStatus(PROVENANCE_STATUS.LEGACY);
}

/** 从规范值/既有记录生成记录上的来源字段（不写空标签）。 */
export function provenanceFields(provenance) {
  const parsed = parseStoredProvenance(provenance);
  if (parsed.status === PROVENANCE_STATUS.SINGLE) return { scopeId: parsed.scopeId };
  if (parsed.status === PROVENANCE_STATUS.MULTI) return { scopeIds: [...parsed.scopeIds] };
  if (parsed.status === PROVENANCE_STATUS.CROSS || parsed.status === PROVENANCE_STATUS.INVALID) return { crossScope: true };
  return {};
}

/** 来源分组键：同内容不同域的条目不能被去重成一条；异常/跨域统一归入 cross。 */
export function provenanceKey(record) {
  const parsed = parseStoredProvenance(record);
  if (parsed.status === PROVENANCE_STATUS.LEGACY) return 'legacy';
  if (parsed.status === PROVENANCE_STATUS.CROSS || parsed.status === PROVENANCE_STATUS.INVALID) return 'cross';
  if (parsed.status === PROVENANCE_STATUS.MULTI) return `multi:${parsed.scopeIds.join(',')}`;
  return `scope:${parsed.scopeId}`;
}

/** 读取集合的合法来源 id（去重排序；非法元素不参与匹配）；null = all。 */
export function normalizedReadSetIds(readSet) {
  if (!readSet || readSet.mode === 'all') return null;
  if (readSet.mode !== 'set') return [];
  const raw = Array.isArray(readSet.ids) ? Array.from(readSet.ids) : [];
  return uniqueSorted(raw.filter((id) => isScopeId(id)));
}

/** 读取集合是否能看到一条记录（来源域语义；群聊豁免由调用方的群边界处理）。 */
export function derivedVisible(record, readSet) {
  if (!record || !readSet) return false;
  if (readSet.mode === 'all') return true;
  if (readSet.mode !== 'set') return false;
  const parsed = parseStoredProvenance(record);
  if (parsed.status !== PROVENANCE_STATUS.SINGLE && parsed.status !== PROVENANCE_STATUS.MULTI) return false;
  const allowed = normalizedReadSetIds(readSet);
  if (!allowed || allowed.length === 0) return false;
  const allowedSet = new Set(allowed);
  const ids = parsed.status === PROVENANCE_STATUS.SINGLE ? [parsed.scopeId] : parsed.scopeIds;
  return ids.every((id) => allowedSet.has(id));
}
