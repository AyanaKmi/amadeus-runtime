// 每个会话（group:xxx / private:xxx）一个不断增长的消息存储。
// 这是新架构的核心数据结构：模型不携带对话历史，每次运行都从这里拼接"已读信息"。
//
// 条目格式：
// {
//   id:        本地递增序号（自 1 起，同群唯一，用于 UI 定位）
//   mid:       LocalChannel 消息 id（可为负数；自己主动发送的本地记录可能没有）
//   ts:        时间戳毫秒
//   senderId:  LocalChannel 号（自己发送的为 'self'）
//   senderName:群名片│昵称（card ‖ nickname 的旧语义；自己发送的为 botName）
//   senderCard / senderNickname: 可选，入站当时的群名片与昵称，分存、不参与判定
//   accountRef: 可选，公共身份引用（见 src/identity/references.js）
//   text:      解析后的纯文本（[图片] 等占位符已内联）
//   self:      是否是机器人自己发的
//   read:      已读状态（运行开始时批量置 true）
//   reply:     可选 { sender, text }：该消息引用/回复的对象摘要
//   media:     可选 [{ kind, url, file, faceId, summary }] 原始媒体定位信息
// }
//
// 唯一权威后端（S3b-B 收口后）：data/amadeus.db 的 chats / chat_messages。
// `nextLocalId` 与消息写入同事务；内存 chat 状态只是缓存。
// 消费者（Context Builder/HTTP/工具/日摘要）只调本类方法，不感知后端。
//
// 旧 JSON 运行时分支已删除；`data/messages/*.json` 只由
// historical chat storage notes 导入/导出/校验，不再参与运行时读写。
import { getConfig } from '../../runtime/public-config.js';
import { filterForwardSnapshotForRead, renderForwardSnapshotInline } from './forward-snapshot.js';
import { messagesBetween, messagesForLogicalDay, normalizeDayKey, summarizeLogicalDays } from './logical-days.js';
import { auditOutput, currentDataContext } from '../../storage/lineage/runtime.js';
import { chatFileName } from '../../storage/chat/file-name.js';

export { chatFileName };

const NON_CONVERSATION_ORIGINS = new Set(['external-task-notification', 'external-agent-query', 'external-agent-control', 'system-generated']);
const scopeTagAllowed = chatKey => String(chatKey ?? '').startsWith('private:');
const normalizeBotId = value => value === undefined || value === null || value === '' ? null : String(value);
export function isModelContextEligible(message) {
  return message?.contextEligible !== false && !NON_CONVERSATION_ORIGINS.has(message?.origin);
}

/** Model-read visibility authority: explicit outbound rules when configured, otherwise legacy default. */
export function modelVisibilityFor(store, chatKey) {
  return typeof store?.modelVisibility === 'function' ? store.modelVisibility(chatKey) : isModelContextEligible;
}

/** 发送账本的本地自然日键（预算口径；与逻辑日的 04:00 边界无关）。 */
export function chatDayKey(at = Date.now()) {
  const date = new Date(at);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 摘要真正处理过的节点数（`summary_json.coverage`）。
 * 摘要输入受 maxInputChars 截断时，processedNodes 会小于快照节点数；卡片不能说
 * "覆盖 30/30" 而实际只看了前 20 条。读不出来时返回 null，由调用方退回保守口径。
 */
function summaryCoverageOf(summaryJson) {
  try {
    const parsed = typeof summaryJson === 'string' ? JSON.parse(summaryJson) : summaryJson;
    const coverage = parsed?.coverage;
    if (!coverage || typeof coverage !== 'object') return null;
    const processed = Math.max(0, Number(coverage.processedNodes) || 0);
    const source = Math.max(0, Number(coverage.sourceNodes) || 0);
    if (!processed && !source) return null;
    return { processed, source, complete: coverage.complete === true };
  } catch { return null; }
}

export class ChatStore {
  /**
   * @param {number} maxPerChat 每个 chat 保留的最大消息数；0 = 不限。
   * @param {object} [options]
   * @param {Function|null} [options.onRemove]
   * @param {object} options.repository ChatRepository（必填）
   * @param {object|null} [options.forwardRepository] ForwardRepository；与 repository 同库
   */
  constructor(maxPerChat = 0, { onRemove = null, repository = null, forwardRepository = null, scopeTags = null, resolveWriteScope = null, outboundVisibility = null } = {}) {
    if (!repository) throw new Error('ChatStore requires repository (sqlite authority)');
    this.onRemove = onRemove;
    this.repository = repository;
    this.forwardRepository = forwardRepository ?? null;
    // Prompt 生效域：scopeTags 负责消息标签，resolveWriteScope 只回答当前写入域。
    // 两者都为 null 时完全走旧行为（不读 scope 表、不写标签）。
    this.scopeTags = scopeTags;
    this.resolveWriteScope = typeof resolveWriteScope === 'function' ? resolveWriteScope : null;
    // 出站可见策略：null 或未配置规则时走旧 contextEligible 快路径。
    this.outboundVisibility = outboundVisibility;
    this.scopeFailures = 0;
    this.lastScopeFailure = null;
    this.maxPerChat = Math.max(0, Number(maxPerChat) || 0);
    this.chats = new Map(); // chatKey -> state（库内容的缓存）
    this.dayCache = new Map(); // chatKey -> { key, days }
    this.writeFailures = 0;
    this.lastPersistError = null;
  }

  /** 当前权威后端（诊断/测试用；消费者不应据此分支）。 */
  get backend() { return this.repository?.backend ?? 'sqlite'; }

  health() {
    return {
      backend: this.backend,
      writeFailures: this.writeFailures,
      lastPersistError: this.lastPersistError,
      scopeFailures: this.scopeFailures,
      lastScopeFailure: this.lastScopeFailure,
      repository: { writeFailures: this.repository.writeFailures, lastError: this.repository.lastError },
      chats: this.chats.size,
    };
  }

  /**
   * 解析当前写入域。失败关闭（缺域/停用/损坏）时不猜测、不退回其他域：
   * 消息照常落库，但标签为 null（legacy），并在 health 留痕。
   */
  #writeScope(chatKey) {
    if (!this.resolveWriteScope) return null;
    let result;
    try {
      result = this.resolveWriteScope(chatKey);
    } catch (error) {
      this.scopeFailures += 1;
      this.lastScopeFailure = { at: Date.now(), chatKey, reason: error?.code ?? 'SCOPE_CORRUPT', message: String(error?.message ?? error) };
      return null;
    }
    if (result?.failedClosed || result?.ok === false) {
      this.scopeFailures += 1;
      this.lastScopeFailure = { at: Date.now(), chatKey, reason: result?.reason ?? 'SCOPE_UNKNOWN', failedClosed: true };
      return null;
    }
    return result?.scoped && typeof result.scopeId === 'string' ? result.scopeId : null;
  }

  setMaxPerChat(cap) {
    this.maxPerChat = Math.max(0, Number(cap) || 0);
  }

  /** 持久化失败：记录结构化证据 + 记录到条目后**抛出**（不静默丢弃）。 */
  #persist(phase, fn) {
    try {
      return fn();
    } catch (error) {
      const entry = {
        at: Date.now(),
        phase,
        backend: this.backend,
        message: String(error?.message ?? error),
        code: error?.code ?? null,
      };
      this.writeFailures += 1;
      this.lastPersistError = entry;
      console.error(`[chat] 权威持久化失败（backend=${this.backend}, phase=${phase}）:`, entry.message);
      throw error;
    }
  }

  #auditOutput(chatKey, entry) {
    const context = currentDataContext();
    try {
      const objects = [{ uid: `chat:message:${chatKey}#${entry.id}`, role: 'target' }];
      if (context.sessionId) objects.unshift({ uid: `session:session:${context.sessionId}`, role: 'source' });
      return auditOutput({
        domain: 'chat', objectType: 'message', objectId: `${chatKey}#${entry.id}`,
        objects,
        sessionId: context.sessionId ?? null,
        purpose: 'chat-response-output', target: `chat:${chatKey}`, result: 'ok',
        bytesDelta: String(entry.text ?? '').length,
        detail: { chars: String(entry.text ?? '').length, origin: entry.origin ?? 'conversation' },
        dedupeKey: `chat:output-link:${chatKey}:${entry.id}`,
      });
    } catch { return null; }
  }

  #state(chatKey) {
    if (this.chats.has(chatKey)) return this.chats.get(chatKey);
    // 缓存未命中：从 SQLite 权威读取（不存在 = 新 chat）。
    let state = this.#persist('loadChat', () => this.repository.loadChat(chatKey));
    if (!state) state = { chatKey, nextLocalId: 1, messages: [] };
    this.#attachScopeTags(chatKey, state);
    this.chats.set(chatKey, state);
    return state;
  }

  #attachScopeTags(chatKey, state) {
    if (!this.scopeTags?.listByChat || !Array.isArray(state?.messages) || !state.messages.length) return;
    let rows;
    try {
      rows = this.scopeTags.listByChat(chatKey);
    } catch (error) {
      this.scopeFailures += 1;
      this.lastScopeFailure = { at: Date.now(), chatKey, reason: 'SCOPE_CORRUPT', message: String(error?.message ?? error) };
      return;
    }
    const byId = new Map((rows || []).map(row => [Number(row.localId), row.scopeId ?? null]));
    for (const message of state.messages) {
      if (byId.has(Number(message.id))) message.scopeId = byId.get(Number(message.id));
    }
  }

  listChats() {
    // 只返回 chat 键：真正读取时由 #state 按需从库加载。
    return this.#persist('listChats', () => this.repository.listChatKeys());
  }

  /** 只读发现存在未读消息的会话；优先走 Repository 查询，避免为判断未读加载全部历史。 */
  listChatKeysWithUnread() {
    if (typeof this.repository.listUnreadChatKeys === 'function') {
      return this.#persist('listUnreadChatKeys', () => this.repository.listUnreadChatKeys());
    }
    const keys = [];
    for (const chatKey of this.listChats()) {
      if (this.unreadCount(chatKey) > 0) keys.push(chatKey);
    }
    return keys;
  }

  getChatMeta(chatKey) {
    const st = this.#state(chatKey);
    // 未读只计他人消息（与 unreadCount / peekUnread 口径一致）——
    // 曾经用 !m.read 把 self 也算进去，机器人自己的发言会把角标顶大。
    const unread = st.messages.filter((m) => !m.read && !m.self).length;
    const last = st.messages[st.messages.length - 1] || null;
    return { chatKey, total: st.messages.length, unread, lastTs: last?.ts ?? 0, lastText: last?.text ?? '' };
  }

  /** 只读统计：某读取资格下本会话可见/隐藏的条数（不含正文）。 */
  scopeStats(chatKey, eligibility = null) {
    const st = this.#state(chatKey);
    const total = st.messages.length;
    if (!eligibility) return { total, visible: total, hidden: 0 };
    let visible = 0;
    for (const message of st.messages) {
      if (eligibility.visible(chatKey, message)) visible += 1;
    }
    return { total, visible, hidden: total - visible };
  }

  // Durable activity metadata for optional schedulers; never returns message bodies.
  getHumanActivity(chatKey) {
    const st = this.#state(chatKey);
    const last = st.lastHumanActivity || [...st.messages].reverse().find(m => !m.self && !m.isPoke);
    const at = last?.at || last?.ts || 0, id = last?.id || 0;
    return { at, token: at && id ? `${id}:${at}` : null };
  }

  /**
   * 按 (chatKey, mid, botId) 查找已入站消息；用于入站幂等。
   * mid 缺失（null/undefined/''）不参与匹配；历史条目没有 botId 时按兼容通配处理。
   */
  findIncomingByMid(chatKey, mid, { botId = null } = {}) {
    if (mid === undefined || mid === null || mid === '') return null;
    const st = this.#state(chatKey);
    return this.#matchIncomingMid(st, mid, botId);
  }

  #matchIncomingMid(st, mid, botId = null) {
    const target = String(mid);
    const bot = normalizeBotId(botId);
    return st.messages.find((m) => !m.self && m.mid !== undefined && m.mid !== null && String(m.mid) === target
      && (bot == null || normalizeBotId(m.botId) == null || normalizeBotId(m.botId) === bot)) || null;
  }

  /** 追加一条收到的消息（未读）。返回写入的条目；同 (chatKey, message_id, botId) 重放返回已有条目并标记 duplicate。 */
  appendIncoming(chatKey, { mid, botId, ts, senderId, senderName, text, directText = null, reply = null, replyId = null, media = [], isPoke = false, atMe = null, atNames = [], senderCard, senderNickname, accountRef, replyMeta } = {}) {
    const st = this.#state(chatKey);
    const normalizedMid = mid === undefined || mid === null || mid === '' ? null : mid;
    const normalizedBotId = normalizeBotId(botId);
    if (normalizedMid !== null) {
      const existing = this.#matchIncomingMid(st, normalizedMid, normalizedBotId);
      if (existing) return { ...existing, duplicate: true };
    }
    const now = Date.now();
    const scopeId = this.#writeScope(chatKey);
    const tagScope = Boolean(this.scopeTags && scopeTagAllowed(chatKey));
    const entry = {
      id: 0,
      mid: normalizedMid,
      ...(normalizedBotId !== null ? { botId: normalizedBotId } : {}),
      ...(typeof directText === 'string' && directText.length<=8000 ? { directText } : {}),
      ts: ts || now,
      senderId: String(senderId ?? ''),
      senderName: String(senderName ?? ''),
      ...(typeof senderCard === 'string' ? { senderCard } : {}),
      ...(typeof senderNickname === 'string' ? { senderNickname } : {}),
      ...(accountRef && typeof accountRef === 'object' ? { accountRef } : {}),
      ...(replyMeta && typeof replyMeta === 'object' ? { replyMeta } : {}),
      text: String(text ?? ''),
      self: false,
      read: false,
      reply: reply || null,
      ...(replyId == null ? {} : { replyId: String(replyId) }),
      media: Array.isArray(media) ? media : [],
      // 拍一拍事件：可作触发批（resolveContextTier 按 1 档响应），但不进【已读信息】
      isPoke: Boolean(isPoke),
      // @ 判定标记（2026-09-26）：atMe 以 @ 段的 LocalChannel 号为准 —— 文本包含匹配
      // 分不清"同名不同人"（群友 @ 的人与机器人重名时被误判为 @机器人）。
      // null = 老存档未标，判定层回落文本匹配。
      atMe: atMe === null || atMe === undefined ? null : Boolean(atMe),
      // 渲染进 text 的 @片段原文（含 @ 前缀）：关键词判定据此剔除，
      // 防"@ 别人的名字里带关键词"误触发。空数组 = 该消息没有 @ 段。
      atNames: (Array.isArray(atNames) ? atNames : []).map((n) => String(n ?? '')).filter(Boolean).slice(0, 20)
    };
    
      const written = this.#persist('appendIncoming', () => this.repository.appendMessage(chatKey, entry, {
        keepMax: this.maxPerChat,
        humanActivity: !entry.isPoke,
        now,
        afterInsert: tagScope
          ? ({ localId }) => this.scopeTags.tagMessage({ chatKey, localId, scopeId, source: 'ingress', taggedAt: now })
          : null,
        afterTrim: tagScope
          ? ({ localIds }) => this.scopeTags.deleteTagsFor(chatKey, localIds)
          : null,
      }));
      entry.id = written.id;
      if (tagScope) entry.scopeId = scopeId;
      st.nextLocalId = written.nextLocalId;
      st.messages.push(entry);
      if (written.trimmed?.length) this.#dropLocalIds(st, written.trimmed);
      if (!entry.isPoke && written.at) st.lastHumanActivity = { id: entry.id, at: written.at };
      return entry;
  }

  /**
   * 记录机器人自己发出的消息（已读）。
   *
   * origin 原样保留：它是"这条消息为什么存在"的诊断标签（进度提示、上下文护栏、
   * 命令回执、订阅投递…）。此前不在白名单里的值会被改写成 conversation，
   * 十几种来源因此无法区分。是否进入上下文改由 contextEligible 单独决定，
   * 缺省跟随 origin：只有普通对话（默认值）默认进，自定义 origin 默认不进，
   * 需要时由调用方显式传 true。
   */
  appendSelf(chatKey, { text, ts, mid = null, origin = 'conversation', contextEligible }) {
    const st = this.#state(chatKey);
    const now = Date.now();
    const entry = {
      id: 0,
      mid: mid ?? null,
      ts: ts || now,
      senderId: 'self',
      senderName: '我',
      text: String(text ?? ''),
      self: true,
      origin,
      contextEligible: (contextEligible ?? (origin === 'conversation')) !== false
        && !NON_CONVERSATION_ORIGINS.has(origin),
      read: true,
      reply: null,
      media: []
    };
    // 机器人回复继承本轮 Run 的域（在途切换不换域）；没有显式域时退回当前绑定。
    // 出站策略可指定固定域或把原本不进模型的消息纳入可见；默认规则仍保持旧行为。
    const context = currentDataContext();
    const runScopeId = typeof context.scopeId === 'string' ? context.scopeId : null;
    const explicitRule = this.outboundVisibility?.explicitRule?.(chatKey, origin) ?? null;
    const tagScope = Boolean(this.scopeTags && scopeTagAllowed(chatKey));
    const scopeId = tagScope ? (explicitRule?.scopeId ?? runScopeId ?? this.#writeScope(chatKey)) : null;
    
      const written = this.#persist('appendSelf', () => this.repository.appendMessage(chatKey, entry, {
        keepMax: this.maxPerChat,
        humanActivity: false,
        now,
        afterInsert: tagScope
          ? ({ localId }) => this.scopeTags.tagMessage({ chatKey, localId, scopeId, source: 'reply', taggedAt: now })
          : null,
        afterTrim: tagScope
          ? ({ localIds }) => this.scopeTags.deleteTagsFor(chatKey, localIds)
          : null,
      }));
      entry.id = written.id;
      if (tagScope) entry.scopeId = scopeId;
      st.nextLocalId = written.nextLocalId;
      st.messages.push(entry);
      if (written.trimmed?.length) this.#dropLocalIds(st, written.trimmed);
      this.#auditOutput(chatKey, entry);
      return entry;
  }

  /**
   * 发送账本：按 chatKey + 自然日 + 来源累计**已确认发出**的消息。
   * 只做计量，不做拦截；失败静默（记账不能影响发送）。
   * JSON 后端不记账（没有对应表），返回 null。
   */
  recordOutbound({ chatKey, source = 'conversation', messages = 1, chars = 0, at = Date.now() } = {}) {
    if (!this.repository?.recordOutbound) return null;
    try {
      return this.repository.recordOutbound({ chatKey, day: chatDayKey(at), source, messages, chars, at });
    } catch { return null; }
  }

  readOutbound({ chatKey, at = Date.now() } = {}) {
    if (!this.repository?.readOutbound) return null;
    try { return this.repository.readOutbound({ chatKey, day: chatDayKey(at) }); } catch { return null; }
  }

  /** 快照当前未读并全部置为已读（运行开始时调用）。 */
  drainUnread(chatKey, { maxLocalId = null } = {}) {
    const st = this.#state(chatKey);
    if (maxLocalId != null && Number.isFinite(Number(maxLocalId))) {
      const maxId = Number(maxLocalId);
      const allUnread = st.messages.filter((m) => !m.read && !m.self);
      const unread = allUnread.filter((m) => Number(m.id) <= maxId);
      if (!unread.length) return [];
      // 上界外没有未读时仍走单语句全量更新（快路径）；只有确有高水位外新未读才逐 id 持久化。
      this.#persist('drainUnread', () => (allUnread.length === unread.length
        ? this.repository.markAllUnreadRead(chatKey)
        : this.repository.markReadByIds(chatKey, unread.map((m) => m.id))));
      for (const m of unread) m.read = true;
      return this.attachForwardCards(chatKey, unread);
    }
    const unread = st.messages.filter((m) => !m.read && !m.self);
    
      this.#persist('drainUnread', () => this.repository.markAllUnreadRead(chatKey));
      for (const m of st.messages) m.read = true;
      return this.attachForwardCards(chatKey, unread);
  }

  /**
   * 只 drain「从某条消息起**之后**」的未读：取走触发批，之前的旧积压单独标已读。
   *
   * 为什么需要它（2026-09-25 触发链路重做的补丁）：磁盘上可能遗留旧进程/
   * 暂停期间攒下的积压未读。它们从未经过 onIncoming 的逐条判定，如果一次
   * 触发的 drain 把它们全部吃进触发批，模型会看到一大坨"未读信息"——用户
   * 看到的就是"积压消息被整批塞进唤醒"。正确语义：
   *   · 触发消息 X 之后的未读 = 本批的聚批对象（X 也在内）；
   *   · X 之前的旧未读 = 触发前就该已读的历史 → 标已读沉入【已读信息】。
   *
   * @param {string} chatKey
   * @param {number} fromTs 批的起点（触发消息的 ts，含）；早于它的未读标已读
   * @returns {{ batch: object[], archived: number }} batch = 触发批，archived = 被归档的旧未读条数
   */
  drainUnreadFrom(chatKey, fromTs, { maxLocalId = null } = {}) {
    const st = this.#state(chatKey);
    if (maxLocalId != null && Number.isFinite(Number(maxLocalId))) {
      const maxId = Number(maxLocalId);
      const allUnread = st.messages.filter((m) => !m.read && !m.self);
      const unread = allUnread.filter((m) => Number(m.id) <= maxId);
      const batch = [];
      let archived = 0;
      for (const m of unread) {
        if (m.ts >= fromTs) batch.push(m);
        else archived++;   // 触发点之前的旧积压：沉入历史
      }
      if (unread.length) {
        this.#persist('drainUnreadFrom', () => (allUnread.length === unread.length
          ? this.repository.markAllUnreadRead(chatKey)
          : this.repository.markReadByIds(chatKey, unread.map((m) => m.id))));
        for (const m of unread) m.read = true;
      }
      return { batch: this.attachForwardCards(chatKey, batch), archived };
    }
    const unread = st.messages.filter((m) => !m.read && !m.self);
    const batch = [];
    let archived = 0;
    for (const m of unread) {
      if (m.ts >= fromTs) batch.push(m);
      else archived++;   // 触发点之前的旧积压：沉入历史
    }
    
      this.#persist('drainUnreadFrom', () => this.repository.markAllUnreadRead(chatKey));
      for (const m of st.messages) m.read = true;   // batch 里的也置已读（作为触发批取走）
      return { batch: this.attachForwardCards(chatKey, batch), archived };
  }

  /**
   * 把当前所有未读标记为已读，**但不取走它们**。
   *
   * 这是"档位控制是否响应"的关键：机器人判断"这次不回应"时调用它，
   * 消息就沉入历史（已读），不会产生会话、不消耗 token；
   * 但内容仍留在存档里，日后被艾特时还能作为"已读上下文"带进提示词。
   * 与 drainUnread 的区别：drainUnread 取走并作为触发批，这个只标记。
   *
   * @returns {number} 被标记为已读的条数
   */
  markAllRead(chatKey, { maxLocalId = null } = {}) {
    const st = this.#state(chatKey);
    if (maxLocalId != null && Number.isFinite(Number(maxLocalId))) {
      const maxId = Number(maxLocalId);
      const allUnread = st.messages.filter((m) => !m.self && !m.read);
      const targets = allUnread.filter((m) => Number(m.id) <= maxId);
      if (!targets.length) return 0;
      this.#persist('markAllRead', () => (allUnread.length === targets.length
        ? this.repository.markAllUnreadRead(chatKey)
        : this.repository.markReadByIds(chatKey, targets.map((m) => m.id))));
      for (const m of targets) m.read = true;
      return targets.length;
    }
    const targets = [];
    let n = 0;
    for (const m of st.messages) {
      if (m.self) continue;
      targets.push(m);
      if (!m.read) n++;
    }
    if (!n) return 0;
    
      this.#persist('markAllRead', () => this.repository.markAllUnreadRead(chatKey));
      for (const m of targets) m.read = true;
      return n;
  }

  /**
   * 把**单条**消息标记为已读（不取走）。
   *
   * 逐条触发判定（onIncoming）用：该条不触发会话时当场标已读、沉入历史，
   * 不动其它未读 —— 那些是"倒计时窗口内追加的"或"上一批遗留的"，
   * 各有自己的归宿（前者等 drain，后者等兜底或下一次触发）。
   *
   * @param {string} chatKey
   * @param {number} id 消息条目的本地 id（appendIncoming 返回的 entry.id）
   * @returns {boolean} 是否真的标记了（false = 没找到/本来就是已读）
   */
  markEntryRead(chatKey, id) {
    const st = this.#state(chatKey);
    const m = st.messages.find((x) => x.id === id);
    if (!m || m.read || m.self) return false;
    
      this.#persist('markEntryRead', () => this.repository.markReadByIds(chatKey, [id]));
      m.read = true;
      return true;
  }

  /**
   * 把时间窗内的**已读**消息重新标记为未读（手动重试失败会话用）。
   *
   * 触发批当初被 drainUnread 置了已读；重试时按会话起止时间把它们翻回未读，
   * 唤醒流程就能重新取走它们。窗口向前放宽 5 分钟（容纳防抖聚批期），
   * 向后到会话结束 —— 窗口外的不动，避免误翻后来真正已读的历史。
   * @returns {number} 恢复为未读的条数
   */
  readIdsInWindow(chatKey, startedAt, endedAt) {
    const st = this.#state(chatKey);
    const winStart = Number(startedAt) - 5 * 60 * 1000;
    const winEnd = Number(endedAt || startedAt) + 1000;
    const ids = [];
    for (const m of st.messages) {
      if (m.self) continue;
      if (m.read && m.ts >= winStart && m.ts <= winEnd) ids.push(m.id);
    }
    return ids;
  }

  markUnreadInWindow(chatKey, startedAt, endedAt) {
    const st = this.#state(chatKey);
    const winStart = Number(startedAt) - 5 * 60 * 1000;
    const winEnd = Number(endedAt || startedAt) + 1000;
    const ids = [];
    const targets = [];
    for (const m of st.messages) {
      if (m.self) continue;
      if (m.read && m.ts >= winStart && m.ts <= winEnd) {
        ids.push(m.id);
        targets.push(m);
      }
    }
    if (!ids.length) return 0;
    
      this.#persist('markUnreadInWindow', () => this.repository.markUnreadByIds(chatKey, ids));
      for (const m of targets) m.read = false;
      return ids.length;
  }

  unreadCount(chatKey) {
    const st = this.#state(chatKey);
    return st.messages.filter((m) => !m.read && !m.self).length;
  }

  /** Re-queue exact local ids as unread (used when a shield leaves no visible trigger). */
  markEntriesUnread(chatKey, ids = []) {
    const set = new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isSafeInteger));
    if (!set.size) return 0;
    const st = this.#state(chatKey);
    const targets = st.messages.filter((m) => set.has(m.id) && !m.self);
    if (!targets.length) return 0;
    const persistIds = targets.filter((m) => m.read).map((m) => m.id);
    
      if (persistIds.length) {
        this.#persist('markEntriesUnread', () => {
          const updated = this.repository.markUnreadByIds(chatKey, persistIds);
          if (updated != null && Number(updated) !== persistIds.length) {
            throw Object.assign(new Error(`mark unread persisted ${Number(updated)}/${persistIds.length}`), { code: 'PERSIST_MISMATCH' });
          }
          return updated;
        });
      }
      for (const m of targets) m.read = false;
      return targets.length;
  }

  /** 精确恢复一组消息为已读（补偿本次重试刚翻回未读的 id；不动其它新消息）。 */
  markEntriesRead(chatKey, ids = []) {
    const set = new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isSafeInteger));
    if (!set.size) return 0;
    const st = this.#state(chatKey);
    const targets = st.messages.filter((m) => set.has(m.id) && !m.self);
    if (!targets.length) return 0;
    // 总是带全部目标 id 落一次幂等已读，避免持久化成功但调用方收到异常时
    // 内存仍显示已读而库里残留未读；不在目标集内的新消息不受影响。
    this.#persist('markEntriesRead', () => this.repository.markReadByIds(chatKey, targets.map((m) => m.id)));
    for (const m of targets) m.read = true;
    return targets.length;
  }

  /** 查看当前未读消息（不置已读），用于“等待中”会话的触发摘要。 */
  peekUnread(chatKey, limit = 3) {
    const st = this.#state(chatKey);
    const max = Math.max(1, Number(limit) || 3);
    const page = [];
    for (const m of st.messages) {
      if (m.read || m.self) continue;
      page.push(m);
      if (page.length >= max) break;
    }
    return this.attachForwardCards(chatKey, page);
  }

  /**
   * 查看 local id 严格大于 afterId 的未读消息（不置已读），按 id 升序返回至多 limit 条。
   * beforeId 可选上界（含）；扫描快照用高水位限制本次读取范围。
   * 作为唤醒有界分批扫描的稳定游标通道；不得用时间戳作为唯一游标。
   */
  peekUnreadAfter(chatKey, afterId = 0, limit = 500, beforeId = Infinity) {
    const st = this.#state(chatKey);
    const messages = st.messages;
    const after = Number(afterId) || 0;
    const max = Math.max(1, Number(limit) || 500);
    const beforeRaw = beforeId == null ? Infinity : Number(beforeId);
    const before = Number.isFinite(beforeRaw) ? beforeRaw : Infinity;
    const page = [];
    // st.messages 按 local_id 升序：先二分跳过游标之前的条目，再线性收集本页。
    let lo = 0;
    let hi = messages.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (Number(messages[mid]?.id) <= after) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < messages.length; i++) {
      const m = messages[i];
      if (Number(m.id) > before) break;
      if (m.read || m.self) continue;
      page.push(m);
      if (page.length >= max) break;
    }
    return this.attachForwardCards(chatKey, page);
  }

  /** 只读当前最大 local id（快照高水位，不落盘、不扫描历史）。 */
  peekMaxLocalId(chatKey) {
    const messages = this.#state(chatKey).messages;
    const last = messages[messages.length - 1];
    const id = Number(last?.id);
    return Number.isFinite(id) && id > 0 ? id : 0;
  }

  /**
   * 给一批消息挂上合并转发卡片元信息（不落盘、不影响聊天 UI）。
   * 只对文本里带转发占位符的消息查 forward_records；一次批量查询。
   */  attachForwardCards(chatKey, messages = [], eligibility = null) {
    if (!this.forwardRepository || !Array.isArray(messages) || !messages.length) return messages;
    const candidates = messages.filter((m) => !m.self && m.mid != null && /\[(合并转发|转发消息)/.test(String(m.text ?? '')));
    if (!candidates.length) return messages;
    let rows = [];
    try { rows = this.forwardRepository.getMany(chatKey, candidates.map((m) => m.mid)); } catch { return messages; }
    const byMid = new Map(rows.map((row) => [String(row.mid), row]));
    for (const message of candidates) {
      const row = byMid.get(String(message.mid));
      if (!row) { delete message.forward; continue; }
      const summaryCoverage = summaryCoverageOf(row.summary_json);
      message.forward = {
        fetchStatus: row.fetch_status,
        snapshotStatus: row.snapshot_status,
        identityState: row.identity_state,
        identityMatched: Number(row.identity_matched) || 0,
        identityChecked: Number(row.identity_checked) || 0,
        total: Number(row.source_node_total) || 0,
        stored: Number(row.snapshot_node_count) || 0,
        complete: row.content_complete === 1,
        summaryStatus: row.summary_status,
        summaryText: row.summary_text ? String(row.summary_text) : '',
        ...(summaryCoverage ? { summaryCoverage } : {}),
      };
      // Full Inline：小且完整的记录直接带原文，省一次 read_forward 调用。
      const inlineMaxNodes = Math.max(1, Number(getConfig().forward?.context?.inlineMaxNodes) || 20);
      let forwardVerified = !eligibility;
      if (row.content_complete === 1 && message.forward.total > 0 && message.forward.total <= inlineMaxNodes) {
        try {
          const local = this.forwardRepository.getSnapshot(chatKey, message.mid);
          if (local) {
            const view = eligibility
              ? filterForwardSnapshotForRead(local.snapshot, eligibility, chatKey)
              : { snapshot: local.snapshot, withheld: 0, unverifiable: null };
            // 本轮有读取排除时，无法证明不含隐藏节点的转发不内联；卡片仍在，模型可显式展开。
            const shielded = view.unverifiable ? 'unverifiable' : (view.withheld > 0 ? view.withheld : 0);
            if (!shielded) {
              forwardVerified = true;
              const inline = renderForwardSnapshotInline(view.snapshot, {
                maxChars: Number(getConfig().forward?.context?.maxInlineChars) || 2000,
              });
              if (!inline.truncated) message.forward.inlineText = inline.text;
            } else {
              message.forward.shielded = shielded;
            }
          }
        } catch { /* 快照解码失败时退回卡片 */ }
      }
      // Summary text is chat-derived and has no per-node coverage. Unless the
      // snapshot itself was proven safe, a scoped Run must not see it.
      if (eligibility && !forwardVerified) {
        message.forward.summaryText = '';
        message.forward.summaryStatus = 'withheld';
        message.forward.shielded ??= 'unverifiable';
      }
    }
    return messages;
  }

  /** Per-chat model-context visibility (single compiled rule; service cache invalidation owns freshness). */
  modelVisibility(chatKey) {
    const compiled = this.outboundVisibility?.compiledFor?.(chatKey) ?? null;
    if (!compiled) return isModelContextEligible;
    return (message) => compiled.visible(message);
  }

  #forModelFilter(chatKey, messages) {
    const visible = this.modelVisibility(chatKey);
    return messages.filter((m) => !m.recalled && visible(m));
  }

  /** 单条消息可见覆盖（可选端口；未开启/旧库返回空数组）。 */
  listMessageOverrides(chatKey) {
    try { return this.scopeTags?.listOverrides?.(chatKey) ?? []; }
    catch { return []; }
  }

  recent(chatKey, { limit = 80, offset = 0, includeSelf = true, forModel = false, eligibility = null } = {}) {
    const st = this.#state(chatKey);
    const messages = st.messages;
    const max = Math.max(1, Number(limit) || 1);
    let skip = Math.max(0, Number(offset) || 0);
    // forModel 与 recentDay/recentBetween 同口径：非对话来源 + 撤回消息都不给模型。
    const visible = forModel ? this.modelVisibility(chatKey) : null;
    if (skip >= messages.length) return this.attachForwardCards(chatKey, [], eligibility);
    const page = [];
    // offset = 从尾部跳过最近 N 条匹配项；过滤发生在 offset/limit 之前。
    // 从尾部反向收集到够数即停，再翻转为升序返回；只读，不修改 st.messages。
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!includeSelf && m.self) continue;
      if (forModel) {
        if (m.recalled) continue;
        if (!visible(m)) continue;
      }
      if (eligibility && !eligibility.visible(chatKey, m)) continue;
      if (skip > 0) { skip--; continue; }
      page.push(m);
      if (page.length >= max) break;
    }
    page.reverse();
    return this.attachForwardCards(chatKey, page, eligibility);
  }

  /** 日切参数：配置缺失时退回默认（90 分钟 / Asia/Shanghai）。 */
  #dayOptions() {
    const cfg = getConfig().store || {};
    const gap = Number(cfg.logicalDayGapMinutes);
    return {
      gapMinutes: Number.isFinite(gap) && gap > 0 ? gap : 90,
      timeZone: String(cfg.logicalDayTimeZone || 'Asia/Shanghai')
    };
  }

  /** 某会话的逻辑日索引（控制台“按天查看”与工具召回共用）。 */
  daySummaries(chatKey, { limit = 0 } = {}) {
    const state = this.#state(chatKey);
    const options = this.#dayOptions();
    const lastId = state.messages.length ? Number(state.messages[state.messages.length - 1]?.id) || 0 : 0;
    const cacheKey = `${state.messages.length}:${lastId}:${options.gapMinutes}:${options.timeZone}`;
    let cached = this.dayCache.get(chatKey);
    if (!cached || cached.key !== cacheKey) {
      cached = { key: cacheKey, days: summarizeLogicalDays(state.messages, options) };
      this.dayCache.set(chatKey, cached);
      if (this.dayCache.size > 500) this.dayCache.clear();
    }
    return limit > 0 ? cached.days.slice(-Math.max(1, Number(limit) || 1)) : cached.days;
  }

  /** 某个逻辑日的消息；forModel=true 时排除系统输出与撤回消息。 */
  recentDay(chatKey, dayKey, { limit = 3000, forModel = false, eligibility = null } = {}) {
    const key = normalizeDayKey(dayKey);
    if (!key) return [];
    let messages = messagesForLogicalDay(this.#state(chatKey).messages, key, this.#dayOptions());
    if (forModel) messages = this.#forModelFilter(chatKey, messages);
    if (eligibility) messages = messages.filter((m) => eligibility.visible(chatKey, m));
    const max = Math.max(0, Number(limit) || 0);
    return this.attachForwardCards(chatKey, max > 0 ? messages.slice(-max) : messages, eligibility);
  }

  /** 时间区间消息；forModel=true 时排除系统输出与撤回消息。 */
  recentBetween(chatKey, { since = null, until = null, limit = 3000, forModel = false, eligibility = null } = {}) {
    let messages = messagesBetween(this.#state(chatKey).messages, { since, until });
    if (forModel) messages = this.#forModelFilter(chatKey, messages);
    if (eligibility) messages = messages.filter((m) => eligibility.visible(chatKey, m));
    const max = Math.max(0, Number(limit) || 0);
    return this.attachForwardCards(chatKey, max > 0 ? messages.slice(-max) : messages, eligibility);
  }

  findByMid(chatKey, mid) {
    const st = this.#state(chatKey);
    const target = String(mid);
    return st.messages.find((m) => String(m.mid) === target) || null;
  }

  /**
   * 批量按 LocalChannel mid 查询（只读；不建立/维护常驻索引，单次线性扫描）。
   * 与逐条 findByMid 同语义：String(mid) 比较、重复 mid 取首次命中、不过滤
   * recalled/不可见消息、按 chatKey 隔离。返回 Map<String(mid), 消息对象>；
   * 未命中的 mid 不写入结果（get 返回 undefined）。空列表直接返回空 Map，
   * 不触发加载也不扫描历史。
   */
  findByMids(chatKey, mids) {
    const iterable = Array.isArray(mids)
      || (mids && typeof mids !== 'string' && typeof mids[Symbol.iterator] === 'function');
    if (!iterable) return new Map();
    const targets = new Set();
    for (const mid of mids) targets.add(String(mid));
    if (targets.size === 0) return new Map();
    const st = this.#state(chatKey);
    const found = new Map();
    let remaining = targets.size;
    for (const m of st.messages) {
      const key = String(m.mid);
      if (!targets.has(key) || found.has(key)) continue;
      found.set(key, m);
      remaining -= 1;
      if (remaining === 0) break;
    }
    return found;
  }

  /**
   * 标记一条消息已被用户撤回（按 LocalChannel 消息 id）。
   * 撤回的消息后续不再发给大模型（buildPastState 会过滤 recalled）。
   * @returns {boolean} 是否找到并标记了
   */
  markRecalled(chatKey, mid) {
    const st = this.#state(chatKey);
    const target = String(mid);
    const m = st.messages.find((x) => String(x.mid) === target);
    if (!m) return false;
    
      // 按 local_id 精确定位：同一 mid 在历史里可能重复，不能整批改。
      this.#persist('markRecalled', () => this.repository.recallById(chatKey, m.id));
      m.recalled = true;
      m.read = true;
      if (m.mid != null) {
        try { this.forwardRepository?.tombstone(chatKey, m.mid); } catch { /* 删除传播失败不回滚聊天状态 */ }
      }
      return true;
  }

  /**
   * 按 LocalChannel 消息 id 更新一条已存档消息（文本/补媒体），并落盘。
   * 用途：read_forward 工具把"合并转发占位符"永久升级成展开后的文本
   * —— 一次展开，以后谁（模型/存档页/金句）都直接读到内容。
   */
  updateByMid(chatKey, mid, { text, appendMedia = [] } = {}) {
    const st = this.#state(chatKey);
    const target = String(mid);
    const m = st.messages.find((x) => String(x.mid) === target);
    if (!m) return false;
    const nextText = text != null ? String(text) : null;
    let nextMedia = null;
    if (appendMedia.length) {
      const media = Array.isArray(m.media) ? [...m.media] : [];
      const seen = new Set(media.map((x) => x && x.url));
      for (const x of appendMedia) {
        if (x && x.url && !seen.has(x.url)) { media.push(x); seen.add(x.url); }
      }
      nextMedia = media;
    }
    
      this.#persist('updateByMid', () => this.repository.updateMessageContent(chatKey, m.id, { text: nextText, media: nextMedia }));
      if (nextText != null) m.text = nextText;
      if (nextMedia) m.media = nextMedia;
      return true;
  }

  findByLocalId(chatKey, localId) {
    const st = this.#state(chatKey);
    return st.messages.find((m) => m.id === Number(localId)) || null;
  }

  /**
   * 删除指定本地 id 的消息（部分清除）。返回删掉的条数。
   * @param {string} chatKey
   * @param {number[]} localIds 本地递增 id 数组
   */
  removeByLocalIds(chatKey, localIds = []) {
    const st = this.#state(chatKey);
    const ids = new Set((Array.isArray(localIds) ? localIds : [localIds]).map(Number));
    if (!ids.size) return 0;
    const before = st.messages.length;
    const removedMids = [];
    const remaining = [];
    for (const m of st.messages) {
      if (ids.has(m.id)) {
        if (m.mid != null) removedMids.push(m.mid);
      } else {
        remaining.push(m);
      }
    }
    const removed = before - remaining.length;
    if (!removed) return 0;
    const state = this.#nextRemovalState(st, [...ids]);
    
      this.#persist('removeByLocalIds', () => this.repository.deleteMessages(chatKey, [...ids], { state }));
      try { this.scopeTags?.deleteTagsFor?.(chatKey, [...ids]); } catch { /* 标签孤儿不影响正文删除 */ }
      st.messages = remaining;
      this.#applyRemovalState(st, state);
    
    this.#removed(chatKey, [...ids]);
    for (const mid of removedMids) {
      try { this.forwardRepository?.tombstone(chatKey, mid); } catch { /* 删除传播失败不影响聊天删除结果 */ }
    }
    return removed;
  }

  /**
   * 清空某会话的全部消息（整体清除）。返回删掉的条数。
   * 会话文件保留（空 messages），下次来消息继续往里写。
   */
  clearChat(chatKey) {
    const st = this.#state(chatKey);
    const removed = st.messages.length;
    if (!removed) return 0;
    const state = { watermark: (Number(st.nextLocalId) || 1) - 1, deletedLocalIds: [] };
    
      this.#persist('clearChat', () => this.repository.clearMessages(chatKey, { state }));
      try { this.scopeTags?.deleteMessageTags?.(chatKey); } catch { /* 标签孤儿不影响正文清除 */ }
      st.messages = [];
      this.#applyRemovalState(st, state);
    
    this.#removed(chatKey, null);
    try { this.forwardRepository?.tombstoneChat(chatKey); } catch { /* optional */ }
    return removed;
  }

  /**
   * 仅屏蔽（不删除）：把某会话的全部未读标记为已读。
   * 与 markAllRead 相同语义，这里显式命名供"仅屏蔽、不再发送"场景调用。
   * 返回标记的条数。
   */
  muteUnread(chatKey) {
    return this.markAllRead(chatKey);
  }

  // ── 私聊读取规则 ───────────────────────────────────────────────────

  listReadRules(chatKey, options = {}) {
    return this.repository.listReadRules(chatKey, options);
  }

  addReadRule(rule) {
    return this.repository.insertReadRule(rule);
  }

  setReadRuleStatus(chatKey, ruleId, status, options = {}) {
    return this.repository.updateReadRuleStatus(chatKey, ruleId, status, options);
  }

  clearReadRules(chatKey, options = {}) {
    return this.repository.clearReadRules(chatKey, options);
  }

  deleteReadRules(chatKey) {
    return this.repository.deleteReadRules(chatKey);
  }

  #removed(chatKey, localIds) {
    // Reached only after the authoritative write returned; not a power-loss durability guarantee.
    try { Promise.resolve(this.onRemove?.(chatKey, localIds, { watermarkSaved: true })).catch(() => {}); } catch { /* optional evidence cleanup */ }
  }

  /** 计算删除账本的下一个状态（纯函数；JSON 与 SQLite 两种后端共用同一份规则）。 */
  #nextRemovalState(st, ids) {
    if (!ids) return { watermark: (Number(st.nextLocalId) || 1) - 1, deletedLocalIds: [] };
    const watermark = st.deletionWatermark || 0;
    const deleted = [...new Set([...(st.deletedLocalIds || []), ...ids])].filter(id => Number.isSafeInteger(id) && id > watermark);
    // Bounded source revocation ledger; overflow conservatively invalidates older source references.
    if (deleted.length > 4096) return { watermark: Math.max(...deleted), deletedLocalIds: [] };
    return { watermark, deletedLocalIds: deleted };
  }

  #applyRemovalState(st, state) {
    if (!state) return;
    if (state.watermark) st.deletionWatermark = state.watermark;
    if (Array.isArray(state.deletedLocalIds)) st.deletedLocalIds = state.deletedLocalIds;
  }

  wasExplicitlyDeleted(chatKey, localId) {
    const st = this.#state(chatKey);
    return localId <= (st.deletionWatermark || 0) || (st.deletedLocalIds || []).includes(localId);
  }

  /** 最近 senderId 出现过的活跃成员（带最后发言时间）。 */
  activeMembers(chatKey, limit = 10, { eligibility = null } = {}) {
    const st = this.#state(chatKey);
    const map = new Map();
    for (const m of st.messages) {
      if (m.self) continue;
      if (eligibility && !eligibility.visible(chatKey, m)) continue;
      const prev = map.get(m.senderId);
      if (!prev || prev.lastTs < m.ts) {
        map.set(m.senderId, { userId: m.senderId, name: m.senderName, lastTs: m.ts, count: (prev?.count || 0) + 1 });
      } else {
        prev.count += 1;
      }
    }
    return [...map.values()].sort((a, b) => b.lastTs - a.lastTs).slice(0, Math.max(1, limit));
  }

  /** 丢掉被数据库裁剪掉的最旧条目（maxPerChat 场景），保持内存与库一致。 */
  #dropLocalIds(st, ids) {
    const drop = new Set(ids.map(Number));
    st.messages = st.messages.filter((m) => !drop.has(m.id));
  }

  #trim(st) {
    if (this.maxPerChat > 0 && st.messages.length > this.maxPerChat) {
      st.messages.splice(0, st.messages.length - this.maxPerChat);
    }
  }
}
