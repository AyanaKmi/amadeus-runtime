// Prompt L 层装配：显式 order 排序、层文本拼接、精确区间与稳定摘要。
// 纯函数；不读配置、不读磁盘、不看时钟。层定义与校验见 ../contract/layers.js。
import { makePromptLayerSegment, promptLayerDef, promptLayerHeader } from '../contract/layers.js';
import { orderPromptLayerSegments } from './order.js';

// Composition layout is attached out-of-band (WeakMap keyed by the layer object)
// so snapshots/serialization keep the exact shape while range mapping can reuse
// the offsets already computed by composePromptLayer instead of rescanning text.
const layerLayouts = new WeakMap();

/**
 * 把层定义 + 段拼成实际文本。
 * 系统层：标题后单换行，段之间空行（与既有系统提示字节布局一致）。
 * 动态层：标题后空行，段之间空行（与既有用户提示布局一致）。
 * 隐藏段不进入文本，因此预览不会把被隐藏的私人正文送进 system/user 消息。
 */
export function composePromptLayer({ id, segments = [], extra = {} }) {
  const def = promptLayerDef(id);
  if (!def) throw new Error(`unknown prompt layer: ${id}`);
  const normalized = segments.filter(Boolean).map((segment) => (
    segment.__normalized ? segment : makePromptLayerSegment({ ...segment, role: segment.role || def.role })
  ));
  const visible = normalized.filter((segment) => !segment.hidden && segment.content.trim());
  const header = extra.headerText !== undefined ? String(extra.headerText) : promptLayerHeader(id);
  const gap = header ? def.headerGap : '';
  const text = visible.length
    ? `${header}${gap}${visible.map((segment) => segment.content).join('\n\n')}`
    : header;
  const hidden = normalized.filter((segment) => segment.hidden);
  const layer = {
    ...def,
    ...extra,
    segments: normalized,
    hidden: extra.hidden === true || (normalized.length > 0 && visible.length === 0 && hidden.length > 0),
    hiddenReason: extra.hiddenReason || (hidden[0]?.hiddenReason ?? ''),
    text,
    chars: text.length,
    visibleChars: visible.reduce((sum, segment) => sum + segment.content.length, 0),
    segmentCount: normalized.length,
    visibleSegmentCount: visible.length
  };
  if (visible.length) {
    const spans = [];
    let cursor = header.length + gap.length;
    for (let index = 0; index < visible.length; index += 1) {
      if (index > 0) cursor += 2; // '\n\n' separator between visible segments
      const segment = visible[index];
      const end = cursor + segment.content.length;
      spans.push({ id: segment.id, start: cursor, end, chars: segment.content.length });
      cursor = end;
    }
    layerLayouts.set(layer, { text, spans });
  } else {
    layerLayouts.set(layer, { text, spans: [] });
  }
  return layer;
}

/**
 * 装配层：先按显式 order 排序并校验，再拼文本。
 * 预览、生产与会话快照都走这里；没有 order 的新段会直接失败，不允许靠插入序混过去。
 */
export function composeOrderedLayer({ id, segments = [], extra = {} }) {
  return composePromptLayer({ id, segments: orderPromptLayerSegments(id, segments), extra });
}

export function promptLayersText(layers) {
  return (layers || []).map((layer) => layer.text).filter(Boolean).join('\n\n');
}

/**
 * 段落 → 最终消息文本的字符区间（W2 精确来源映射）。
 *
 * 只做「精确出现」定位：按层顺序、层内段落顺序，在递增游标之后查找该段落正文的**原样**
 * 首次出现；查不到就不给区间（不做相似度、不跨段落猜测）。因此返回的每一段都是文本里
 * 真实存在、且与段落内容逐字符相同的区间。
 *
 * - `layers` 必须是生成 `text` 的那组层（含 header 与层间 `\n\n` 的同一组件），
 *   顺序错位只会让部分段落找不到区间，不会产生错误区间。
 * - 隐藏段与空段没有区间：它们本来就不在文本里。
 *
 * 返回 `Map<segmentId, { start, end, chars }>`；同一 id 重复出现时取第一处。
 */
export function promptLayerSegmentRanges(layers, text) {
  const ranges = new Map();
  const source = typeof text === 'string' ? text : '';
  if (!source) return ranges;
  const composed = composedLayerRanges(layers, source);
  if (composed) return composed;
  let cursor = 0;
  for (const layer of layers || []) {
    for (const segment of layer?.segments || []) {
      const content = typeof segment?.content === 'string' ? segment.content : '';
      if (!content || segment.hidden === true || !content.trim()) continue;
      if (ranges.has(segment.id)) continue;
      const start = source.indexOf(content, cursor);
      // 只接受游标之后的精确出现；找不到就跳过，后续段落继续从同一游标找。
      if (start < 0) continue;
      ranges.set(segment.id, { start, end: start + content.length, chars: content.length });
      cursor = start + content.length;
    }
  }
  return ranges;
}

/**
 * Reuse composePromptLayer's recorded offsets when `text` is exactly the
 * concatenation of those layers (verified once with startsWith). Order/text
 * mismatch falls back to the exact-occurrence scan above.
 */
function composedLayerRanges(layers, source) {
  if (!Array.isArray(layers) || !layers.length) return null;
  const offsets = [];
  let cursor = 0;
  let hasText = false;
  for (const layer of layers) {
    const layout = layer ? layerLayouts.get(layer) : null;
    if (!layout) return null;
    if (layout.text !== layer.text) return null;
    if (!layout.text) continue;
    if (hasText) {
      if (source.charCodeAt(cursor) !== 10 || source.charCodeAt(cursor + 1) !== 10) return null;
      cursor += 2;
    }
    if (!source.startsWith(layout.text, cursor)) return null;
    const base = cursor;
    for (const span of layout.spans) {
      offsets.push({ id: span.id, start: base + span.start, end: base + span.end, chars: span.chars });
    }
    cursor += layout.text.length;
    hasText = true;
  }
  if (!hasText || cursor !== source.length) return null;
  const ranges = new Map();
  for (const span of offsets) {
    if (ranges.has(span.id)) continue;
    ranges.set(span.id, { start: span.start, end: span.end, chars: span.chars });
  }
  return ranges;
}

/** 供 API/UI 使用的稳定摘要，不包含隐藏正文。 */
export function summarizePromptLayer(layer) {
  return {
    id: layer.id,
    index: layer.index,
    title: layer.title,
    role: layer.role,
    roleLabel: layer.roleLabel,
    scope: layer.scope,
    scopeLabel: layer.scopeLabel,
    purpose: layer.purpose,
    editMode: layer.editMode,
    editTarget: layer.editTarget,
    editLabel: layer.editLabel,
    editable: layer.editable === true,
    hidden: layer.hidden === true,
    hiddenReason: layer.hiddenReason || '',
    chars: layer.chars,
    visibleChars: layer.visibleChars,
    segmentCount: layer.segmentCount,
    visibleSegmentCount: layer.visibleSegmentCount,
    sources: [...new Set((layer.segments || []).filter((s) => !s.hidden).map((s) => s.source).filter(Boolean))],
    inheritance: layer.inheritance || [],
    segments: (layer.segments || []).map((segment) => ({
      id: segment.id,
      label: segment.label,
      source: segment.source,
      visibility: segment.visibility,
      kind: segment.kind,
      role: segment.role,
      editable: segment.editable === true,
      hidden: segment.hidden === true,
      hiddenReason: segment.hiddenReason || '',
      note: segment.note || '',
      ...(Number.isFinite(segment.order) ? { order: segment.order } : {}),
      ...(segment.provenance ? { provenance: { ...segment.provenance } } : {}),
      chars: segment.hidden ? 0 : segment.content.length,
      content: segment.hidden ? '' : segment.content
    })),
    text: layer.hidden ? '' : layer.text
  };
}
