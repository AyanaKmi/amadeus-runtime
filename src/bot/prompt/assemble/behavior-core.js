// 场景化行为块的固定装配规则共享核心。
//
// 只负责块顺序、作用域过滤、风格块 Owner 覆盖原因与 segment 形状；
// 每个块的标签与具体文案均由宿主 bundle 通过 labels/contents 注入。
// 共享核心不含平台提示、私有人设、语料或安全策略正文。

export const BEHAVIOR_BLOCK_DEFS = Object.freeze([
  Object.freeze({ id: 'behavior.conversation', scope: 'global' }),
  Object.freeze({ id: 'behavior.anti-ai', scope: 'global' }),
  Object.freeze({ id: 'behavior.memory', scope: 'global' }),
  Object.freeze({ id: 'behavior.stickers', scope: 'global' }),
  Object.freeze({ id: 'behavior.qq-media', scope: 'global' }),
  Object.freeze({ id: 'behavior.qq-search', scope: 'global' }),
  Object.freeze({ id: 'behavior.qq-forward', scope: 'global' }),
  Object.freeze({ id: 'behavior.qq-format', scope: 'global' }),
  Object.freeze({ id: 'behavior.speak-or-not', scope: 'group' }),
  Object.freeze({ id: 'behavior.group-rhythm', scope: 'group' }),
  Object.freeze({ id: 'behavior.quote-and-at', scope: 'group' }),
  Object.freeze({ id: 'behavior.private', scope: 'private' })
]);

/**
 * @param {{scene?: string, override?: string|null, labels?: object|null}} options
 * @param {Record<string, Function>} contents 每个块 id 对应的纯文本生成函数
 */
export function buildBehaviorAssembly({ scene = 'group', override = null, labels = null } = {}, contents = {}) {
  const included = [];
  const omitted = [];
  for (const block of BEHAVIOR_BLOCK_DEFS) {
    const builder = contents[block.id];
    const label = labels && Object.hasOwn(labels, block.id) ? String(labels[block.id]) : block.id;
    const content = typeof builder === 'function' ? builder() : '';
    // 只有风格类块可被 Owner 覆盖；其余块按场景过滤。
    const isStyle = block.id === 'behavior.anti-ai';
    const selected = false;
    const reasonCode = block.scope !== 'global' && block.scope !== scene ? 'scene-mismatch'
      : selected ? 'owner-template-override' : isStyle ? override : null;
    const segment = {
      id: block.id, label, source: 'prompt.behavior',
      visibility: 'global', kind: 'behavior', content, editable: false
    };
    if (reasonCode) omitted.push({ id: segment.id, label: segment.label, source: segment.source, reasonCode });
    else included.push(segment);
  }
  return { included, omitted };
}
