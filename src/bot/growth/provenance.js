// 成长/复盘的条目级来源域（P4.6）。
//
// 材料继承消息写入域；经历/认识由一批材料生成，来源取整批输入与已知认识的并集：
// - 单一来源 → scopeId；
// - 多来源 → scopeIds（读取集合必须包含全部来源）；
// - 已证来源与未证来源混合，或上游本身跨域 → crossScope（仅 all 可见）。
// 没有任何来源域 = legacy，也只对 all 可见；群聊不写域，保持原行为。
//
// 规范化、保守读取、字段与可见性统一由 ContextScope 纯核心提供；这里保留
// 成长域的合并/last-key 语义，不再维护第二套解析规则。

import {
  derivedVisible,
  parseStoredProvenance,
  provenanceFields as canonicalProvenanceFields,
  provenanceKey as canonicalProvenanceKey,
  PROVENANCE_STATUS,
} from '../context-scope/core/provenance.js';

/** 读取一条记录自身的来源域；无来源返回 null。异常/冲突历史数据保守按 cross 处理。 */
export function provenanceOf(record) {
  const parsed = parseStoredProvenance(record);
  if (parsed.status === PROVENANCE_STATUS.LEGACY) return null;
  if (parsed.status === PROVENANCE_STATUS.SINGLE) {
    return { scopeId: parsed.scopeId, scopeIds: null, crossScope: false };
  }
  if (parsed.status === PROVENANCE_STATUS.MULTI) {
    return { scopeId: null, scopeIds: [...parsed.scopeIds], crossScope: false };
  }
  return { scopeId: null, scopeIds: null, crossScope: true };
}

/** 来源域分组键：同内容不同域的条目不能被去重成一条。 */
export function provenanceKey(record) {
  return canonicalProvenanceKey(record);
}

/** 写到记录上的字段；legacy = 不写标签。 */
export function provenanceFields(provenance) {
  return canonicalProvenanceFields(provenance);
}

/** 清掉旧来源字段后写入新来源。 */
export function applyProvenance(target, provenance) {
  if (!target || typeof target !== 'object') return target;
  delete target.scopeId;
  delete target.scopeIds;
  delete target.crossScope;
  return Object.assign(target, provenanceFields(provenance));
}

/**
 * 合并一组来源记录。`null` = 无来源信息（legacy）。
 * 只要出现 crossScope、异常来源或“已证 + 未证”混合，就无法证明完整来源 → crossScope。
 */
export function combineProvenance(records) {
  let cross = false;
  let unproven = 0;
  let seen = 0;
  const ids = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record) continue;
    seen += 1;
    const parsed = parseStoredProvenance(record);
    if (parsed.status === PROVENANCE_STATUS.LEGACY) { unproven += 1; continue; }
    if (parsed.status === PROVENANCE_STATUS.CROSS || parsed.status === PROVENANCE_STATUS.INVALID) { cross = true; continue; }
    for (const id of parsed.scopeIds ?? [parsed.scopeId]) ids.add(String(id));
  }
  if (cross) return { scopeId: null, scopeIds: null, crossScope: true };
  if (!ids.size) return null;
  if (unproven > 0) return { scopeId: null, scopeIds: null, crossScope: true };
  if (!seen) return null;
  const list = [...ids].sort();
  return list.length === 1
    ? { scopeId: list[0], scopeIds: null, crossScope: false }
    : { scopeId: null, scopeIds: list, crossScope: false };
}

/** 读取集合能否看到这条记录；无 readSet = 不过滤（all）。 */
export function visibleInScope(record, readSet) {
  if (!readSet || readSet.mode === 'all') return true;
  return derivedVisible(record, readSet);
}

/** 批次分析可见的旧认识：legacy 批次仅 legacy；跨域批次不可见；单/多域按域集合可见。 */
export function batchVisible(record, batchProvenance) {
  if (!batchProvenance) return !provenanceOf(record);
  if (batchProvenance.crossScope) return false;
  return visibleInScope(record, { mode: 'set', ids: batchProvenance.scopeIds ?? [batchProvenance.scopeId] });
}

/** 列表视图的来源域筛选：空 = 全部；__legacy/__cross 为特殊筛选；普通值按域集合匹配。 */
export function scopeFilterMatch(row, filter) {
  const value = String(filter || '');
  if (!value) return true;
  const provenance = provenanceOf(row);
  if (value === '__legacy') return !provenance;
  if (value === '__cross') return provenance?.crossScope === true;
  if (!provenance || provenance.crossScope) return false;
  return (provenance.scopeIds ?? [provenance.scopeId]).includes(value);
}
