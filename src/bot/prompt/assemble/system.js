// L1–L4 系统层装配：共享装配算法由 system-core.js 持有。
// 本模块只提供公开中性平台内容 bundle 与条件化文案，不读取配置、磁盘或 Skill Manager。
import { assembleSystemPromptLayersCore } from './system-core.js';
import { behaviorBlocks, securityRules, toolProtocolText } from './scenes.js';
import { splitBehaviorSegments } from './template.js';
import { expressionProtocolText } from './expression.js';
import { buildStickerStrategyHint } from './sticker-strategy.js';

// 当本轮工具投影确实没有 send_message 时，只条件化代码内置的
// 默认人设/默认表达协议中的调用指引；Owner/Profile 自定义正文不在此改写。
function conditionDefaultSendMessageGuidance(text) {
  return String(text ?? '')
    .replace(/想说的话先用 send_message 作为单独气泡发出，再单独发这张表情/g, '想说的话先直接输出回复正文，再单独发表情')
    .replace(/想说的话先用 send_message 作为单独气泡发出/g, '想说的话先直接输出回复正文')
    .replace(/用 send_message 传数组分成几条发/g, '直接分条说清楚')
    .replace(/（send_message 传数组）/g, '（直接分条发）')
    .replace(/用 send_message 传数组（每个元素一条）/g, '直接分成多条（每个元素一条）');
}

const CONDITIONED_SPEECH_GUIDANCE = '- 发言：需要回复用户时必须直接输出回复正文，结束本轮即送达，不要调用 finish 代替回复；只有确实决定不发言或等下一批消息时才调用 finish，summary 只给管理端看、不会发给对方、不要把回复写进 summary。当前工具定义缺少所需能力（例如没有联网搜索或网页读取工具）时直接说明限制，不要仅为确认工具是否存在而额外加载或查看工具目录。';

function conditionDefaultExpressionProtocol(text) {
  return String(text ?? '')
    .replace(/^- 发言：.*$/m, CONDITIONED_SPEECH_GUIDANCE)
    .replace(/，不用再调 send_message/g, '')
    .replace(/必须调用 send_message，正文不会自动发出。/g, '直接输出回复正文。');
}

function conditionDefaultToolProtocol(text) {
  return String(text ?? '').replace(
    '决定不发言时调用 finish，并在 summary 简述理由，例如等对方说完或这轮无需接话；不要仅靠不调用工具结束本轮。',
    '需要回复用户时直接输出回复正文，不要调用 finish 代替回复；只有确实决定不发言或等下一批消息时才调用 finish，summary 只给管理端看、不会发给对方、不要把回复写进 summary；不要仅靠不调用工具结束本轮。'
  );
}

function defaultIdentityLead({ botName, sceneText }) {
  return sceneText === 'private'
    ? `你是「${botName || 'Assistant'}」，正在参与一对一私聊。`
    : `你是「${botName || 'Assistant'}」，正在参与群聊。`;
}

const PLATFORM_DEFAULTS = Object.freeze({
  defaultIdentityLead,
  securityRules,
  expressionProtocolText,
  conditionDefaultExpressionProtocol,
  toolProtocolText,
  conditionDefaultToolProtocol,
  conditionDefaultSendMessageGuidance,
  behaviorBlocks,
  buildStickerStrategyHint,
  splitBehaviorSegments
});

export function assembleSystemPromptLayers(options = {}) {
  return assembleSystemPromptLayersCore(options, PLATFORM_DEFAULTS);
}
