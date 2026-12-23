// 派生资料的域归属与可见性（P2 保守 / P4 完整策略的公共代数）。
//
// 规则（PROMPT-SCOPES §5.4/§7.2）：
// - 单一来源域 → scopeId；
// - 多来源域 → scopeIds，读取必须包含全部来源；
// - 无法证明来源 → crossScope=true，仅 all 可见。
//
// 来源域的规范化、保守读取与可见性统一由纯核心 core/provenance.js 定义；
// 本文件只叠加派生记录的 kind/key 约束并保持原有导出。

import { ScopeError } from '../core/errors.js';
import { normalizeProvenance, derivedVisible } from '../core/provenance.js';

export { normalizeProvenance, derivedVisible };
export { PROVENANCE_STATUS, parseStoredProvenance, provenanceFields, provenanceKey, normalizedReadSetIds } from '../core/provenance.js';

export const DERIVED_KINDS = Object.freeze([
  'impression',
  'day-digest',
  'growth',
  'need',
  'corpus',
  'task-card',
  'prompt-snapshot',
]);

const MAX_KEY = 200;

export function normalizeDerivedScope(record = {}) {
  const kind = String(record.kind ?? '');
  if (!DERIVED_KINDS.includes(kind)) {
    throw ScopeError('SCOPE_INVALID', { detail: { field: 'kind' } });
  }
  const key = String(record.key ?? '').trim();
  if (!key || key.length > MAX_KEY) {
    throw ScopeError('SCOPE_INVALID', { detail: { field: 'key', max: MAX_KEY } });
  }
  const provenance = normalizeProvenance(record);
  if (!provenance.crossScope && !provenance.scopeId && !(provenance.scopeIds?.length)) {
    throw ScopeError('SCOPE_INVALID', { detail: { field: 'crossScope', reason: 'unlabelled-legacy' } });
  }
  return Object.freeze({
    kind,
    key,
    scopeId: provenance.scopeId,
    scopeIds: provenance.scopeIds,
    crossScope: provenance.crossScope,
  });
}
