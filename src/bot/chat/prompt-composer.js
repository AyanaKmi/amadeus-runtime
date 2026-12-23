import { isDeepStrictEqual } from 'node:util';
import { estimateTokens, selectRecentByBudget, clampTextToBudget } from '../prompt/assemble/budget.js';
import { promptLayerDef } from '../prompt/contract/layers.js';
import { promptLayersText, promptLayerSegmentRanges } from '../prompt/assemble/layers.js';
import { selectSystemPrompt } from '../prompt/assemble/window.js';
import { renderContextHint } from './conversation-analysis.js';
import { decideTopic } from './topic-disambiguation.js';

export function composeContext(cei, corpus) {
  const { resolution, currentWeb, version, releaseVersion, releaseRequired } = cei.items[0];
  const corpusItem = corpus.items[0];
  const suggestion = corpusItem?.suggestion;
  if (!suggestion?.candidates?.length) {
    return { ...resolution, decision: 'abstain', reasonCode: 'no-match', candidates: [], resolvedTopics: [] };
  }
  const decided = decideTopic({
    plan: resolution,
    suggestion,
    source: corpusItem.source ?? 'current',
    version: version ?? corpusItem.version ?? releaseVersion ?? null,
    anchorKind: corpusItem.anchorKind ?? null,
    support: corpusItem.support ?? 0,
    messageId: corpusItem.messageId ?? null
  });
  if (decided.decision === 'navigate') {
    return {
      ...resolution,
      intent: 'corpus',
      focus: releaseRequired ? { ...decided.focusPatch, releaseRequired: true } : decided.focusPatch,
      decision: 'navigate',
      reasonCode: decided.reasonCode,
      candidates: decided.candidates,
      resolvedTopics: decided.resolvedTopics,
      preloadText: corpusItem.text ?? null,
      suggestion,
      ...(currentWeb && { web: currentWeb })
    };
  }
  if (decided.decision === 'clarify') {
    return {
      ...resolution,
      decision: 'clarify',
      reasonCode: decided.reasonCode,
      candidates: decided.candidates,
      resolvedTopics: [],
      suggestion
    };
  }
  return {
    ...resolution,
    decision: 'abstain',
    reasonCode: decided.reasonCode,
    candidates: [],
    resolvedTopics: [],
    suggestion: null
  };
}

export function composeContextHint(cei, resolution, tools, options) {
  return resolution.suggestion
    ? renderContextHint(resolution, tools, options)
    : cei.items[0].navigation;
}

const TRUSTED_TEMPLATE_IDS = new Set(['safety.core', 'safety.owner', 'tools.protocol', 'tools.owner-notes',
  'behavior.conversation', 'personal.boundary', 'dynamic.guide', 'dynamic.proactive', 'override.owner']);

function layersTextFast(layers) {
  if (!layers) return '';
  if (layers.length === 1) return layers[0]?.text || '';
  return promptLayersText(layers);
}

/** Assemble already-authorized layer projections. No store, provider or extension calls. */
export function composePrompt({ snapshot, assemblyId, configRevision = null, layerRevision, promptVersion = null, system, user,
  conversation, corpus, memory, roleState, resolution, windowLayer = null, tools = [], runtimeBudget = false,
  selectedSystem = selectSystemPrompt(system, Boolean(windowLayer)), corpusHintEnd = null, precomputedTokens = null }) {
  const selected = selectedSystem;
  const dynamic = windowLayer ? [windowLayer] : user.layers;
  const layers = [...selected.layers, ...dynamic];
  const userText = layersTextFast(dynamic);
  const messages = [{ role: 'system', content: selected.text }, { role: 'user', content: userText }];
  // W2：把每个可见段落在最终 system/user 文本里的精确区间算出来；找不到就不给区间。
  // 正常路径的层由 composePromptLayer 生成，区间直接复用其记录偏移，不再重复扫描。
  const ranges = [
    promptLayerSegmentRanges(selected.layers, messages[0].content),
    promptLayerSegmentRanges(dynamic, messages[1].content)
  ];
  const budget = { ...user.budget };
  if (runtimeBudget) {
    const cached = precomputedTokens && typeof precomputedTokens === 'object' ? precomputedTokens : null;
    const systemTokens = Number.isFinite(cached?.systemTokens) ? cached.systemTokens : estimateTokens(selected.text);
    const userTokens = Number.isFinite(cached?.userTokens) ? cached.userTokens : estimateTokens(userText);
    budget.toolSchemaTokens = tools.length
      ? (Number.isFinite(cached?.toolSchemaTokens) ? cached.toolSchemaTokens : estimateTokens(JSON.stringify(tools)))
      : 0;
    budget.estimatedInputTokens = systemTokens + userTokens + budget.toolSchemaTokens;
    budget.overBudget = budget.strategy === 'budget' && budget.estimatedInputTokens > budget.inputTokens;
    if (windowLayer) Object.assign(budget, {
      historyTokens: 0, historyDropped: 0, historyMode: 'window', recentMessagesTarget: 0,
      recentMessagesIncluded: 0, memoryTokens: 0, memoryTrimmed: false, onDemandTokens: 0
    });
  }

  const segments = [];
  const trustedTemplateIds = TRUSTED_TEMPLATE_IDS;
  const memorySegments = new Set(memory?.items.map(item => item.segmentId));
  const corpusHintRetained = corpusHintEnd !== null && user.contextHintRetainedChars >= corpusHintEnd;
  const role = roleState?.items[0];
  const roleSegments = new Set((role?.personalSegments ?? []).map(segment => segment.id));
  if (role) {
    if (String(role.selectedPersona.trustedRoleText ?? role.selectedPersona.roleText ?? '').trim()
      || role.roleProjection?.segment) {
      roleSegments.add('identity.base');
      roleSegments.add('identity.role');
    }
    if (role.roleProjection?.segment) roleSegments.add('dynamic.role');
    if (role.roleProjection?.personalityContext) roleSegments.add('dynamic.personality');
    if (role.ownerRules || role.roleProjection) roleSegments.add('tools.skills-and-runtime');
  }
  function record(layer, segment, messageIndex, reasonCode) {
    const trim = segment.reasonCode ?? user.decisions?.[segment.id];
    const omitted = messageIndex === null || segment.hidden || !segment.content?.trim();
    const contributionIds = segment.id === 'dynamic.context-hint'
      ? [conversation?.contributionId, corpusHintRetained ? corpus?.contributionId : null].filter(Boolean)
      : [];
    if (segment.id === 'dynamic.context-hint.corpus') contributionIds.push(corpus.contributionId);
    if (memorySegments.has(segment.id)) contributionIds.push(memory.contributionId);
    if (roleSegments.has(segment.id)) contributionIds.push(roleState.contributionId);
    const trustedIdentity = layer.id === 'identity' && (segment.id === 'identity.base' || segment.id === 'identity.role');
    // 只有「进入本条消息」的段落才带区间；区间来自文本里的精确出现，查不到就不写。
    const range = omitted || messageIndex === null ? null : ranges[messageIndex]?.get(segment.id) ?? null;
    segments.push({
      segmentId: segment.id, label: segment.label, layerId: layer.id, source: segment.source, visibility: segment.visibility, contributionIds,
      provenance: segment.provenance && typeof segment.provenance === 'object'
        ? { ...segment.provenance }
        : { field: 'segment', tier: 'config', itemId: null, itemName: '系统默认' },
      ...(system.meta?.rulesVersion && (segment.id.startsWith('behavior.') || segment.id === 'tools.protocol')
        ? { version: system.meta.rulesVersion } : {}),
      trust: (trustedIdentity || trustedTemplateIds.has(segment.id)) ? 'trusted-instructions' : 'context',
      messageIndex: omitted ? null : messageIndex, order: segments.length,
      estimatedTokens: omitted ? 0 : estimateTokens(segment.content),
      decision: omitted ? 'omitted' : trim ? 'truncated' : 'included',
      ...(range ? { range } : {}),
      reasonCode: reasonCode ?? trim ?? (omitted ? (segment.hidden ? 'hidden-by-scope' : 'empty') : null),
      ...(reasonCode && trim ? { priorReasonCode: trim } : {}),
      ...(user.messageSources?.[segment.id] || segment.messageSources
        ? { messageSources: user.messageSources?.[segment.id] ?? segment.messageSources } : {}),
      ...(segment.id === 'dynamic.read' && user.historyOmissions
        ? { ...user.historyOmissions } : {}),
      contentRef: omitted ? null : { assemblyId, layerId: layer.id, segmentId: segment.id }
    });
  }
  for (const segment of system.omittedSegments ?? []) record({ id: 'tools' }, segment, null, segment.reasonCode ?? 'owner-template-override');
  for (const layer of system.omittedLayers ?? []) {
    for (const segment of layer.segments) record(layer, segment, null, 'owner-template-override');
  }
  const includedLayers = new Set(layers);
  const selectedSegmentsByLayer = new Map();
  for (const layer of selected.layers) {
    if (!selectedSegmentsByLayer.has(layer.id)) selectedSegmentsByLayer.set(layer.id, new Set(layer.segments));
  }
  const recordLayer = (layer) => {
    const included = includedLayers.has(layer);
    const inSystemSegments = selectedSegmentsByLayer.get(layer.id);
    for (const segment of layer.segments) {
      const inSystem = inSystemSegments?.has(segment) === true;
      const messageIndex = inSystem ? 0 : included ? 1 : null;
      record(layer, segment, messageIndex, messageIndex === null ? 'window-mode' : null);
    }
    if (layer === user.layer) {
      const decisions = Object.entries(user.decisions ?? {});
      if (decisions.length) {
        const segmentIds = new Set(layer.segments.map(segment => segment.id));
        for (const [id, reason] of decisions) {
          if (!segmentIds.has(id)) {
            record(layer, { id, source: 'prompt.dynamic' }, null, included ? reason : 'window-mode');
          }
        }
      }
    }
  };
  for (const layer of system.layers) recordLayer(layer);
  for (const layer of user.layers) recordLayer(layer);
  if (windowLayer) recordLayer(windowLayer);
  if (windowLayer?.omittedMessages?.length) {
    record(windowLayer, { id: 'window.earlier-triggers', source: 'store.unread',
      messageSources: windowLayer.omittedMessages }, null, 'window-latest-only');
  }
  if (corpus && resolution?.suggestion && !corpusHintRetained) {
    record({ id: 'dynamic' }, { id: 'dynamic.context-hint.corpus', source: 'chat.context-resolver' }, null,
      corpusHintEnd === null ? 'corpus-hint-not-rendered' : 'context-hint-budget');
  }
  const template = { revision: layerRevision ?? system.meta?.layerConfig?.revision ?? null,
    rulesVersion: system.meta?.rulesVersion ?? null,
    mode: system.meta?.effectiveMode ?? null, scene: system.meta?.scene ?? null,
    selection: 'standard',
    window: Boolean(windowLayer), layerOrder: layers.map(layer => layer.id),
    toolDescriptions: tools.filter(tool => tool.function?.description).map(tool => tool.function.name) };
  return {
    template, runId: snapshot.runId, assemblyId, configRevision, layerRevision, promptVersion,
    messages, layers, segments, budget
  };
}

/**
 * 计算本次运行的锚点决策（纯函数，供测试直接驱动）。
 *
 * 用"追加预算"替代 historyBudget 整体判据；超限只裁最旧的追加条目，
 * 锚点不重建。提示行、成员集、身份 token 都随锚点冻结。
 *
 * @param {object}   p
 * @param {Array}    p.readMessages   本次按档位取出的已读窗口（时间升序，含 self；滑动截尾后的）
 * @param {Array}    [p.allReadMessages]  截尾前的全部已读（锚定轮从这里补齐被滑窗截掉的锚点条目；
 *                                        缺省 = readMessages 本身）
 * @param {object}   p.prevAnchor     上一轮的锚点状态（chatKey 级持久，orchestrator 传入）；null = 无锚点
 * @param {number}   p.maxExtraRead   允许在锚定窗口之外额外追加的已读条数上限
 * @param {Set|null} p.newUserIds     本轮窗口里首次出现（不在锚点记忆成员集里）的群友 QQ
 * @param {Array}    [p.triggerEntries]  本轮触发批（reset 轮把其中的新群友收进锚点成员集）
 * @param {number}   [p.extraBudgetTokens]  允许追加的 token 预算
 * @param {number}   [p.extraKeepTokens]    超限时保留的追加 token
 * @param {number}   [p.coldAfterMs]        闲置多久后允许重建（0 = 不按闲置）
 * @param {number}   [p.maxAnchorAgeMs]     锚点最长寿命（0 = 不按年龄）
 * @param {number}   [p.maxAnchorBehindMessages] 锚点最多落后多少条
 * @param {string}   [p.renderEpoch]        影响渲染字节的配置指纹
 * @param {boolean}  [p.freezeMembers]      锚定轮冻结成员集
 * @param {string}   [p.freshNotice]        建锚轮写入锚点的省略提示（段尾原文）
 * @param {Function} [p.tokenOf]            单条消息的 token 估算（缺省按正文）
 * @returns {{
 *   mode: 'anchored'|'trimmed'|'reset',
 *   anchor: object,          // 写回 orchestrator 的新锚点状态
 *   anchorMessages: Array,   // mode=anchored/trimmed：锚点复用的已读条目
 *   extraMessages: Array,    // 锚点之后追加展示的"新已读"条目（trimmed 时只含保留部分）
 *   droppedExtras: number,   // trimmed 时裁掉的追加条数
 *   reasonCode: string
 * }}
 */
export function resolvePromptAnchor({
  readMessages = [], allReadMessages = null, prevAnchor = null, maxExtraRead = 5,
  newUserIds = null, triggerEntries = null, extraBudgetTokens = 0,
  extraKeepTokens = 0, coldAfterMs = 0, maxAnchorAgeMs = 0, maxAnchorBehindMessages = 200,
  renderEpoch = null, freezeMembers = false, freshNotice = '', tokenOf = null, now = Date.now()
} = {}) {
  const reads = Array.isArray(readMessages) ? readMessages : [];
  const pool = Array.isArray(allReadMessages) ? allReadMessages : reads;
  const cap = Math.max(0, Number(maxExtraRead) || 0);
  const newIds = newUserIds instanceof Set ? newUserIds : null;
  const measure = typeof tokenOf === 'function' ? tokenOf : (m) => estimateTokens(String(m?.text ?? ''));
  const costOf = (list) => (Array.isArray(list) ? list : []).reduce((sum, m) => sum + measure(m), 0);
  const epoch = Number(prevAnchor?.epoch) || 0;

  // 无锚点 / 上轮锚点为空：本轮滑窗直接成为新锚点（mode=reset 表示"锚点从本轮开始"）。
  // 注意锚点取**全部窗口**（不截尾）：锚点 readIds = 全部已读 id —— 下一轮锚定
  // 复用时的"已读信息"就等于本轮发出去的，追加预算从这之后起算。
  // 成员集取"本轮展示窗口 + 触发批"，让建锚轮与锚定轮渲染的记忆成员集完全一致。
  const freshAnchor = (reasonCode = 'no-anchor') => ({
    mode: 'reset',
    reasonCode,
    anchor: {
      v: 2,
      readIds: reads.map((m) => m.id),
      readCount: reads.length,
      memberIds: [...new Set([...collectMemberIds(reads), ...collectMemberIds(triggerEntries || [])])],
      tokens: {},
      notice: String(freshNotice ?? ''),
      omittedCount: 0,
      anchorTokens: costOf(reads),
      epoch: epoch + 1,
      builtAt: now,
      lastUsedAt: now,
      renderEpoch,
      reasonCode
    },
    anchorMessages: reads,
    extraMessages: [],
    droppedExtras: 0
  });

  if (!prevAnchor || !Array.isArray(prevAnchor.readIds) || !prevAnchor.readIds.length) {
    return freshAnchor();
  }

  if (prevAnchor.v !== 2) return freshAnchor('anchor-format');
  if (renderEpoch && prevAnchor.renderEpoch !== renderEpoch) return freshAnchor('render-epoch');
  const lastUsed = Number(prevAnchor.lastUsedAt ?? prevAnchor.builtAt) || 0;
  if (coldAfterMs > 0 && lastUsed > 0 && now - lastUsed > coldAfterMs) return freshAnchor('cold');
  const builtAt = Number(prevAnchor.builtAt) || 0;
  if (maxAnchorAgeMs > 0 && builtAt > 0 && now - builtAt > maxAnchorAgeMs) return freshAnchor('anchor-age');

  // 新群友出现：冻结成员集时新成员印象走【新加入成员】，不打断锚点；
  // freezeMembers=false 时保留重置语义。
  const hasNewMember = newIds ? [...newIds].some((u) => !prevAnchor.memberIds?.includes(String(u))) : false;
  if (hasNewMember && !freezeMembers) return freshAnchor('new-member');

  // 锚点条目从全量已读里找（滑窗截尾不影响锚点复用——锚定轮本就要带超过
  // historyCount 的条目）。锚点第一条必须在场，且锚点 id 序列必须与全量
  // 已读的某个前缀完全对齐（id 连续且顺序一致）。
  const poolIds = pool.map((m) => m.id);
  const firstAnchorId = prevAnchor.readIds[0];
  const start = poolIds.indexOf(firstAnchorId);
  if (start < 0) return freshAnchor('anchor-out-of-pool');   // 锚点头已滚出存档窗口
  const windowIds = poolIds.slice(start);
  const aligned = prevAnchor.readIds.length <= windowIds.length
    && prevAnchor.readIds.every((id, i) => windowIds[i] === id);
  if (!aligned) return freshAnchor('anchor-misaligned');      // 序列不连续（删帖/撤回等）

  const idMap = new Map(pool.map((m) => [m.id, m]));
  const anchorMessages = prevAnchor.readIds.map((id) => idMap.get(id)).filter(Boolean);
  if (anchorMessages.length !== prevAnchor.readIds.length) return freshAnchor('anchor-missing-entry');
  // 追加 = 锚点之后的全部已读（不按滑窗截尾算 —— 追加预算覆盖的就是这部分）
  const extraMessages = pool.slice(start + anchorMessages.length);

  const anchoredState = (reasonCode) => ({
    mode: 'anchored',
    reasonCode,
    anchor: { ...prevAnchor, readIds: prevAnchor.readIds.slice(), lastUsedAt: now, reasonCode },
    anchorMessages,
    extraMessages,
    droppedExtras: 0
  });

  if (extraMessages.length > Number(maxAnchorBehindMessages || 0) && Number(maxAnchorBehindMessages) > 0) {
    return freshAnchor('too-far-behind');
  }
  const extraTokens = costOf(extraMessages);
  const withinCount = cap <= 0 || extraMessages.length <= cap;
  if (withinCount && extraTokens <= Math.max(0, Number(extraBudgetTokens) || 0)) {
    return anchoredState('anchored');
  }

  // 超限：保留锚点，只裁最旧的追加条目。裁剪后仍保留最近的追加内容；
  // 被裁掉的条数写进 droppedExtras，渲染层在【新已读信息】段头明确说明。
  const limited = cap > 0 ? extraMessages.slice(-cap) : extraMessages;
  const keepBudget = Math.max(0, Number(extraKeepTokens) || Number(extraBudgetTokens) || 0);
  const keep = [];
  let used = 0;
  for (let i = limited.length - 1; i >= 0; i--) {
    const cost = measure(limited[i]);
    if (!(keepBudget > 0)) break;
    if (keep.length && used + cost > keepBudget) break;
    keep.unshift(limited[i]);
    used += cost;
  }
  if (!keep.length) return freshAnchor('extra-window-empty');
  return {
    mode: 'trimmed',
    reasonCode: 'extra-budget',
    anchor: { ...prevAnchor, readIds: prevAnchor.readIds.slice(), lastUsedAt: now, reasonCode: 'extra-budget' },
    anchorMessages,
    extraMessages: keep,
    droppedExtras: extraMessages.length - keep.length
  };
}

/** 收集一批消息里出现的群友 QQ（排除机器人自己）。 */
export function collectMemberIds(messages) {
  const out = new Set();
  for (const m of messages || []) {
    if (m && m.senderId && !m.self) out.add(String(m.senderId));
  }
  return [...out];
}

export function selectPromptHistory(messages, { format, budgetTokens, limit = messages.length }) {
  // 预算模式：条数与 token 双上限；从最旧开始丢，并在文首留一行明确的省略标记
  // （不生成摘要、不改写原文，需要更早内容时由模型自己翻页）。
  const pool = messages.slice(-limit);
  const selected = selectRecentByBudget(pool, {
    format,
    budgetTokens
  });
  const lines = selected.lines.slice();
  if (selected.omittedNotice) {
    lines.unshift(`（更早的 ${selected.dropped} 条已因上下文预算省略；需要时用 get_recent_messages 往前翻，原文未被改写）`);
  }
  // 一并把选中的消息返回：调用方要用它判定"记忆该带哪些群友"，
  // 避免模型看到历史里根本没出现的群友印象（那样显得莫名其妙）。
  return { text: lines.join('\n'), count: selected.messages.length, messages: selected.messages, dropped: selected.dropped, countDropped: messages.length - pool.length, tokens: selected.tokens, omitted: selected.omittedNotice };
}

export function clipPromptEntry(m, configuredMax, hasMid) {
  // 单条上限由配置控制：只截断渲染，不改存档正文；被截断时强制展示 #mid，
  // 模型才能用 get_message_detail / read_forward 取全文。
  const maxChars = Number.isFinite(configuredMax) && configuredMax > 0 ? Math.min(20000, Math.round(configuredMax)) : 0;
  const rawText = String(m.text ?? '');
  const isForward = /\[(合并转发|转发消息)/.test(rawText);
  let text = rawText;
  let truncated = false;
  if (maxChars > 0 && text.length > maxChars) {
    const hint = isForward
      ? '用 read_forward 继续展开'
      : (hasMid ? `用 get_message_detail 查看全文（#${m.mid}）` : '原文已截断');
    const suffix = `…[已截断，原文 ${text.length} 字；${hint}]`;
    const keep = Math.max(0, maxChars - suffix.length);
    text = `${text.slice(0, keep)}${suffix}`;
    truncated = true;
  }
  return { text, truncated };
}

export function createPromptTrimmer(memoryBudget, decisions) {
  let memoryRemaining = memoryBudget;
  function clip(value, limit, options, id, reason) {
    const result = clampTextToBudget(value, limit, options);
    if (result.trimmed) decisions[id] = reason;
    return result;
  }
  return {
    memory(value, id, onRetained) {
      const result = clip(value, memoryRemaining, undefined, id, 'memory-token-budget');
      onRetained?.(result.retainedChars);
      if (memoryRemaining !== null) memoryRemaining -= result.tokens;
      return result.text;
    },
    corpus(value) {
      return clip(value, 300, { marker: '…（更多检索线索因预算省略，可用 corpus 工具按需检索）' },
        'dynamic.corpus-hint', 'corpus-hint-budget').text;
    },
    navigation(value) {
      return clip(value, 220, { marker: '' }, 'dynamic.context-hint', 'context-hint-budget');
    }
  };
}

export function windowUserLayer(entries, now) {
  const candidates = (entries || []).filter(entry => !entry.self);
  const last = candidates.at(-1);
  const raw = String(last?.text || '');
  const line = last ? `#${last.mid} ${last.senderName || last.senderId}: ${raw.slice(0, 500)}` : '';
  const text = `【当前消息】\n${line}\n\n【当前时间】\n${new Date(now).toLocaleString('zh-CN', { hour12: false })}`;
  const chars = text.length;
  return {
    ...promptLayerDef('dynamic'),
    text, chars, visibleChars: chars, hidden: false, hiddenReason: '',
    inheritance: [], segmentCount: 1, visibleSegmentCount: 1,
    omittedMessages: candidates.slice(0, -1).map(entry => entry.id ?? entry.mid),
    segments: [{ id: 'window.current', label: '当前消息与时间', source: 'window-mode', visibility: 'chat',
       reasonCode: raw.length > 500 ? 'window-character-limit' : null,
       messageSources: last ? [last.id ?? last.mid] : [],
      kind: 'content', role: 'user', editable: false, hidden: false, hiddenReason: '', note: '', order: 10,
      content: text }]
  };
}

/** Reconcile source positions against the actual initial protocol input. Opaque Skill edits
 * are attributed to the hook rather than to a guessed subsection of its output. */
export function finalizePrompt(plan, originalMessages, messages) {
  const positions = originalMessages.map(original => messages.indexOf(original));
  const unchanged = positions.map((position, index) => position !== -1
    && messages.lastIndexOf(originalMessages[index]) === position
    && isDeepStrictEqual(messages[position], plan.messages[index]) ? position : -1);
  const opaqueOutput = messages.some((_, index) => !unchanged.includes(index));
  const segments = plan.segments.map(segment => {
    if (segment.messageIndex === null) return segment;
    const inputMessageIndex = segment.messageIndex;
    const position = unchanged[inputMessageIndex];
    if (position !== -1) return { ...segment, messageIndex: position,
      ...(position !== inputMessageIndex ? { inputMessageIndex } : {}) };
    const replaced = positions[inputMessageIndex] !== -1;
    const mutated = replaced && !isDeepStrictEqual(messages[positions[inputMessageIndex]], plan.messages[inputMessageIndex]);
    return { ...segment, inputMessageIndex, messageIndex: null,
      priorDecision: segment.decision, priorReasonCode: segment.reasonCode,
      decision: mutated ? 'transformed' : opaqueOutput ? 'unknown' : 'omitted',
      reasonCode: mutated ? 'skill-message-mutated' : opaqueOutput ? 'skill-lineage-unknown' : 'skill-message-removed',
      estimatedTokens: 0, contentRef: null };
  });
  messages.forEach((message, messageIndex) => {
    if (unchanged.includes(messageIndex)) return;
    const inputMessageIndex = originalMessages.indexOf(message);
    segments.push({
      segmentId: `skill.message-${messageIndex}`, source: 'skill.before-llm-messages', contributionIds: [],
      trust: 'context', messageIndex, order: segments.length,
      ...(inputMessageIndex !== -1 ? { inputMessageIndex } : {}),
      decision: inputMessageIndex !== -1 && !isDeepStrictEqual(message, plan.messages[inputMessageIndex])
        ? 'transformed' : 'unknown', reasonCode: 'extension-opaque',
      estimatedTokens: typeof message?.content === 'string' ? estimateTokens(message.content) : null,
      contentRef: { assemblyId: plan.assemblyId, inputMessageIndex: messageIndex }
    });
  });
  return { messages: messages.slice(), segments };
}

export function contributionDecision(provider, segments, { unusedReason } = {}) {
  const linked = segments.filter(segment => segment.contributionIds.includes(provider.contributionId));
  if (linked.some(segment => segment.messageIndex !== null)) {
    return { outcome: 'included', reasonCode: 'mapped-to-initial-message' };
  }
  if (linked.some(segment => segment.decision === 'transformed' || segment.decision === 'unknown')) {
    return { outcome: 'unknown', reasonCode: 'skill-lineage-unknown' };
  }
  if (linked.length) {
    const reasons = new Set(linked.map(segment => segment.reasonCode).filter(Boolean));
    return { outcome: 'omitted', reasonCode: reasons.size === 1 ? reasons.values().next().value : 'see-segment-decisions' };
  }
  if (!provider.items.length || unusedReason) {
    return { outcome: 'omitted', reasonCode: provider.items.length ? unusedReason : provider.reasonCode };
  }
  return { outcome: 'unknown', reasonCode: 'no-attributable-final-segment' };
}
