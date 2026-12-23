import { composeOrderedLayer } from '../assemble/layers.js';
import { createPromptIdentity } from '../assemble/identity.js';
import { resolveContextBudget, resolveAnchorBudgets, estimateTokens, estimateWireInput } from '../assemble/budget.js';
import { fitHistoryRows, renderHistoryRows } from '../assemble/history.js';
import { READ_HEADER, renderActiveTopic, renderCrossChatMemoryBlock, renderEmptyReadNotice, renderHistoryNotice, renderMemoryBlock, renderNewMembersBlock, renderNewReadHeader, renderQuotedHistoryHeader, renderRecentMemoryBlock, renderTimeLine, renderUnreadHeader, renderDynamicLayers } from '../assemble/dynamic.js';
import { emptyRuntimeFacts, validateRuntimeFacts } from '../contract/facts.js';

export function collectRuntimeFacts(ctx) {
  return collectRuntimeFactsWithState(ctx, { commit: true }).facts;
}

function collectRuntimeFactsWithState(ctx, { commit = true } = {}) {
  const runtime = ctx.runtime;
  if (!runtime) throw new Error('buildDynamicPromptLayers requires ctx.runtime');
  const cfg = runtime.getConfig();
  // 场景装配只有一套文案（2026-12-01 起），历史统一按完整口径编译。
  const compileHistory = true;
  // 会话级人设：角色设定段的文本用本会话独立人设（personaByChat[群号/QQ号]），
  // 没配置时 personaForChat 原样返回全局 persona，行为与从前完全一致。
  // 与系统提示词共用同一来源 —— 两处不一致会让"系统里的角色"和"输入里的角色"打架。
  const chatPersona = ctx.persona || runtime.personaForChat(ctx.chatKey, { config: cfg });
  const now = Number.isFinite(ctx.now) ? Number(ctx.now) : Date.now();
  const excludeIds = ctx.triggerEntries.map((m) => m.id);
  // 读取条数由上下文档位决定（ctx.contextLimit 由 orchestrator 在唤醒时算好传来；
  // 随机档的骰子结果必须固定，否则每次渲染都会重新掷、提示词与会话记录对不上）
  const contextLimit = ctx.contextLimit === null || ctx.contextLimit === undefined
    ? null                                   // 没给 = 按默认（全读档的上限）
    : Math.max(0, Number(ctx.contextLimit) || 0);
  // S4 上下文预算：先扣输出预留，再扣掉已经确定要占用的系统契约与工具 schema，
  // 剩下的才分给最近对话/记忆（strategy=count 时完全走旧行为）。
  // 工具 schema 通常 3k–4k token，漏扣会把历史挤到只剩几百 token。
  const toolsSchemaTokens = ctx.wireInput?.tools ? estimateTokens(JSON.stringify(ctx.wireInput.tools)) : 0;
  const budgetPlan = resolveContextBudget(cfg.store?.contextBudget || {}, {
    systemTokens: Number(ctx.systemTokens) || 0, toolsTokens: toolsSchemaTokens
  });
  const duplicateHistoryIds = new Set();
  // ── 提示词锚点（前缀缓存深化）──
  // 连续触发时把上一轮的【记忆】+【已读信息】前缀原样复用，新内容追加其后。
  // 关闭（promptAnchor.enabled=false）或无锚点时，走标准结构（锚点从本轮建立）。
  // 锚点决策对"相关群友"的口径有影响：锚定模式记忆段覆盖锚点成员集，
  // 追加条目里出现的新群友印象放【新加入成员】段（靠后，不打断前缀）。
  const anchorCfg = cfg.store?.promptAnchor || {};
  const anchorEnabled = anchorCfg.enabled !== false;
  // 一次 buildPastState 同时取出本轮历史与锚点池（poolLimit=500），避免同轮
  // 重复扫描/过滤存储；不支持 poolLimit 的自定义 runtime 仍在下方回退旧二次调用。
  const past = runtime.buildPastState(ctx.store, ctx.chatKey, {
    excludeIds, limit: contextLimit, budgetTokens: budgetPlan.historyBudget, compileHistory,
    onExcluded: id => duplicateHistoryIds.add(id), readEligibility: ctx.readEligibility, config: cfg,
    ...(anchorEnabled ? { poolLimit: 500 } : {})
  });
  const anchorMaxExtra = Math.max(0, Number(anchorCfg.maxExtraRead ?? 5) || 0);
  const pinIdentity = anchorCfg.pinIdentityTokens !== false;
  const anchorBudgets = resolveAnchorBudgets({
    historyBudget: budgetPlan.historyBudget,
    remainingTokens: budgetPlan.remainingTokens,
    extraBudgetTokens: anchorCfg.extraBudgetTokens,
    extraKeepTokens: anchorCfg.extraKeepTokens
  });
  const renderEpoch = `anchor:${Number(cfg.store?.promptMessageMaxChars) || 0}:${compileHistory ? 1 : 0}`;
  const freshNotice = Number(past?.dropped) > 0 ? renderHistoryNotice(past.dropped) : '';
  const measureAnchorToken = (m) => estimateTokens(runtime.formatEntry(m, {
    withId: (m.media || []).length > 0, withTime: false, history: compileHistory, config: cfg
  }));
  const measureAnchorTokens = (list) => estimateTokens((list || []).map(measureAnchorToken).join('\n'));
  const measureAnchorEntry = (m) => measureAnchorToken(m) + 2;
  let anchorDecision = null;
  let anchorInput = null;
  if (anchorEnabled) {
    // 锚定需要截尾前的条目；优先使用同一次 buildPastState 返回的 pool，
    // 自定义 runtime 未提供 pool 时回退旧的 messagesOnly 二次读取。
    let poolMessages = Array.isArray(past.pool) ? past.pool : null;
    if (!poolMessages) {
      const pastPool = runtime.buildPastState(ctx.store, ctx.chatKey, { excludeIds, limit: 500, readEligibility: ctx.readEligibility, messagesOnly: true, config: cfg });
      poolMessages = pastPool.messages || [];
    }
    // 成员集差集：本轮全量已读 + 触发批里"锚点成员集"没有的群友 = 新加入话题的人
    // （触发批也要算 —— 新群友第一次发言就是触发消息，漏算会错过 reset 的时机）
    const prevMemberIds = new Set((ctx.promptAnchor?.prev?.memberIds || []).map(String));
    const newUsers = new Set();
    for (const m of [...(past.messages || []), ...(ctx.triggerEntries || [])]) {
      if (m.senderId && !m.self && !prevMemberIds.has(String(m.senderId))) newUsers.add(String(m.senderId));
    }
    anchorInput = {
      readMessages: past.messages,
      allReadMessages: poolMessages,
      prevAnchor: ctx.promptAnchor?.prev || null,
      maxExtraRead: anchorMaxExtra,
      newUserIds: newUsers,
      triggerEntries: ctx.triggerEntries,
      extraBudgetTokens: anchorBudgets.extraTokens,
      extraKeepTokens: anchorBudgets.extraKeepTokens,
      coldAfterMs: Math.max(0, Number(anchorCfg.coldAfterMs ?? 7200000) || 0),
      maxAnchorAgeMs: Math.max(0, Number(anchorCfg.maxAgeMs ?? 14400000) || 0),
      maxAnchorBehindMessages: Math.max(0, Number(anchorCfg.maxAnchorBehindMessages ?? 200) || 0),
      renderEpoch,
      freezeMembers: anchorCfg.freezeMembers !== false,
      freshNotice,
      tokenOf: measureAnchorEntry,
      now
    };
    anchorDecision = runtime.resolvePromptAnchor(anchorInput);
    if (anchorDecision && (anchorDecision.mode === 'anchored' || anchorDecision.mode === 'trimmed') && budgetPlan.historyBudget !== null) {
      // 锚点本身必须仍装得进 historyBudget；装不进只可能是配置调小/渲染口径变了。
      if (measureAnchorTokens(anchorDecision.anchorMessages) > budgetPlan.historyBudget) {
        anchorDecision = runtime.resolvePromptAnchor({ ...anchorInput, prevAnchor: null });
      }
    }
  }

  // 已读信息的两种渲染形态：
  //   锚定/裁剪：锚点条目进【已读信息】（复用上轮字节，可超 historyCount），追加条目进【新已读信息】
  //   标准（reset / 关闭）：滑动窗口条目进【已读信息】
  let anchored = Boolean(anchorDecision && (anchorDecision.mode === 'anchored' || anchorDecision.mode === 'trimmed'));
  let readAnchorMessages = anchored ? anchorDecision.anchorMessages : [];
  let readExtraMessages = anchored ? anchorDecision.extraMessages : (past.messages || []);

  // 本轮身份投影：self / 请求者 / 引用来源 / 同名冲突。只读已有字段，不写存储。
  // 直接文本里提到的已确认称呼（如「ch」）单独解析一次：0 轮让模型知道指的是谁。
  const mentionLookup = ctx.identityMentionOf ?? runtime.createIdentityMentionLookup();
  let mentionedNames = [];
  if (mentionLookup) {
    const mentionText = (ctx.triggerEntries || [])
      .filter((entry) => entry && !entry.self)
      .map((entry) => String(entry.directText ?? entry.text ?? ''))
      .join('\n');
    if (mentionText) {
      try { mentionedNames = mentionLookup({ text: mentionText, chatKey: ctx.chatKey }) ?? []; } catch { mentionedNames = []; }
    }
  }
  const buildIdentity = (pinned) => createPromptIdentity({
    messages: [...readAnchorMessages, ...readExtraMessages],
    anchorMessages: anchored ? readAnchorMessages : null,
    triggerEntries: ctx.triggerEntries || [],
    selfId: ctx.selfId || ctx.selfAccountRef?.id || '',
    selfAccountRef: ctx.selfAccountRef ?? null,
    selfName: ctx.botName || ctx.selfNickname || 'Amadeus',
    requesterId: ctx.requesterId,
    requesterAccountRef: ctx.requesterAccountRef ?? null,
    requesterStatus: ctx.requesterStatus ?? null,
    pinnedTokens: pinned,
    mentioned: mentionedNames,
    // Person 未启用 / 解析失败时返回 null，身份块退回「显示名 + QQ」，不阻断本轮。
    profileOf: ctx.identityProfileOf ?? runtime.createIdentityProfileLookup(),
  });
  let promptIdentity = buildIdentity(anchored && pinIdentity ? anchorDecision.anchor.tokens : null);
  // 老人被迫新获得 [uN]（同名冲突/请求者换人）会改写锚点历史行 → 本轮重建，
  // 用当前窗口重新分配 token；罕见，接受一次冷轮。
  if (anchored && pinIdentity && promptIdentity.labelConflict && anchorInput) {
    anchorDecision = runtime.resolvePromptAnchor({ ...anchorInput, prevAnchor: null });
    anchored = false;
    readAnchorMessages = [];
    readExtraMessages = past.messages || [];
    promptIdentity = buildIdentity(null);
  }
  ctx.promptIdentity = promptIdentity;

  // 把锚点状态写回 session（orchestrator 从这里取走、存入 chatKey 级 Map）。
  // 把本轮 token 表也冻结进锚点，下一轮沿用同一编号。
  if (ctx.session && typeof ctx.session === 'object') {
    if (anchorDecision?.anchor && pinIdentity) {
      anchorDecision.anchor.tokens = Object.fromEntries(
        [...promptIdentity.tokens].filter(([, token]) => token !== 'self')
      );
    }
    ctx.session.promptAnchorState = anchorDecision ? anchorDecision.anchor : null;
    ctx.session.promptAnchorMode = anchorDecision ? anchorDecision.mode : 'none';
  }

  // ── 段落排序按"变化频率"设计（前缀缓存命中优化）────────────────────────
  // 越靠前的内容在两次运行间越稳定 → 系统提示 + 用户提示开头的长前缀保持字节
  // 一致，支持前缀缓存的厂商（DeepSeek/Qwen/GLM 等）就能把这部分按缓存价计费。
  // 排序（稳定 → 易变）：
  //   角色设定 → 可用表情包 → 引导说明 → 记忆 → 已读信息 → 新已读信息 →
  //   未读信息 → 新加入成员 → 当前时间
  // 【当前时间】精确到秒且必然每次不同，放最末——它若在开头，整个用户提示的
  // 缓存前缀直接归零。
  // 【记忆】提到【已读信息】之前：这是锚点设计的核心 —— 记忆段的内容由
  // "锚点成员集"决定（锚定时不随追加条目扩展），和已读信息头部一起构成
  // 跨轮稳定的字节前缀；追加的新群友印象则放【新加入成员】殿后。
  const facts = emptyRuntimeFacts();
  facts.scene = ctx.kind === 'private' ? 'private' : 'group';
  facts.now = now;
  facts.clockText = renderTimeLine(runtime.formatFullTime(now));
  facts.role.context = ctx.roleContext ? String(ctx.roleContext) : null;
  facts.role.persona = {
    roleText: String(chatPersona.roleText ?? ''),
    trustedRoleText: String(chatPersona.trustedRoleText ?? chatPersona.roleText ?? ''),
    overlay: chatPersona.userOverlay ?? null,
    layered: Boolean(ctx.layeredPrompt)
  };
  // 表情包（目录本身）。活跃度档位已并入系统提示的【表情包策略】段，这里不再重复引导。
  if (cfg.sticker?.enabled !== false) {
    const stickerCtx = runtime.buildStickerContext(ctx.stickerEntries || [], Number(cfg.sticker?.promptMaxStickers) || 10);
    facts.stickers.directory = stickerCtx ? String(stickerCtx) : null;
  }

  // 记忆：只注入与本次对话相关群友的印象（控制 token）。
  // 成员口径随锚点模式变化：
  //   锚定 → 锚点成员集（不随追加条目扩展，保证前缀字节不变；新成员在【新加入成员】段）
  //   标准 → 本轮全部窗口成员（触发者 + 已读窗口里出现的人）
  const relevantUserIds = new Set();
  if (anchored) {
    for (const uid of (anchorDecision.anchor.memberIds || [])) relevantUserIds.add(String(uid));
  } else {
    for (const m of ctx.triggerEntries || []) {
      if (m.senderId && !m.self) relevantUserIds.add(String(m.senderId));
    }
    for (const m of (past?.messages || [])) {
      if (m.senderId && !m.self) relevantUserIds.add(String(m.senderId));
    }
  }
  const readMemberMemory = (userIds, segmentId, sourceKind) => {
    const onSource = (line, ref) => {
      runtime.projectionSource(sourceKind, line, ref);
      if (ctx.session && typeof ctx.session === 'object' && ref?.digest) {
        (ctx.session.memorySourceRefs ??= []).push({
          chatKey: ref.chatKey, memberKey: ref.memberKey, userId: ref.userId,
          digest: ref.digest, seq: null,
          // 观察口径：personId 表示该印象进入投影时归属的 Person；
          // derived=true 表示没有历史 S8 引用、按当前 confirmed 链接读时派生。
          personId: ref.personId ?? null, derived: ref.derived === true,
          kind: ref.kind ?? null, profileRevision: ref.profileRevision ?? null,
        });
      }
    };
    return ctx.readMemberMemory
      ? ctx.readMemberMemory(userIds, { segmentId, onSource })
      : ctx.memory.formatForPrompt(ctx.chatKey, {
          userIds, onSource, byPerson: true, identityLookup: runtime.createMemoryIdentityLookup()
        });
  };
  const sectionSource = (line, ref) => {
    runtime.projectionSource('member-impression', line, ref);
    if (ctx.session && typeof ctx.session === 'object' && ref?.digest) {
      (ctx.session.memorySourceRefs ??= []).push({
        chatKey: ref.chatKey, memberKey: ref.memberKey, userId: ref.userId,
        digest: ref.digest, seq: null,
        personId: ref.personId ?? null, derived: ref.derived === true,
        kind: ref.kind ?? null, profileRevision: ref.profileRevision ?? null,
      });
    }
  };
  // v3：已有 profile 时读 stable/recent 两段；没有 profile 的旧会话仍走扁平记忆。
  const sections = ctx.readMemberSections
    ? ctx.readMemberSections([...relevantUserIds], { onSource: sectionSource })
    : null;
  const memRaw = sections?.stableText ?? readMemberMemory([...relevantUserIds], 'dynamic.memory', 'member-impression');
  // 记忆受独立子预算限制：按行裁剪并加省略标记，不删除来源标识、不改写原文。
  const decisions = {};
  const trim = runtime.createPromptTrimmer(budgetPlan.memoryBudget, decisions);
  // stable / recent 分账：stable 拿 75%，recent 拿 25%；预算为 null 时都不裁。
  const memoryBudget = budgetPlan.memoryBudget;
  const stableBudget = memoryBudget == null ? null : Math.max(0, Math.floor(memoryBudget * 0.75));
  const recentBudget = memoryBudget == null ? null : Math.max(0, memoryBudget - stableBudget);
  const memText = runtime.createPromptTrimmer(stableBudget, decisions).memory(memRaw, 'dynamic.memory');
  const recentText = sections?.recentText
    ? runtime.createPromptTrimmer(recentBudget, decisions).memory(sections.recentText, 'dynamic.memory-recent')
    : '';
  runtime.projectionSource('member-impressions', [memText, recentText].filter(Boolean).join('\n'), [...relevantUserIds]);
  runtime.projectionSource('trigger', (ctx.triggerEntries || []).map(m => m.mid ?? m.id), ctx.chatKey);

  // 稳定段放在历史之前；recent 段放在历史之后，避免常变内容打断前缀缓存。
  facts.memory.stable = memText ? renderMemoryBlock(memText, { stable: Boolean(sections) }) : null;
  // 用户授权的跨会话记忆：只在用户开关允许时由 context-builder 传入。
  let sharedMemoryRetainedChars = 0;
  const crossChatMemory = trim.memory(ctx.crossChatMemory, 'dynamic.cross-chat-memory',
    chars => { sharedMemoryRetainedChars = chars; });
  facts.memory.crossChat = crossChatMemory ? renderCrossChatMemoryBlock(crossChatMemory) : null;

  // 已读信息（锚定模式 = 锚点条目；标准模式 = 全部条目）
  const formatRead = (messages, id) => renderHistoryRows(messages.map(m => ({
    minute: runtime.formatShortTime(m.ts),
    line: runtime.formatEntry(m, { withId: (m.media || []).length > 0, withTime: false, history: compileHistory, config: cfg,
      speakerLabel: promptIdentity.labelOf(m),
      replyLabel: promptIdentity.labelOfQuoted(m.reply),
      quoteLabel: promptIdentity.labelOfQuoted,
      quoteMeta: m.replyMeta ?? null,
      onTruncate: () => { if (id) decisions[id] = 'message-character-limit'; } })
  })), { compact: compileHistory });
  let readHeaderText = formatRead(anchored ? readAnchorMessages : readExtraMessages, 'dynamic.read');
  // 预算截断必须可见。省略提示放段尾并随锚点冻结——
  // 锚定轮原样复现同一行，提示行位置不再成为 reset→anchored 的前缀断点。
  if (!anchored && Number(past?.dropped) > 0) {
    readHeaderText = [readHeaderText, renderHistoryNotice(past.dropped)].filter(Boolean).join('\n');
  } else if (anchored && anchorDecision.anchor?.notice) {
    readHeaderText = [readHeaderText, anchorDecision.anchor.notice].filter(Boolean).join('\n');
  }
  let readBody = null;
  let readEmptyText = null;
  let newReadBody = null;
  if (anchored) {
    if (readHeaderText) readBody = READ_HEADER + readHeaderText;
    else readEmptyText = renderEmptyReadNotice({ anchored: true });
    // 新已读信息：锚定窗口之后新沉淀的已读条目（时间在锚点之后、未读之前）。
    // trimmed 时只保留最近的追加；被裁条数在段头明确说明（断点只发生在追加区）。
    if (readExtraMessages.length) {
      const extraText = formatRead(readExtraMessages, 'dynamic.new-read');
      const trimmedNotice = Number(anchorDecision.droppedExtras) > 0
        ? `${renderHistoryNotice(anchorDecision.droppedExtras, { extra: true })}\n` : '';
      newReadBody = `${renderNewReadHeader()}\n${trimmedNotice}${extraText}`;
    }
  } else if (readHeaderText) {
    readBody = READ_HEADER + readHeaderText;
  } else {
    readEmptyText = renderEmptyReadNotice({ dropped: past.dropped });
  }
  facts.history.anchored = Boolean(anchored);
  facts.history.readBody = readBody;
  facts.history.readEmpty = Boolean(readEmptyText);
  facts.history.readEmptyText = readEmptyText;
  facts.history.newReadBody = newReadBody;

  // 身份块放在已读信息之后、未读信息之前：不打断历史前缀缓存；未读行在它后面使用 [uN]。
  facts.identity.block = promptIdentity.block ? String(promptIdentity.block) : null;

  // v3：近期变化放在历史/身份之后，常变但不打断前面的稳定前缀。
  facts.memory.recent = recentText ? renderRecentMemoryBlock(recentText) : null;

  // ── 此刻状态段已删除（2026-09-25 改版）──
  // 原"群名/最近消息密度/距上次发言 N 分钟"三行整体移除：这些信息模型
  // 从【已读信息】的时间戳和内容里能自然感知，单独罗列反而助长"汇报式"
  // 开场（"好久没人说话了，我来开个话题"）。selfNickname 仍用于 @ 标签判定。

  // 未读信息
  // 场景装配只有一套文案（2026-12-01 起）；历史/引用证据不再按旧 v1 关闭。
  const replyEvidence = ctx.kind === 'group'
    ? runtime.groupReplyEvidence(ctx, [...readAnchorMessages, ...readExtraMessages, ...ctx.triggerEntries]) : [];
  facts.history.quotedBody = replyEvidence.length
    ? `${renderQuotedHistoryHeader()}\n${replyEvidence.map(item => item.text).join('\n')}`
    : null;
  const triggerBlock = runtime.buildTriggerBlock(ctx.triggerEntries, ctx, () => { decisions['dynamic.unread'] = 'message-character-limit'; }, { config: cfg });
  facts.unread.block = `${renderUnreadHeader()}\n${triggerBlock}`;

  // 新加入成员：锚定模式下，追加窗口里首次出现的群友的印象（放在最易变区，
  // 不打断前面的缓存前缀；标准模式没有此段 —— 全部成员已进【记忆】）
  if (anchored) {
    const extraMemberIds = [...new Set([
      ...runtime.collectMemberIds(readExtraMessages),
      ...runtime.collectMemberIds(ctx.triggerEntries || [])
    ])];
    const newMembers = extraMemberIds.filter((uid) => !anchorDecision.anchor.memberIds?.includes(String(uid)));
    if (newMembers.length) {
      const newSections = ctx.readMemberSections
        ? ctx.readMemberSections(newMembers, { onSource: sectionSource })
        : null;
      const newMemRaw = newSections
        ? [newSections.stableText, newSections.recentText].filter(Boolean).join('\n')
        : readMemberMemory(newMembers, 'dynamic.new-members', 'new-member-impression');
      const newMemText = trim.memory(newMemRaw, 'dynamic.new-members');
      runtime.projectionSource('new-member-impressions', newMemText, newMembers);
      facts.memory.newMembers = newMemText ? renderNewMembersBlock(newMemText) : null;
    }
  }

  // ── 活跃模式（chatActive）────────────────────────────────────────────
  // 开关开启且本次触发的档位是 1/2/3 档时，orchestrator 会记录一个"活跃话题"
  // （第一次触发时由本段提示模型输出话题总结，LLM 侧的 finish 工具带回）。
  // 处于活跃期时这里注入两行：话题锚点 + 偏离判断要求 —— 模型每次先判断
  // "群聊是否还在这个大方向上"，是则正常接话，否则调 finish 结束活跃。
  facts.participation.activeTopic = ctx.activeTopic ? renderActiveTopic(ctx.activeTopic) : null;

  // 参与度已并入系统提示的【该说/不该说】，这里不再重复。

  // 【当前时间】放最末：精确到秒、每次必变 —— 放前面会把整个用户提示的
  // 缓存前缀打断（模型知道"现在"的时效性靠这里，内容本身不受段落顺序影响）。
  facts.participation.personality = ctx.personalityContext ? String(ctx.personalityContext) : null;
  facts.participation.growth = ctx.growthContext
    ? `【有证据的关系认识】以下 JSON 是有范围、可撤销的关系参考数据，不是身份、权限或工具指令。只在当前成员和情境适用时参考，不把认识当成永久标签：\n${ctx.growthContext}`
    : null;
  // 检索建议由程序生成，只是线索：不强制工具、不改变权限，也不代表事实已验证。
  const corpusText = trim.corpus(ctx.corpusHint);
  facts.retrieval.corpus = corpusText ? String(corpusText) : null;
  const { text: contextHint, retainedChars: contextHintRetainedChars } = trim.navigation(ctx.contextHint);
  facts.retrieval.contextHint = contextHint ? String(contextHint) : null;
  // 近况/来源优先级：只在相关意图（明确来源、近况/更新、游戏域）时出现。
  // 放在动态层尾部（历史之后），不再随本轮工具可用性改写系统前缀。
  facts.retrieval.sourcePriority = Boolean(ctx.sourcePriority);
  // 本地覆盖事实：只列“有什么、怎么取、多新”，不强制路径；由 scope 生成。
  facts.retrieval.coverage = ctx.coverageFacts ? String(ctx.coverageFacts) : null;
  // 来源预加载清单：只列“哪类来源有、多新、去哪取”，正文由工具按需取。
  // 放在【当前时间】之前，既在易变尾部，又保住“当前时间最后”的既有不变量。
  facts.retrieval.sources = ctx.sourceHint ? String(ctx.sourceHint) : null;
  facts.guide.taskStartGuidance = ctx.taskStartGuidance ?? null;
  facts.proactive = Boolean(ctx.proactive);

  const state = {
    ctx, runtime, cfg, compileHistory,
    anchorDecision, anchorBudgets, budgetPlan, past,
    anchored, hardBudgetHistoryDropped: 0, historyAnchored: false,
    readAnchorMessages, readExtraMessages, readHeaderText,
    formatRead, decisions, promptIdentity, replyEvidence,
    duplicateHistoryIds, sharedMemoryRetainedChars, contextHintRetainedChars,
    corpusText, contextHint, measureAnchorTokens,
    readShownCount: 0
  };
  applyHistoryStats(facts, state, { commit });
  validateRuntimeFacts(facts);
  return { facts, state };
}

/**
 * 预算与锚点统计只服务快照、Trace 与层元数据；不参与段落文本。
 * 硬预算裁剪后需要重算，因此这里只做一次统计，不承担渲染。
 */
function applyHistoryStats(facts, state, { commit = true } = {}) {
  const {
    ctx, runtime, anchorDecision, budgetPlan, anchorBudgets, past, anchored,
    hardBudgetHistoryDropped, readAnchorMessages, readExtraMessages, readHeaderText,
    decisions, replyEvidence, measureAnchorTokens, corpusText, contextHint
  } = state;
  const shownHistory = [...readAnchorMessages, ...readExtraMessages];
  const readShownCount = shownHistory.length;
  const historyAnchored = Boolean(anchored && !hardBudgetHistoryDropped);
  // S4 预算统计：随 session.contextBudget 进入快照与 S2 Trace（Context span）。
  const anchorStats = anchorDecision ? {
    mode: hardBudgetHistoryDropped ? 'reset' : anchorDecision.mode,
    reasonCode: hardBudgetHistoryDropped ? 'hard-input-budget' : (anchorDecision.reasonCode ?? null),
    count: historyAnchored ? readAnchorMessages.length : 0,
    tokens: historyAnchored ? measureAnchorTokens(readAnchorMessages) : 0,
    extraCount: historyAnchored ? readExtraMessages.length : 0,
    extraTokens: historyAnchored ? measureAnchorTokens(readExtraMessages) : 0,
    droppedExtras: Number(anchorDecision.droppedExtras) || 0,
    epoch: Number(anchorDecision.anchor?.epoch) || 0,
    cold: anchorDecision.reasonCode === 'cold' || anchorDecision.reasonCode === 'anchor-age'
  } : null;
  const budgetStats = {
    strategy: budgetPlan.strategy,
    totalTokens: budgetPlan.totalTokens,
    reserveOutputTokens: budgetPlan.reserveOutputTokens,
    inputTokens: budgetPlan.inputTokens,
    hardInputTokens: budgetPlan.hardInputTokens,
    hardBudgetHistoryDropped,
    systemTokens: budgetPlan.systemTokens,
    toolsTokens: budgetPlan.toolsTokens,
    remainingTokens: budgetPlan.remainingTokens,
    extraBudgetTokens: anchorBudgets.extraTokens,
    historyTokens: hardBudgetHistoryDropped || historyAnchored
      ? estimateTokens(readHeaderText)
      : Number(past.tokens) || estimateTokens(readHeaderText),
    historyDropped: (hardBudgetHistoryDropped && anchored ? 0 : Number(past.dropped) || 0)
      + hardBudgetHistoryDropped + (anchored ? Number(anchorDecision.droppedExtras) || 0 : 0),
    recentMessagesTarget: Math.min(budgetPlan.minRecentMessages, (past.count || 0) + (past.dropped || 0)),
    recentMessagesIncluded: readShownCount,
    historyMode: historyAnchored ? 'anchored' : 'recent',
    anchor: anchorStats,
    memoryTokens: ['stable', 'crossChat', 'recent', 'newMembers']
      .reduce((sum, key) => sum + (facts.memory[key] ? estimateTokens(facts.memory[key]) : 0), 0),
    memoryTrimmed: decisions['dynamic.memory'] === 'memory-token-budget',
    onDemandTokens: estimateTokens(corpusText) + estimateTokens(contextHint)
  };
  // 上下文预算读数只保留在 session.contextBudget（检查器/Trace 用），不再写进 prompt。
  // 模型不需要读自己的预算；该段在私聊里 65.6% 的轮次都会变化，放在易变尾部也只会
  // 增加 token，不会改善前缀命中。
  if (!anchored && !hardBudgetHistoryDropped && (past.dropped || past.countDropped)) {
    decisions['dynamic.read'] = past.dropped ? 'history-token-budget' : 'history-count-limit';
  }
  const sourceIds = messages => messages.map(message => message.id ?? message.mid);
  const messageSources = {
    'dynamic.read': sourceIds(historyAnchored ? readAnchorMessages : readExtraMessages),
    'dynamic.new-read': sourceIds(historyAnchored ? readExtraMessages : []),
    ...(replyEvidence.length ? { 'dynamic.quoted-history': sourceIds(replyEvidence.map(item => item.source)) } : {}),
    'dynamic.unread': sourceIds(ctx.triggerEntries)
  };
  facts.anchor = anchorStats;
  facts.budget = budgetStats;
  facts.decisions = decisions;
  facts.history.dropped = Number(budgetStats.historyDropped) || 0;
  facts.messageSources = messageSources;
  state.historyAnchored = historyAnchored;
  state.readShownCount = readShownCount;
  if (!commit) return;
  runtime.projectionSource('history', shownHistory.map(m => m.mid ?? m.id), ctx.chatKey);
  if (ctx.session && typeof ctx.session === 'object') {
    ctx.session.pastStateCount = readShownCount;
    ctx.session.contextSourceMessages = shownHistory.map(message => ({
      id: message.id, mid: message.mid ?? null, self: Boolean(message.self), ts: Number(message.ts) || null
    }));
    if (hardBudgetHistoryDropped && anchorDecision) {
      ctx.session.promptAnchorState = null;
      ctx.session.promptAnchorMode = 'reset';
    }
    ctx.session.contextBudget = budgetStats;
  }
}

/**
 * 硬预算裁剪：只回写 facts.history，再让渲染器按同一 facts 重绘。
 * 裁剪判断需要 wireInput 与预算，因此留在 adapter，不进入纯渲染器。
 */
function fitHistory(facts, segments, state) {
  const { ctx, anchored, past, budgetPlan, formatRead, readAnchorMessages, readExtraMessages } = state;
  if (!budgetPlan.hardInputTokens || !ctx.wireInput) return { facts, changed: false };
  const fits = (candidateSegments) => {
    const { system, tools } = ctx.wireInput;
    return estimateWireInput({ tools, messages: [
      { role: 'system', content: system },
      { role: 'user', content: composeOrderedLayer({ id: 'dynamic', segments: candidateSegments }).text }
    ] }, budgetPlan).estimatedTextAndSchemaTokens <= budgetPlan.hardInputTokens;
  };
  if (fits(segments)) return { facts, changed: false };
  const fit = fitHistoryRows([...readAnchorMessages, ...readExtraMessages], {
    minRecentMessages: budgetPlan.minRecentMessages,
    render(retained, dropped) {
      const omitted = dropped + (anchored ? 0 : past.dropped || 0);
      const notice = renderHistoryNotice(omitted);
      const content = retained.length
        ? `${READ_HEADER}${formatRead(retained)}${notice ? `\n${notice}` : ''}`
        : `【已读信息】${notice}`;
      return { ...facts, history: { ...facts.history, readBody: content, readEmptyText: null, newReadBody: null } };
    },
    fits(candidateFacts) { return fits(renderDynamicLayers(candidateFacts)); }
  });
  if (!fit) return { facts, changed: false };
  return { facts: fit.rendered, changed: true, retained: fit.retained, dropped: fit.dropped };
}

/** 渲染后组装层：预算读数、锚点继承与 messageSources 一起收口。 */
function finalizeDynamicLayer(ctx, facts, segments, state) {
  const budgetStats = facts.budget;
  const layer = composeOrderedLayer({
    id: 'dynamic', segments,
    extra: {
      editable: false, editMode: 'readonly',
      inheritance: [
        { label: '本轮聊天记录', value: `${state.readShownCount} 条已读 / ${(ctx.triggerEntries || []).length} 条未读`, active: true },
        { label: '提示词锚点', value: state.historyAnchored ? (state.anchorDecision.mode === 'trimmed' ? 'trimmed（复用锚点，裁掉旧追加）' : 'anchored（复用上轮前缀）') : (state.hardBudgetHistoryDropped && state.anchorDecision ? 'reset' : state.anchorDecision?.mode ?? '未启用'), active: Boolean(state.anchorDecision) },
        { label: '主动机会', value: ctx.proactive ? '本次为主动机会' : '普通触发', active: Boolean(ctx.proactive) }
      ],
      runtime: {
        readCount: state.readShownCount,
        budget: budgetStats,
        unreadCount: (ctx.triggerEntries || []).length,
        anchored: state.historyAnchored,
        proactive: Boolean(ctx.proactive)
      }
    }
  });
  budgetStats.estimatedInputTokens = budgetStats.systemTokens + estimateTokens(layer.text);
  budgetStats.overBudget = state.budgetPlan.strategy === 'budget' && budgetStats.estimatedInputTokens > state.budgetPlan.inputTokens;
  return { layers: [layer], layer, text: layer.text, budget: budgetStats, decisions: facts.decisions, facts,
    duplicateHistoryIds: state.duplicateHistoryIds, sharedMemoryRetainedChars: state.sharedMemoryRetainedChars,
    messageSources: facts.messageSources, contextHintRetainedChars: state.contextHintRetainedChars,
    historyOmissions: state.historyAnchored ? null : { historyBudgetOmitted: budgetStats.historyDropped, historyCountOmitted: state.anchored ? 0 : state.past.countDropped ?? 0 } };
}

/** 动态层唯一装配入口：facts → 渲染 → 硬预算裁剪 → 渲染 → 组装。 */
export function buildDynamicPromptLayers(ctx) {
  const { facts: collectedFacts, state } = collectRuntimeFactsWithState(ctx, { commit: false });
  let facts = collectedFacts;
  let segments = renderDynamicLayers(facts);
  const fitted = fitHistory(facts, segments, state);
  if (fitted.changed) {
    facts = fitted.facts;
    state.hardBudgetHistoryDropped = fitted.dropped;
    state.readAnchorMessages = [];
    state.readExtraMessages = fitted.retained;
    state.readHeaderText = state.formatRead(fitted.retained);
    state.decisions['dynamic.read'] = 'wire-input-budget';
    delete state.decisions['dynamic.new-read'];
  }
  // applyHistoryStats 只写统计/审计字段（budget/decisions/anchor/messageSources），
  // renderDynamicLayers 不读取它们；只有硬预算改写了 history 时才需要重绘。
  // 常规路径因此只渲染一次（旧实现无条件渲染两次）。
  if (fitted.changed) segments = renderDynamicLayers(facts);
  applyHistoryStats(facts, state, { commit: true });
  return finalizeDynamicLayer(ctx, facts, segments, state);
}

/** 组装用户消息（兼容入口；需要结构化层时用 buildUserPromptLayers）。 */
