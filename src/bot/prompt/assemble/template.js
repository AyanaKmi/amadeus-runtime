// 用户 Prompt 模板：把 L4 里属于「主张」的文本从「事实」里切出来。
//
// 判据（评审稿 output/prompt-v1-minimal-20261201.md 第十节）：
//   删掉之后模型产生「事实性错误」或「功能缺失」→ 事实，留在 L4
//   删掉之后只是「变味」→ 主张，进用户模板（L3 尾部，可改可还原）
//
// 这里只做切分与标注，不生成新文案：原文由 prompt-scenes.js 产出，
// 切分靠稳定前缀匹配。前缀匹配不上会被记进 unmatched，由单元测试兜底 ——
// 改文案的人必须先更新这张表，这是有意为之的"响一声"。

import { behaviorBlocks } from './scenes.js';
import { buildStickerStrategyHint } from './sticker-strategy.js';
export { SCENE_BEHAVIOR_MODE, selectPromptTemplate } from './scene-contract.js';

/** 模板块：sourceId 对应 prompt-scenes 产出的段落 id。 */
export const TEMPLATE_BLOCKS = Object.freeze([
  {
    sourceId: 'behavior.anti-ai',
    key: 'anti-ai',
    title: '核心交流原则',
    mode: 'all'
  },
  {
    sourceId: 'behavior.conversation',
    key: 'conversation',
    title: '基础交流建议',
    mode: 'all'
  },
  {
    sourceId: 'behavior.speak-or-not',
    key: 'speak-or-not',
    title: '该说/不该说',
    mode: 'all'
  },
  {
    sourceId: 'behavior.group-rhythm',
    key: 'group-rhythm',
    title: '群聊节奏',
    mode: 'lines',
    // 0「群聊不是客服队列」与 5「一批消息里优先接 @/求助」留在事实侧：
    // 后者是注意力优先级，和 harness 判定回复对象的口径相关。
    lines: [
      '- 真人不会看到',
      '- 不要"别人说一句',
      '- 你刚说过话后',
      '- 学习群友的说话节奏',
      '- 别人聊得正热',
      '- 不要当群管家',
      '- 你只是群友之一'
    ]
  },
  {
    sourceId: 'behavior.private',
    key: 'private',
    title: '私聊规则',
    mode: 'lines',
    // 4「B 站链接默认给摘要」与 5「不要反问要不要下载」留在事实侧：
    // 绑定 bilibili_read 的产品行为，删了是功能缺失，不是风格变化。
    lines: [
      '- 这是你和对方的一对一私聊',
      '- 连续追问时接着上文说',
      '- 结合连续发来的消息',
      '- 这是你和对方的关系空间'
    ]
  },
  {
    sourceId: 'behavior.quote-and-at',
    key: 'quote',
    title: '引用与点名分寸',
    mode: 'lines',
    lines: ['- 判断标准：只有你这条消息', '- 普通对话、上下文唯一']
  },
  {
    sourceId: 'behavior.memory',
    key: 'memory',
    title: '记忆使用分寸',
    mode: 'lines',
    lines: ['- 每次扫一眼【记忆】']
  },
  {
    sourceId: 'behavior.stickers',
    key: 'sticker',
    title: '表情包时机',
    mode: 'lines',
    lines: ['- 合适时机：']
  },
  {
    sourceId: 'behavior.qq-format',
    key: 'qq-text',
    title: '纯文本排版',
    mode: 'lines',
    lines: [
      '- 小标题写判断',
      '- 先给量级',
      '- 删三类字',
      '- 并列事实',
      '- 正文不要写',
      '- 一条消息',
      '- 闲聊短句',
      '- 缺数据写'
    ]
  }
]);

const BY_SOURCE = new Map(TEMPLATE_BLOCKS.map((block) => [block.sourceId, block]));

/** 由配置生成、不给用户文本的行（目前只有表情包频率）。 */
export const PARAM_LINES = Object.freeze({
  'behavior.stickers': ['- 频率：']
});

const templateHeader = (title) => `【${title}】`;

function makeTemplateSegment(segment, block, content) {
  return {
    ...segment,
    id: `template.${block.key}`,
    label: block.title,
    source: 'prompt.template',
    kind: 'template',
    editable: true,
    templateKey: block.key,
    owner: 'template',
    content
  };
}

/**
 * 切分一个段落。
 * @returns {{ fact: object|null, template: object|null, unmatched: string[] }}
 */
export function splitPromptSegment(segment) {
  const block = BY_SOURCE.get(segment?.id);
  const content = typeof segment?.content === 'string' ? segment.content : '';
  if (!block || !content.trim()) return { fact: segment ?? null, template: null, unmatched: [] };

  if (block.mode === 'all') {
    return {
      fact: null,
      template: makeTemplateSegment(segment, block, content),
      unmatched: []
    };
  }

  const facts = [];
  const template = [];
  const unmatched = [];
  for (const line of content.split('\n')) {
    if (block.lines.some((prefix) => line.startsWith(prefix))) template.push(line);
    else facts.push(line);
  }
  if (!template.length) unmatched.push(`${block.sourceId}: no line matched the template table`);

  return {
    fact: facts.some((line) => line.trim())
      ? { ...segment, owner: 'fact', content: facts.join('\n') }
      : null,
    // 分段块的头留在事实侧，模板侧用块标题补一个，保证段落可读。
    template: template.length
      ? makeTemplateSegment(segment, block, [templateHeader(block.title), ...template].join('\n'))
      : null,
    unmatched
  };
}

/**
 * 把一组行为段拆成「事实段」与「模板段」。
 * 事实段保持原顺序；模板段按 TEMPLATE_BLOCKS 的声明顺序输出，保证装配稳定。
 *
 * overrides: { [key]: string } —— 用户改写过的块正文。
 *   - 键不存在 → 用默认文本；
 *   - 空串       → 用户明确删掉了这块，不装配；
 *   - 非空串     → 用用户文本整体替换（含块标题，编辑器里预填的就是完整正文）。
 */
export function splitBehaviorSegments(segments, overrides = null) {
  const factSegments = [];
  const byKey = new Map();
  const unmatched = [];
  const edited = [];
  const overridesOf = overrides && typeof overrides === 'object' ? overrides : null;
  for (const segment of Array.isArray(segments) ? segments : []) {
    const result = splitPromptSegment(segment);
    unmatched.push(...result.unmatched);
    if (result.fact) factSegments.push(result.fact);
    if (result.template) byKey.set(result.template.templateKey, result.template);
  }
  for (const block of TEMPLATE_BLOCKS) {
    const segment = byKey.get(block.key);
    if (!segment) continue;
    if (overridesOf && Object.hasOwn(overridesOf, block.key)) {
      const text = String(overridesOf[block.key] ?? '').trim();
      if (!text) { byKey.delete(block.key); edited.push({ key: block.key, mode: 'disabled' }); continue; }
      byKey.set(block.key, { ...segment, content: text, edited: true });
      edited.push({ key: block.key, mode: 'edited' });
    }
  }
  const templateSegments = TEMPLATE_BLOCKS
    .map((block) => byKey.get(block.key))
    .filter(Boolean);
  return { factSegments, templateSegments, unmatched, edited };
}

/** 模板块清单（控制台/检查器用）。 */
export function templateBlockCatalogue() {
  return TEMPLATE_BLOCKS.map((block) => ({ key: block.key, title: block.title, sourceId: block.sourceId }));
}

/**
 * 默认文本：编辑器里"原文"一栏的内容，也是用户点「还原」时回填的值。
 * 场景缺省用 group；私聊专属块在 group 下取不到，按空串返回。
 */
export function templateDefaults({ scene = 'group', participation = 'medium', personalityEnabled = false,
  stickerHint = buildStickerStrategyHint(1), visionEnabled = false, searchEnabled = true } = {}) {
  const { included } = behaviorBlocks({ scene, participation, personalityEnabled, stickerHint, visionEnabled, searchEnabled });
  const { templateSegments } = splitBehaviorSegments(included, null);
  const byKey = new Map(templateSegments.map((segment) => [segment.templateKey, segment.content]));
  return TEMPLATE_BLOCKS.map((block) => ({
    key: block.key,
    title: block.title,
    defaultText: byKey.get(block.key) ?? '',
    scene: block.sourceId === 'behavior.private' ? 'private' : 'shared'
  }));
}


