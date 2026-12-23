// RuntimeFacts → L5 dynamic layer 段序与元数据共享核心。
//
// 只负责固定段落顺序、segment id/source/visibility/kind 与渲染器注入缝；
// 所有平台文案由宿主 bundle 提供（renderRoleSegment / renderUserOverlay /
// renderGuideBlock / renderProactiveNotice / sourcePriorityText）。共享核心不含
// 私人文案、语料、人设或配置读取。

/**
 * 按固定顺序把 RuntimeFacts 渲染成 L5 段落。
 *
 * @param {object} facts
 * @param {object} renderers
 * @param {Function} renderers.renderRoleSegment
 * @param {Function} renderers.renderUserOverlay
 * @param {Function} renderers.renderGuideBlock
 * @param {Function} renderers.renderProactiveNotice
 * @param {Function} renderers.sourcePriorityText
 * @param {object} [labels]
 */
export function renderDynamicLayersCore(facts, renderers = {}, labels = {}) {
  if (!facts || typeof facts !== 'object') {
    throw Object.assign(new Error('runtime facts required'), { code: 'PROMPT_FACTS_INVALID', status: 500 });
  }
  const {
    renderRoleSegment, renderUserOverlay, renderGuideBlock, renderProactiveNotice, sourcePriorityText
  } = renderers ?? {};
  const sourcePriorityLabel = labels.sourcePriorityLabel ?? '近况与来源优先级';
  const sourcesLabel = labels.sourcesLabel ?? '来源预加载清单（系统解析）';
  const segments = [];
  const push = (content, meta) => {
    if (!content) return;
    segments.push({
      role: 'user', visibility: 'chat', kind: 'runtime', editable: false, hidden: false,
      ...meta, content: String(content)
    });
  };
  const persona = facts.role?.persona ?? {};
  if (facts.role?.context) {
    push(facts.role.context, { id: 'dynamic.role', label: '当前角色（角色版本）', source: 'roles.projection', visibility: 'chat', kind: 'role' });
  } else if (!persona.layered && String(persona.trustedRoleText ?? persona.roleText ?? '').trim()) {
    push(renderRoleSegment(persona.trustedRoleText ?? persona.roleText), {
      id: 'dynamic.persona-role', label: '当前角色（人设）', source: 'persona.roleText', visibility: 'chat', kind: 'role'
    });
  }
  if (!persona.layered && persona.overlay?.text) {
    push(renderUserOverlay(persona.overlay), {
      id: 'dynamic.user-overlay', label: '用户表达偏好（不可信数据）', source: 'profile.userOverlay', visibility: 'owner', kind: 'personal'
    });
  }
  if (facts.stickers?.directory) {
    push(facts.stickers.directory, { id: 'dynamic.stickers', label: '可用表情包目录', source: 'sticker.library', visibility: 'chat', kind: 'stickers' });
  }
  if (facts.memory?.stable) {
    const stable = String(facts.memory.stable).startsWith('【稳定印象】');
    push(facts.memory.stable, {
      id: 'dynamic.memory', label: stable ? '稳定印象' : '相关成员印象', source: 'memory.impressions', visibility: 'chat', kind: 'memory'
    });
  }
  if (facts.memory?.crossChat) {
    push(facts.memory.crossChat, { id: 'dynamic.cross-chat-memory', label: '跨会话记忆（已授权）', source: 'profiles.crossChatMemory', visibility: 'owner-authorized', kind: 'memory' });
  }
  if (facts.history?.readBody) {
    push(facts.history.readBody, {
      id: 'dynamic.read', label: facts.history.anchored ? '已读聊天记录（锚点窗口）' : '已读聊天记录', source: 'store.history', visibility: 'chat', kind: 'history'
    });
  } else if (facts.history?.readEmptyText) {
    push(facts.history.readEmptyText, { id: 'dynamic.read-empty', label: '已读聊天记录', source: 'store.history', visibility: 'chat', kind: 'history' });
  }
  if (facts.history?.newReadBody) {
    push(facts.history.newReadBody, {
      id: 'dynamic.new-read', label: '新沉淀的已读消息', source: 'store.history', visibility: 'chat', kind: 'history'
    });
  }
  if (facts.identity?.block) {
    push(facts.identity.block, { id: 'dynamic.identity', label: '本轮身份与称呼', source: 'identity.request', visibility: 'chat', kind: 'identity' });
  }
  if (facts.memory?.recent) {
    push(facts.memory.recent, {
      id: 'dynamic.memory-recent', label: '近期变化', source: 'memory.impressions.recent', visibility: 'chat', kind: 'memory'
    });
  }
  if (facts.history?.quotedBody) {
    push(facts.history.quotedBody, { id: 'dynamic.quoted-history', label: '本轮引用的旧消息', source: 'store.history', visibility: 'chat', kind: 'history' });
  }
  if (facts.unread?.block) {
    push(facts.unread.block, { id: 'dynamic.unread', label: '本轮未读消息', source: 'store.unread', visibility: 'chat', kind: 'history' });
  }
  if (facts.memory?.newMembers) {
    push(facts.memory.newMembers, {
      id: 'dynamic.new-members', label: '新加入成员印象', source: 'memory.newMemberImpressions', visibility: 'chat', kind: 'memory'
    });
  }
  if (facts.participation?.activeTopic) {
    push(facts.participation.activeTopic, { id: 'dynamic.active-topic', label: '活跃模式话题锚点', source: 'chatActive.topic', visibility: 'chat', kind: 'active-topic' });
  }
  if (facts.participation?.personality) {
    push(facts.participation.personality, { id: 'dynamic.personality', label: '人格笔记与短期状态', source: 'roles.personality', visibility: 'chat', kind: 'self-report' });
  }
  if (facts.participation?.growth) {
    push(facts.participation.growth, { id: 'dynamic.growth', label: '有证据的关系认识', source: 'growth.insights', visibility: 'owner-authorized', kind: 'growth' });
  }
  if (facts.retrieval?.corpus) {
    push(facts.retrieval.corpus, { id: 'dynamic.corpus-hint', label: '语料检索线索', source: 'corpus.suggest', visibility: 'chat', kind: 'corpus' });
  }
  if (facts.retrieval?.contextHint) {
    push(facts.retrieval.contextHint, {
      id: 'dynamic.context-hint', label: '对话与资料线索', source: 'chat.context-resolver', visibility: 'chat', kind: 'corpus'
    });
  }
  if (facts.retrieval?.sourcePriority) {
    push(sourcePriorityText(), { id: 'dynamic.source-priority', label: sourcePriorityLabel, source: 'prompt.source-priority', visibility: 'chat', kind: 'corpus' });
  }
  if (facts.retrieval?.coverage) {
    push(facts.retrieval.coverage, { id: 'dynamic.coverage', label: '本地覆盖（事实）', source: 'chat.coverage', visibility: 'chat', kind: 'corpus' });
  }
  if (facts.retrieval?.sources) {
    push(facts.retrieval.sources, { id: 'dynamic.sources', label: sourcesLabel, source: 'chat.sources', visibility: 'chat', kind: 'corpus' });
  }
  push(renderGuideBlock({ taskStartGuidance: facts.guide?.taskStartGuidance }), {
    id: 'dynamic.guide', label: '本轮引导说明', source: 'prompt.guide', visibility: 'internal', kind: 'guide'
  });
  push(facts.clockText, { id: 'dynamic.time', label: '当前时间', source: 'runtime.clock', visibility: 'runtime', kind: 'time' });
  if (facts.proactive) {
    push(renderProactiveNotice(), { id: 'dynamic.proactive', label: '主动机会说明', source: 'orchestrator.proactive', visibility: 'internal', kind: 'guide' });
  }
  return segments;
}
