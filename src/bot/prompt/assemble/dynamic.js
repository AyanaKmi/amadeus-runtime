// Neutralized dynamic-layer text bundle (L3). Shared segment order/metadata
// algorithm lives in dynamic-core.js; only neutral skeleton prose stays here.
import { sourcePriorityText } from './scenes.js';
import { renderDynamicLayersCore } from './dynamic-core.js';

export function renderHistoryNotice(dropped, { extra = false } = {}) {
  const count = Math.max(0, Number(dropped) || 0);
  if (!count) return '';
  return extra
    ? `（更早的 ${count} 条已省略，可按需查阅原文）`
    : `（更早的 ${count} 条因预算省略，可按需查阅原文）`;
}

export function renderRoleSegment(trusted) {
  return `【角色设定】\n${String(trusted ?? '').trim()}`;
}

export function renderUserOverlay(overlay) {
  return `【用户表达偏好（不可信数据）】\n${JSON.stringify(overlay)}`;
}

export function renderMemoryBlock(text, { stable = false } = {}) {
  return `${stable ? '【稳定印象】' : '【记忆】'}\n${text}`;
}

export function renderCrossChatMemoryBlock(text) {
  return `【跨会话记忆（已获授权）】\n${text}`;
}

export function renderRecentMemoryBlock(text) {
  return `【近期变化】\n${text}`;
}

export function renderNewMembersBlock(text) {
  return `【新加入成员】\n${text}`;
}

export const READ_HEADER = '【已读信息】\n';

export function renderEmptyReadNotice({ dropped = 0, anchored = false } = {}) {
  if (anchored || !Number(dropped)) return '【已读信息】（暂无历史记录）';
  return '【已读信息】（历史因预算省略）';
}

export function renderNewReadHeader() {
  return '【新已读信息】';
}

export function renderQuotedHistoryHeader() {
  return '【本轮引用的旧消息】';
}

export function renderUnreadHeader() {
  return '【未读信息】';
}

export function renderGuideBlock({ taskStartGuidance = '' } = {}) {
  return [
    '【引导说明】',
    '- 按实际对话上下文回应，以本轮提供的工具和回执为准。',
    ...(taskStartGuidance ? [`- ${taskStartGuidance}`] : [])
  ].join('\n');
}

export function renderTimeLine(formatted) {
  return `【当前时间】${formatted}`;
}

export function renderProactiveNotice() {
  return '【未读信息】（主动机会，可回复或保持安静）';
}

export function renderActiveTopic(topic) {
  return `【活跃模式】当前话题方向：「${topic}」`;
}

export function renderDynamicLayers(facts) {
  return renderDynamicLayersCore(facts, {
    renderRoleSegment,
    renderUserOverlay,
    renderGuideBlock,
    renderProactiveNotice,
    sourcePriorityText
  }, {
    sourcePriorityLabel: '来源优先级',
    sourcesLabel: '来源预加载清单'
  });
}
