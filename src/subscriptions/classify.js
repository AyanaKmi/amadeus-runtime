// 事件分类（S1 Phase 2 · I7）：把"这个事件属于哪一类"从各处散落的类型名单收敛成一处。
//
// 为什么不能只看类型名：
//   - 类型是**数据字段**，任何写入方都能填；结构性豁免（模型不得否决）必须来自
//     "谁在什么语义下产出了它"，否则伪造一个 STATE_FLIPPED 就白拿豁免。
//   - Adapter 名称同样不可靠：适配器只管抓取，不负责声明领域事件；
//     分类依据是**生产者代码路径写下的 producer 标记**，不是 `source.adapter`。
//
// 于是分类输入是 (type, producer)：
//   - type 必须是已知的结构性类型；
//   - producer 必须属于登记过的结构映射（开播边沿 / 期限对账 / 期限到点）；
//   - 两者缺一 → CONTENT。未知类型一律 CONTENT（不享受豁免）。
//
// 历史行（Phase 2 之前写入，producer 为 NULL）用**显式兼容规则**读取：已知结构性类型
// 按 STRUCTURAL 处理，避免老的开播/期限事件在升级后突然失去保护。该规则只用于读旧行，
// 新写入必须带 producer（缺 producer 的新行同样会落到兼容分支，因此生产入口已全部改齐）。

export const EVENT_CLASS = Object.freeze({ STRUCTURAL: 'structural', CONTENT: 'content' });

/** 结构性类型：只有这些类型**可能**成为 STRUCTURAL（还要看 producer）。 */
export const STRUCTURAL_TYPES = Object.freeze([
  'STATE_FLIPPED',
  'DEADLINE_ADDED', 'DEADLINE_DUE', 'DEADLINE_MOVED', 'DEADLINE_REMOVED'
]);

/**
 * 生产者标记：由产出领域事件的代码路径写下，不由类型、也不由适配器名推断。
 *   live-status-edge   → service.checkOnce 里适配器边沿判定成立（开播/下播状态翻转）
 *   deadline-reconcile → 期限对账产出新增/改期/消失
 *   deadline-due       → 到点扫描产出 DEADLINE_DUE
 */
export const PRODUCERS = Object.freeze({
  CONTENT_DIFF: 'content-diff',
  LIVE_STATUS_EDGE: 'live-status-edge',
  DEADLINE_RECONCILE: 'deadline-reconcile',
  DEADLINE_DUE: 'deadline-due'
});

export const STRUCTURAL_PRODUCERS = Object.freeze([
  PRODUCERS.LIVE_STATUS_EDGE, PRODUCERS.DEADLINE_RECONCILE, PRODUCERS.DEADLINE_DUE
]);

/** 分类依据（写进返回值，便于诊断与审计，不影响判定）。 */
export const CLASS_BASIS = Object.freeze({
  TYPE_AND_PRODUCER: 'type+producer',
  LEGACY_TYPE_FALLBACK: 'legacy-type-fallback',
  TYPE_NOT_STRUCTURAL: 'type-not-structural',
  PRODUCER_NOT_STRUCTURAL: 'producer-not-structural'
});

/**
 * 解析事件类别。
 * @param {{type?: string, producer?: string|null}} event
 * @returns {{eventClass: 'structural'|'content', basis: string}}
 */
export function classifyEvent(event = {}) {
  const type = String(event?.type ?? '');
  const producer = String(event?.producer ?? '');
  if (!STRUCTURAL_TYPES.includes(type)) return { eventClass: EVENT_CLASS.CONTENT, basis: CLASS_BASIS.TYPE_NOT_STRUCTURAL };
  if (!producer) return { eventClass: EVENT_CLASS.STRUCTURAL, basis: CLASS_BASIS.LEGACY_TYPE_FALLBACK };
  if (!STRUCTURAL_PRODUCERS.includes(producer)) return { eventClass: EVENT_CLASS.CONTENT, basis: CLASS_BASIS.PRODUCER_NOT_STRUCTURAL };
  return { eventClass: EVENT_CLASS.STRUCTURAL, basis: CLASS_BASIS.TYPE_AND_PRODUCER };
}

/** 只要类别（大多数调用方只需要这个）。 */
export function classOf(event = {}) {
  return classifyEvent(event).eventClass;
}

/** 结构性事件的唯一判定入口：分析层、投递层、Store 兜底都从这里取。 */
export function isStructural(event = {}) {
  return classOf(event) === EVENT_CLASS.STRUCTURAL;
}
