// Turn outcome: apply the per-turn control intent and persist the terminal state.
// Orchestrator supplies the mutable maps/callbacks; this module owns the order:
// reply-fidelity audit -> active-topic state -> session finish -> usage lineage -> event.
import { getConfigValue } from '../../runtime/public-config.js';
import { evaluateReplyFidelity } from './reply-fidelity.js';
import { compareDeliveryParity } from './delivery-parity.js';
import { lineageDb } from '../../storage/lineage/runtime.js';
import { linkModelUsage } from '../../storage/lineage/evidence.js';

export function createTurnOutcome({
  activeTopics,
  sessions,
  emit = () => {},
  clearSessionAbort = () => {},
  resolveAbortReason = null,
  releaseNormalIntent = () => {},
  getDeliveryRepo = () => null,
} = {}) {
  /**
   * R4：核对“回复里的完成态”与“工具结果里的 state”。
   * 只记录不拦截；session.outcome 只写类别与固定 state 集合。
   */
  function checkReplyFidelity(session) {
    try {
      const toolStates = (session.messages ?? [])
        .filter(entry => entry?.toolCall?.state)
        .map(entry => ({ name: entry.toolCall.name, state: entry.toolCall.state }));
      const texts = (session.sent ?? [])
        .filter(item => item && (item.type === undefined || item.type === 'text'))
        .map(item => item.text);
      const verdict = evaluateReplyFidelity({ toolStates, texts });
      if (!verdict.conflicts.length) return;
      session.outcome = {
        ...(session.outcome ?? {}),
        replyFidelity: {
          conflicts: verdict.conflicts.length,
          kinds: [...new Set(verdict.conflicts.map(item => item.kind))],
          states: verdict.states,
        },
      };
      console.warn(`[orchestrator] 回复与工具状态不一致（REPLY_STATE_CONFLICT）：${session.id}`);
    } catch { /* 保真检查失败不能影响回复 */ }
  }

  function activeState(chatKey) {
    if (getConfigValue('chatActive.enabled', false) !== true) {
      if (activeTopics.size) activeTopics.delete(chatKey);
      return null;
    }
    const state = activeTopics.get(chatKey);
    if (!state) return null;
    if (Date.now() > Number(state.until) || !String(state.topic || '').trim()) {
      activeTopics.delete(chatKey);
      return null;
    }
    return state;
  }

  /**
   * 活跃模式状态机：控制意图由 runner 写进 session.outcome.turn，这里只应用一次。
   * 非显式 finish（自动收尾、无工具结束等）不改变活跃期。
   */
  function finishTopic(session, tierInfo, proactive) {
    if (proactive) { delete session.activeTopic; return; }
    const turn = session.outcome?.turn ?? null;
    const explicit = turn?.finish === true || turn?.end === 'explicit-finish';
    if (!explicit) { delete session.activeTopic; return; }
    const enabled = getConfigValue('chatActive.enabled', false) === true;
    const ttlMinutes = getConfigValue('chatActive.ttlMinutes', undefined);
    const tier = tierInfo?.tier;
    const eligibleTier = Number.isFinite(Number(tier)) && tier >= 1 && tier <= 3;
    const topic = String(turn?.activeTopic ?? '').trim();
    const reason = String(turn?.summary ?? session.finishReason ?? '');
    const endTopic = turn?.endTopic === true || /话题(结束|终止|偏离)/.test(reason);
    const state = activeState(session.chatKey);
    if (enabled && topic && eligibleTier) {
      const ttlMs = Math.max(1, Number(ttlMinutes) || 30) * 60000;
      activeTopics.set(session.chatKey, { topic: topic.slice(0, 60), until: Date.now() + ttlMs });
      console.log(`[orchestrator] ${session.chatKey} 进入活跃期（话题长度：${topic.length}，${Math.round(ttlMs / 60000)} 分钟）`);
    } else if (state && endTopic) {
      activeTopics.delete(session.chatKey);
      console.log(`[orchestrator] ${session.chatKey} 活跃期结束（模型判断话题结束）`);
    } else if (state && !topic) {
      const ttlMs = Math.max(1, Number(ttlMinutes) || 30) * 60000;
      activeTopics.set(session.chatKey, { ...state, until: Date.now() + ttlMs });
    }
    // activeTopic 只服务本轮应用，清掉避免重试或下一轮继承。
    delete session.activeTopic;
  }

  function finishSession(session, result, options = {}) {
    // 只读对账：把 session.sent 与账本按已交付类型/数量比对，写入有界计数。
    // 账本不可用时保持缺失，不推断为 MATCH。
    try {
      const repo = typeof getDeliveryRepo === 'function' ? getDeliveryRepo() : null;
      if (repo && typeof repo.listOperationsByRun === 'function') {
        const operations = (repo.listOperationsByRun(session.runId || null, { traceId: session.id }) ?? [])
          .map(operation => ({ ...operation, items: repo.listItems?.(operation.id) ?? [] }));
        session.outcome = {
          ...(session.outcome ?? {}),
          deliveryParity: compareDeliveryParity({ session, operations, ledgerAvailable: true }),
        };
      }
    } catch { /* parity is optional and must not block session finish */ }
    let abortReason = '';
    if (result.status === 'aborted') {
      // Resolve before clearing the mark so user-abort / bot-stopped survive the
      // tool-boundary 'aborted' result path; fall back to the generic reason.
      try {
        const resolved = typeof resolveAbortReason === 'function' ? resolveAbortReason(session.id) : null;
        if (typeof resolved === 'string' && resolved) abortReason = resolved;
      } catch { /* reason lookup failure keeps generic reason */ }
      if (!abortReason) abortReason = 'agent-aborted';
      clearSessionAbort(session.id);
    }
    sessions.finish(session.id, result.status, abortReason);
    // S6-B：Usage 账本 → model_request / session 的派生证据。
    try {
      const db = lineageDb();
      if (db) linkModelUsage(db, { session, traceId: session.id });
    } catch { /* 用量谱系失败不影响会话结束 */ }
    // 本轮正常聊天一句话都没发（模型选择沉默）→ 释放意图，别让触发候选被白白压住。
    if (!(Array.isArray(session.sent) && session.sent.length)) releaseNormalIntent(options.chatKey);
    emit('session-end', {
      sessionId: session.id, chatKey: options.chatKey, status: result.status,
      abortReason: session.abortReason || (result.status === 'aborted' ? abortReason : null),
      sent: session.sent.length, finishReason: session.finishReason, outcome: session.outcome ?? null, usage: session.usage,
    });
  }

  return { activeState, checkReplyFidelity, finishTopic, finishSession };
}
