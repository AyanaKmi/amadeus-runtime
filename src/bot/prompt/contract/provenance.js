// 段 provenance：只带生效来源，不带候选正文。
// 字段级优先级表（全局/库/套/GPD）已随旧 Prompt 运行时删除；当前来源由
// Prompt Profile Resolver 的 trace 提供，形如 { tier, itemName }。
export function segmentProvenance(provenance, field) {
  const entry = provenance?.[field];
  if (!entry) return null;
  return {
    field,
    tier: entry.tier,
    itemId: entry.itemId ?? null,
    itemName: entry.itemName ?? '',
    ...(entry.value !== undefined ? { value: entry.value } : {})
  };
}
