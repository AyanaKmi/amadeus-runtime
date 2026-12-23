// Single source for Tool metadata declarations shared by backend registry/
// management projections and renderer display helpers. Pure declarations only.

export const TOOL_CATEGORY_META = Object.freeze({
  messaging: Object.freeze({ name: '消息发送', icon: '💬', description: '发送文字、表情、戳一戳等' }),
  sticker: Object.freeze({ name: '表情管理', icon: '😀', description: '收藏、查看、备注表情包' }),
  query: Object.freeze({ name: '消息查询', icon: '🔍', description: '查看历史消息、成员列表等' }),
  memory: Object.freeze({ name: '记忆系统', icon: '🧠', description: '记录和查询对群友的长期印象' }),
  web: Object.freeze({ name: '联网搜索', icon: '🌐', description: '搜索网页、抓取内容' }),
  knowledge: Object.freeze({ name: '知识库', icon: '📚', description: '检索本地知识库并注入上下文' }),
  media: Object.freeze({ name: '媒体理解', icon: '🎞️', description: '视频抽帧、图片标注等' }),
  system: Object.freeze({ name: '系统反馈', icon: '⚙️', description: '向控制台反馈、结束会话等' })
});

// Projection fields of GET /api/tools (display/model metadata, not execution).
export const TOOL_API_FIELDS = Object.freeze([
  'id', 'name', 'description', 'category', 'icon', 'defaultEnabled',
  'requiresVision', 'requiresSearch', 'summary', 'limits', 'skillId'
]);

// Managed registry facts projected by src/capabilities/extensions/tool-management.js.
export const TOOL_MANAGED_FACT_FIELDS = Object.freeze([
  'category', 'defaultEnabled', 'requiresVision', 'requiresSearch',
  'skillId', 'requires', 'localCapability'
]);

export const TOOL_PRESENTATION_DEFAULT = Object.freeze({ name: '未知工具', cat: '其他', icon: '⚒' });

export const TOOL_DISPLAY_META = Object.freeze({
  send_message: Object.freeze({ name: '发消息', cat: '发言', icon: '💬' }),
  send_to: Object.freeze({ name: '发到指定会话', cat: '发言', icon: '📤' }),
  send_sticker: Object.freeze({ name: '发表情包', cat: '发言', icon: '🎴' }),
  send_poke: Object.freeze({ name: '戳一戳', cat: '发言', icon: '👆' }),
  send_image: Object.freeze({ name: '发网图', cat: '发言', icon: '🖼️' }),
  get_recent_messages: Object.freeze({ name: '翻聊天记录', cat: '查看', icon: '📜' }),
  get_message_detail: Object.freeze({ name: '看消息详情', cat: '查看', icon: '🔍' }),
  get_message_images: Object.freeze({ name: '看图片', cat: '查看', icon: '🖼️' }),
  get_active_members: Object.freeze({ name: '看活跃群友', cat: '查看', icon: '👥' }),
  get_chats: Object.freeze({ name: '看可用会话', cat: '查看', icon: '💬' }),
  get_day_summary: Object.freeze({ name: '看日摘要', cat: '查看', icon: '📅' }),
  read_forward: Object.freeze({ name: '展开转发', cat: '查看', icon: '📨' }),
  read_video: Object.freeze({ name: '看视频', cat: '查看', icon: '🎬' }),
  list_stickers: Object.freeze({ name: '列表情库', cat: '表情', icon: '📚' }),
  get_sticker_image: Object.freeze({ name: '看表情图', cat: '表情', icon: '🖼️' }),
  collect_sticker: Object.freeze({ name: '收藏表情', cat: '表情', icon: '⭐' }),
  sticker_note: Object.freeze({ name: '备注表情', cat: '表情', icon: '📝' }),
  memory_append: Object.freeze({ name: '记一条', cat: '记忆', icon: '🧠' }),
  memory_query: Object.freeze({ name: '查记忆', cat: '记忆', icon: '🧠' }),
  memory_remove: Object.freeze({ name: '删记忆', cat: '记忆', icon: '🧹' }),
  record_followup: Object.freeze({ name: '记录跟进', cat: '记忆', icon: '📝' }),
  record_need: Object.freeze({ name: '记录需求', cat: '记忆', icon: '📌' }),
  web_search: Object.freeze({ name: '联网搜索', cat: '联网', icon: '🌐' }),
  web_fetch: Object.freeze({ name: '抓网页', cat: '联网', icon: '🔗' }),
  corpus_search: Object.freeze({ name: '查语料', cat: '语料', icon: '📚' }),
  corpus_read: Object.freeze({ name: '读语料', cat: '语料', icon: '📖' }),
  corpus_topics: Object.freeze({ name: '语料主题', cat: '语料', icon: '🗂️' }),
  corpus_propose: Object.freeze({ name: '语料提案', cat: '语料', icon: '✍️' }),
  set_reminder: Object.freeze({ name: '设提醒', cat: '提醒', icon: '⏰' }),
  list_reminders: Object.freeze({ name: '查提醒', cat: '提醒', icon: '⏰' }),
  cancel_reminder: Object.freeze({ name: '取消提醒', cat: '提醒', icon: '🚫' }),
  check_holiday: Object.freeze({ name: '查节日', cat: '其他', icon: '🎉' }),
  report_feedback: Object.freeze({ name: '汇报反馈', cat: '其他', icon: '📣' }),
  finish: Object.freeze({ name: '结束本次', cat: '其他', icon: '🏁' }),
  runtime_info: Object.freeze({ name: '运行状态', cat: '其他', icon: '📊' }),
  tool_load: Object.freeze({ name: '按需加载', cat: '其他', icon: '🧰' })
});

export function toolDisplayMeta(name) {
  const key = typeof name === 'string' ? name : '';
  if (key && Object.hasOwn(TOOL_DISPLAY_META, key)) return TOOL_DISPLAY_META[key];
  return { ...TOOL_PRESENTATION_DEFAULT, name: key || TOOL_PRESENTATION_DEFAULT.name };
}
