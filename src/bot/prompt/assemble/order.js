// L 层段落的显式装配顺序。
//
// 本表只负责“同一层内的物理先后”；段的语义桶、owner、稳定性仍由 prompt-plan.js
// 的注册表拥有。新增段落必须同时登记到 prompt-plan（身份/归属）与本表（顺序），
// 单测会检查两边没有孤儿。文本顺序由这里的 order 决定，不再依赖数组插入序、
// 对象键序或 Map 迭代序。新增段落必须先在本表登记（或由创建方显式带 order），
// 否则判 PROMPT_ASSEMBLY_INVALID。
// 契约见 docs/design/prompt-layers.md §3。

function assemblyInvalid(layerId, detail) {
  return Object.assign(new Error(`prompt layer ${layerId}: ${detail}`), {
    code: 'PROMPT_ASSEMBLY_INVALID',
    status: 500
  });
}

/**
 * 各层内显式顺序。当前值按既有文本顺序固定，用于保证迁移前后逐字节一致；
 * 调整顺序必须同时更新本表与字节对拍基线。
 */
export const PROMPT_SEGMENT_ORDER = Object.freeze({
  identity: Object.freeze({
    'identity.base': 10,
    'identity.role': 20
  }),
  safety: Object.freeze({
    'safety.core': 10,
    'safety.owner': 20
  }),
  tools: Object.freeze({
    'tools.expression': 10,
    'tools.protocol': 20,
    'scene.rules': 30,
    'scene.output': 40,
    'tools.owner-notes': 50,
    // 行为事实段：顺序即 prompt-scenes.behaviorBlocks 的 blocks 顺序。
    'behavior.memory': 100,
    'behavior.stickers': 110,
    'behavior.qq-media': 120,
    'behavior.qq-search': 130,
    'behavior.qq-forward': 140,
    'behavior.qq-format': 150,
    'behavior.speak-or-not': 160,
    'behavior.group-rhythm': 170,
    'behavior.quote-and-at': 180,
    'behavior.private': 190,
    // 这两段当前被拆到 personal 模板；保留登记，避免未来回到事实侧时缺序。
    'behavior.anti-ai': 200,
    'behavior.conversation': 210,
    'tools.skills-and-runtime': 250,
    'tools.optional-index': 260,
    'tools.admin-rules': 300
  }),
  'tools-tail': Object.freeze({
    'tools.skills-and-runtime': 10,
    'tools.optional-index': 20
  }),
  personal: Object.freeze({
    'personal.boundary': 10,
    'personal.note': 12,
    'personal.profile': 20,
    // personal.target-<QQ> 走前缀。
    'template.anti-ai': 100,
    'template.conversation': 110,
    'template.speak-or-not': 120,
    'template.group-rhythm': 130,
    'template.private': 140,
    'template.quote': 150,
    'template.memory': 160,
    'template.sticker': 170,
    'template.qq-text': 180
  }),
  dynamic: Object.freeze({
    'dynamic.role': 10,
    'dynamic.persona-role': 20,
    'dynamic.user-overlay': 30,
    'dynamic.stickers': 40,
    'dynamic.memory': 50,
    'dynamic.cross-chat-memory': 70,
    'dynamic.read': 80,
    'dynamic.read-empty': 90,
    'dynamic.new-read': 100,
    'dynamic.identity': 110,
    // 近期变化排在身份之后、引用历史之前：保持既有缓存前缀策略。
    'dynamic.memory-recent': 115,
    'dynamic.quoted-history': 120,
    'dynamic.unread': 130,
    'dynamic.new-members': 140,
    'dynamic.active-topic': 150,
    'dynamic.personality': 160,
    'dynamic.growth': 170,
    'dynamic.corpus-hint': 180,
    'dynamic.context-hint': 190,
    'dynamic.source-priority': 200,
    'dynamic.coverage': 210,
    'dynamic.sources': 220,
    'dynamic.guide': 230,
    'dynamic.time': 240,
    'dynamic.proactive': 250
  })
});

const PREFIX_ORDER = Object.freeze([
  Object.freeze({ prefix: 'personal.target-', order: 21 })
]);

export function resolveSegmentOrder(layerId, segmentId) {
  const table = PROMPT_SEGMENT_ORDER[layerId];
  if (!table) return null;
  const id = String(segmentId ?? '');
  if (Object.hasOwn(table, id)) return table[id];
  const prefixed = PREFIX_ORDER.find(entry => id.startsWith(entry.prefix));
  return prefixed ? prefixed.order : null;
}

/**
 * 给一层段落补齐显式 order 并稳定排序。
 *
 * - 段落自带 order 时优先使用（扩展点可显式声明）；
 * - 否则从注册表解析；
 * - 缺 order、同层重号或重 id 都判 PROMPT_ASSEMBLY_INVALID。
 */
export function orderPromptLayerSegments(layerId, segments = []) {
  const seenOrder = new Map();
  const seenId = new Set();
  const ordered = (Array.isArray(segments) ? segments : []).filter(Boolean).map((segment, index) => {
    const id = String(segment.id ?? '');
    if (!id) throw assemblyInvalid(layerId, `segment #${index} has no id`);
    if (seenId.has(id)) throw assemblyInvalid(layerId, `duplicate segment id ${id}`);
    seenId.add(id);
    const explicit = Number.isFinite(segment.order) ? segment.order : null;
    const order = explicit ?? resolveSegmentOrder(layerId, id);
    if (!Number.isFinite(order)) throw assemblyInvalid(layerId, `segment ${id} has no explicit order`);
    if (seenOrder.has(order)) {
      throw assemblyInvalid(layerId, `duplicate order ${order}: ${seenOrder.get(order)} / ${id}`);
    }
    seenOrder.set(order, id);
    return { ...segment, order };
  });
  return ordered.sort((left, right) => (
    left.order !== right.order
      ? left.order - right.order
      : String(left.id).localeCompare(String(right.id))
  ));
}

/** Skill / 附加段排序：priority 降序，同 priority 保持输入原序（稳定）。 */
export function orderPromptSections(sections, extraSections) {
  const extra = Array.isArray(extraSections) ? extraSections : [];
  return [...sections, ...extra]
    .map((x) => ({ priority: 50, ...x }))
    .map((x, i) => ({ ...x, __seq: i }))
    .sort((a, b) => (b.priority || 0) - (a.priority || 0) || a.__seq - b.__seq);
}
