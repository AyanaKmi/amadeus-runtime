// Neutralized expression protocol skeleton (L3).
import { composeExpressionProtocol } from './expression-core.js';

const SHAPE_LINES = Object.freeze([
  '- 按需要选择文本或视觉表达，保持内容准确。'
]);

export function expressionProtocolText({ scene = 'group', visual = true } = {}) {
  return composeExpressionProtocol({ scene, visual }, {
    header: '【表达协议】',
    shapeLines: SHAPE_LINES,
    noVisualLine: '- 当前不能使用视觉表达，使用文本说明。',
    speechPrivate: '- 私聊：直接表达即可。',
    speechGroup: '- 群聊：按上下文选择性表达。',
    footerLine: '- 以工具实际结果为最终依据。'
  });
}
