// WakeCoordinator: owns the in-memory debounce/queue state and timers for one
// Orchestrator, plus the wake lifecycle (epoch, starting reservations, running
// ownership, capacity pumping) and dispatch-policy scheduling. Execute logic
// (model/session/LLM work) stays in Orchestrator via injected callbacks.
//
// Constructor option map (all callbacks optional unless noted):
//   store, sessions, runningChats (injected Set; else a new Set is exposed as
//     .runningChats), emit, noteNormalRun, adoptIngress, noteQueueStart,
//     noteQueueRequeue, recordSpan, sendControlNotice, isPaused, isAborted,
//     onDispatch, afterWakeTask, finishWaiting, discardWaiting,
//     restoreConsumption, wake (timer / capacity-pump launch callback).
// Existing timer behavior stays byte-for-byte compatible: it calls the
// injected `wake(chatKey, { waitingSessionId, reuseSessionId, decisionOwner? })`.
import { WAKE_DELAY_DEFAULTS } from './wake-delay-policy.js';
import { diagnosticErrorCode } from '../../observability/diagnostic-policy.js';
import { resolveDispatchPolicy, effectiveWakeDelay } from './dispatch-policy.js';
import {
  isChatStarting as computeChatStarting,
  occupiedSlotCount,
  wakeInvalidReason as computeWakeInvalidReason,
} from './wake-admission.js';

// Scheduler only needs a small dispatch-policy config view. It never imports
// the production host config: callers either inject `getConfig` or an explicit
// Config Provider (`configProvider.app.snapshot`). Without either, the
// scheduler uses synthetic dispatch defaults, which keeps standalone use
// deterministic and prevents silently reading another Application's config.
function resolveConfigReader(getConfigOption, configProvider) {
  if (typeof getConfigOption === 'function') return getConfigOption;
  if (configProvider && typeof configProvider === 'object') {
    const app = configProvider.app;
    if (app && typeof app.snapshot === 'function') {
      return () => app.snapshot() ?? {};
    }
  }
  return () => ({});
}

export function createChatScheduler({
  store,
  sessions,
  runningChats: injectedRunningChats = null,
  getConfig: injectedGetConfig = null,
  configProvider = null,
  emit = () => {},
  noteNormalRun = () => {},
  adoptIngress = () => {},
  noteQueueStart = () => {},
  noteQueueRequeue = () => {},
  recordSpan = () => {},
  finishWaiting = () => {},
  discardWaiting = () => {},
  restoreConsumption = () => {},
  afterWakeTask = () => {},
  wake = async () => {},
  isPaused = () => false,
  isAborted = () => false,
  sendControlNotice = () => {},
  onDispatch = () => {},
} = {}) {
  const getConfig = resolveConfigReader(injectedGetConfig, configProvider);
  const runningChats = injectedRunningChats || new Set();
  const wakeTimers = new Map();
  const pendingWake = new Set();
  const pendingSessions = new Map();
  const wakeDecisions = new Map();
  // decision 带所有权版本：旧任务收尾/早退只能清理自己登记的那一版，
  // 不能按 chatKey 误删暂停恢复或新任务刚写入的 decision。
  const decisionOwners = new Map();
  let decisionSeq = 0;
  const verifiedWakes = new Set();
  // verified 标记带所有权版本：旧 Wake 的收尾只能释放自己登记的那一版，
  // 不能误删暂停恢复后新调度登记的 verifiedWakes。
  const verifiedOwners = new Map();
  let verifiedSeq = 0;
  const imageBatches = new Map();
  function markVerified(chatKey) {
    const owner = ++verifiedSeq;
    verifiedWakes.add(chatKey);
    verifiedOwners.set(chatKey, owner);
    return owner;
  }
  function clearVerified(chatKey) {
    verifiedWakes.delete(chatKey);
    verifiedOwners.delete(chatKey);
  }
  function releaseVerified(chatKey, owner) {
    if (owner == null) return false;
    if (verifiedOwners.get(chatKey) !== owner) return false;
    verifiedOwners.delete(chatKey);
    verifiedWakes.delete(chatKey);
    return true;
  }
  function setDecision(chatKey, decision) {
    decisionOwners.set(chatKey, ++decisionSeq);
    wakeDecisions.set(chatKey, decision);
  }
  // Re-issue ownership for an already accepted decision when the capacity queue
  // takes it over from the timer/task that produced it. The old owner's cleanup
  // then cannot clear the queued decision.
  function claimDecisionOwner(chatKey) {
    if (!wakeDecisions.has(chatKey)) return null;
    const owner = ++decisionSeq;
    decisionOwners.set(chatKey, owner);
    return owner;
  }
  function clearDecision(chatKey, owner = null) {
    if (owner != null && decisionOwners.get(chatKey) !== owner) return false;
    wakeDecisions.delete(chatKey);
    decisionOwners.delete(chatKey);
    return true;
  }
  function takeDecision(chatKey, owner = null) {
    if (owner != null && decisionOwners.get(chatKey) !== owner) return null;
    if (!wakeDecisions.has(chatKey)) return null;
    const decision = wakeDecisions.get(chatKey);
    wakeDecisions.delete(chatKey);
    decisionOwners.delete(chatKey);
    return decision ?? null;
  }
  // 容量队列：并发上限已满时等待的会话，按入队顺序 FIFO，同一 chatKey 只保留一项。
  // 与固定 3s 重试不同，它不创建独立定时器；运行槽释放时由 pumpCapacity 取出。
  const capacityQueue = [];
  const capacityQueued = new Map();

  // ── Wake lifecycle state (migrated from Orchestrator) ───────────────────
  let wakeEpoch = 0;
  // 仍在异步准备期、尚未提交 runningChats 的任务（用于暂停/停止时只收尾它们自己的等待会话）。
  const startingTasks = new Set();
  // 已占并发名额、但尚未提交 runningChats 的 Wake 任务：chatKey -> task。
  // 容量队列派发与直接 Wake 共用；用任务对象所有权防止旧任务误删新任务占位。
  const queuedStarting = new Map();
  const inFlightWakes = new Set();
  let pumpingCapacity = false;
  // runningChats 的运行占位所有权：chatKey -> 本次执行的 token。清理时只删自己拥有的状态。
  const runningOwners = new Map();

  function getEpoch() {
    return wakeEpoch;
  }

  function effectiveCapacity() {
    try {
      return resolveDispatchPolicy(getConfig()).maxConcurrentRuns;
    } catch {
      return resolveDispatchPolicy({}).maxConcurrentRuns;
    }
  }

  function schedule(chatKey, ms, { reuseSessionId = null, verified = false, decision = null, wakeStart = null } = {}) {
    // 不可重置：已在倒计时中就不动它；调用方在原地重试前已确保旧定时器到期。
    if (pendingWake.has(chatKey)) return false;
    pendingWake.add(chatKey);
    if (decision) setDecision(chatKey, decision);
    else clearDecision(chatKey);
    if (verified || decision?.verified) markVerified(chatKey);
    arm(chatKey, ms, { reuseSessionId, wakeStart });
    return true;
  }

  /**
   * Orchestrator dispatch policy facade: computes the debounce delay from
   * runtime config + unread count, reports the dispatch decision, then arms
   * the normal millisecond-level scheduler timer. On schedule failure the
   * half-created pending entry is cancelled before rethrowing.
   */
  function scheduleWake(chatKey, delay = null, { reuseSessionId = null, verified = false, decision = null, wakeStart = null } = {}) {
    const cfg = getConfig();
    const dispatch = resolveDispatchPolicy(cfg);
    // pendingCount 用“本会话未读条数”（连发判断），不是待唤醒会话数。
    const pendingUnread = Math.max(1, Number(store?.unreadCount?.(chatKey)) || 1);
    const computedDelay = effectiveWakeDelay(dispatch, { pendingCount: pendingUnread });
    const ms = delay === null || delay === undefined
      ? Math.max(0, Number(computedDelay) || 0)
      : Math.max(0, Number(delay) || 0);
    onDispatch({ strategy: dispatch.strategy, wakeDelayMs: ms, pendingUnread });
    try {
      return schedule(chatKey, ms, { reuseSessionId, verified, decision, wakeStart });
    } catch (error) {
      // 调度期创建等待会话失败（如持久化失败）：清掉本次尚未建立定时器的半成品索引。
      try { cancel(chatKey); } catch { /* ignore cleanup failure */ }
      throw error;
    }
  }

  function arm(chatKey, ms, { reuseSessionId = null, wakeStart = null } = {}) {
    const waitUntil = Date.now() + ms;
    const previousTimer = wakeTimers.get(chatKey);
    if (previousTimer) clearTimeout(previousTimer);
    wakeTimers.delete(chatKey);

    // 创建/复用“等待中”会话（UI 可见）：触发摘要取当前未读第一条。
    if (!reuseSessionId && !runningChats.has(chatKey)) {
      const unread = store.peekUnread(chatKey, 3);
      const first = unread[0];
      const summary = first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '等待新消息聚批';
      const existing = pendingSessions.get(chatKey);
      if (existing) {
        const live = sessions.updateWaiting(existing, {
          waitUntil,
          triggerSummary: summary,
          trigger: unread,
        }, { onUpdate: noteQueueStart });
        if (live) emit('session-update', live.id);
        else pendingSessions.delete(chatKey);
      }
      if (!pendingSessions.has(chatKey)) {
        const session = sessions.create({
          chatKey,
          trigger: unread,
          triggerSummary: summary,
          status: 'waiting',
          waitUntil,
        });
        adoptIngress(session, unread);
        noteQueueStart(session);
        if (wakeStart) recordSpan(session, 'Wake', wakeStart.wall, performance.now() - wakeStart.tick, { mode: 'trigger' });
        pendingSessions.set(chatKey, session.id);
        noteNormalRun(chatKey, session.id);
        emit('session-start', { sessionId: session.id, chatKey, status: 'waiting', triggerSummary: summary });
      }
      emit('chat-update', chatKey);
    } else {
      const waitingId = pendingSessions.get(chatKey);
      const live = waitingId ? sessions.updateWaiting(waitingId, { waitUntil }) : null;
      if (live) emit('session-update', waitingId);
    }

    const decisionOwner = decisionOwners.get(chatKey) ?? null;
    const timer = setTimeout(() => {
      if (wakeTimers.get(chatKey) === timer) wakeTimers.delete(chatKey);
      pendingWake.delete(chatKey);
      clearImageBatch(chatKey);
      const waitingId = pendingSessions.get(chatKey);
      pendingSessions.delete(chatKey);
      const verifiedOwner = verifiedOwners.get(chatKey) ?? null;
      if (isPaused() || isAborted() || runningChats.has(chatKey)) {
        if (waitingId) {
          finishWaiting(waitingId, 'aborted', '', isAborted() ? 'bot-stopped' : isPaused() ? 'bot-paused' : 'chat-already-running');
        }
        if (decisionOwner != null) clearDecision(chatKey, decisionOwner);
        releaseVerified(chatKey, verifiedOwner);
        return;
      }
      const wakeOptions = { waitingSessionId: waitingId ?? null, reuseSessionId: reuseSessionId ?? null };
      if (decisionOwner != null) wakeOptions.decisionOwner = decisionOwner;
      wake(chatKey, wakeOptions)
        .catch((error) => console.error(`[orchestrator] wake ${chatKey} 出错:`, diagnosticErrorCode(error)))
        .finally(() => {
          if (decisionOwner != null) clearDecision(chatKey, decisionOwner);
          releaseVerified(chatKey, verifiedOwner);
        });
    }, ms);
    wakeTimers.set(chatKey, timer);
  }

  /**
   * 并发满：把会话放进容量队列（同一 chatKey 去重，保留原排队位置）。
   * 不设固定等待时间；waitUntil=null 表示等待运行槽而不是防抖倒计时。
   */
  function enqueueCapacity(chatKey, { waitingSessionId = null, reuseSessionId = null } = {}) {
    const existing = capacityQueued.get(chatKey);
    if (existing) {
      if (wakeDecisions.has(chatKey)) existing.decisionOwner = claimDecisionOwner(chatKey);
      if (waitingSessionId) {
        existing.waitingSessionId = waitingSessionId;
        pendingSessions.set(chatKey, waitingSessionId);
        const live = sessions.requeueWaiting?.(waitingSessionId, {
          waitUntil: null,
          onUpdate: (session) => noteQueueRequeue(session),
        });
        if (live) emit('session-update', waitingSessionId);
      }
      if (reuseSessionId) existing.reuseSessionId = reuseSessionId;
      pendingWake.add(chatKey);
      return false;
    }
    // 防抖/重排定时器若还挂在表上，入队后由队列接管，避免残留计时器再拉起一次。
    const timer = wakeTimers.get(chatKey);
    if (timer) clearTimeout(timer);
    wakeTimers.delete(chatKey);
    const verified = Boolean(verifiedWakes.has(chatKey) || wakeDecisions.get(chatKey)?.verified);
    const entry = {
      chatKey,
      waitingSessionId,
      reuseSessionId,
      verified,
      // 队列项接管 verified / decision 所有权；旧定时器收尾释放旧版本不会清掉这里的标记。
      verifiedOwner: verified ? markVerified(chatKey) : null,
      decisionOwner: claimDecisionOwner(chatKey),
      enqueuedAt: Date.now(),
    };
    capacityQueue.push(entry);
    capacityQueued.set(chatKey, entry);
    pendingWake.add(chatKey);
    if (waitingSessionId) {
      pendingSessions.set(chatKey, waitingSessionId);
      const live = sessions.requeueWaiting?.(waitingSessionId, {
        waitUntil: null,
        onUpdate: (session) => noteQueueRequeue(session),
      });
      if (live) emit('session-update', waitingSessionId);
      else {
        entry.waitingSessionId = null;
        pendingSessions.delete(chatKey);
      }
    }
    return true;
  }

  /** 运行槽释放时按 FIFO 取出下一个等待会话；无等待返回 null。 */
  function dequeueCapacity() {
    while (capacityQueue.length) {
      const entry = capacityQueue.shift();
      capacityQueued.delete(entry.chatKey);
      if (!pendingWake.has(entry.chatKey)) {
        releaseVerified(entry.chatKey, entry.verifiedOwner);
        if (entry.decisionOwner != null) clearDecision(entry.chatKey, entry.decisionOwner);
        continue;
      }
      pendingWake.delete(entry.chatKey);
      const waitingSessionId = entry.waitingSessionId ?? pendingSessions.get(entry.chatKey) ?? null;
      pendingSessions.delete(entry.chatKey);
      if (entry.verified) {
        if (!verifiedWakes.has(entry.chatKey) || verifiedOwners.get(entry.chatKey) == null) {
          entry.verifiedOwner = markVerified(entry.chatKey);
        } else {
          verifiedWakes.add(entry.chatKey);
        }
      }
      return {
        chatKey: entry.chatKey,
        waitingSessionId,
        reuseSessionId: entry.reuseSessionId ?? null,
        enqueuedAt: entry.enqueuedAt,
        verifiedOwner: entry.verifiedOwner ?? null,
        decisionOwner: entry.decisionOwner ?? null,
      };
    }
    return null;
  }

  /**
   * 暂停 / 停止：撤掉所有等待中的定时器与容量队列，等待会话以对应原因收尾。
   * 清掉 pendingWake/wakeDecisions/verifiedWakes 后，恢复或运行槽释放都不会再拉起旧任务。
   */
  function abortPending(reason = 'bot-paused') {
    for (const timer of wakeTimers.values()) clearTimeout(timer);
    wakeTimers.clear();
    const waitingIds = new Set();
    for (const sessionId of pendingSessions.values()) if (sessionId) waitingIds.add(sessionId);
    for (const entry of capacityQueue) {
      if (entry.waitingSessionId) waitingIds.add(entry.waitingSessionId);
    }
    capacityQueue.length = 0;
    capacityQueued.clear();
    pendingWake.clear();
    pendingSessions.clear();
    wakeDecisions.clear();
    decisionOwners.clear();
    verifiedWakes.clear();
    verifiedOwners.clear();
    imageBatches.clear();
    for (const sessionId of waitingIds) finishWaiting(sessionId, 'aborted', '', reason);
    return waitingIds.size;
  }

  function cancel(chatKey, { discard = true } = {}) {
    const timer = wakeTimers.get(chatKey);
    if (timer) clearTimeout(timer);
    wakeTimers.delete(chatKey);
    const queueIndex = capacityQueue.findIndex((entry) => entry.chatKey === chatKey);
    if (queueIndex >= 0) capacityQueue.splice(queueIndex, 1);
    capacityQueued.delete(chatKey);
    const waitingId = pendingSessions.get(chatKey);
    pendingSessions.delete(chatKey);
    pendingWake.delete(chatKey);
    clearVerified(chatKey);
    clearDecision(chatKey);
    clearImageBatch(chatKey);
    if (waitingId && discard) discardWaiting(waitingId);
    return Boolean(waitingId);
  }

  function clearImageBatch(chatKey) {
    imageBatches.delete(chatKey);
  }

  function noteImageBatch(chatKey) {
    const state = imageBatches.get(chatKey) || { count: 0, nextNotice: WAKE_DELAY_DEFAULTS.imageBatchNoticeEvery };
    state.count += 1;
    if (state.count >= state.nextNotice) {
      const count = state.count;
      state.nextNotice = (Math.floor(count / WAKE_DELAY_DEFAULTS.imageBatchNoticeEvery) + 1) * WAKE_DELAY_DEFAULTS.imageBatchNoticeEvery;
      sendControlNotice(chatKey, `已收到 ${count} 条，继续发即可；停止发送 5 秒后我会统一处理。`, 'image-batch-notice');
    }
    imageBatches.set(chatKey, state);
  }

  /** 新图片到达：只刷新等待时间与计数，不重新判定。 */
  function refreshImageBatch(chatKey) {
    if (!pendingWake.has(chatKey)) return false;
    noteImageBatch(chatKey);
    if (capacityQueued.has(chatKey)) {
      // 正在等运行槽：不另起防抖定时器，消息留待该会话获得槽位时整批处理。
      onDispatch({ wakeDelayMs: WAKE_DELAY_DEFAULTS.privateImageOnly, delayClass: 'private-image-only' });
      return true;
    }
    arm(chatKey, WAKE_DELAY_DEFAULTS.privateImageOnly);
    onDispatch({ wakeDelayMs: WAKE_DELAY_DEFAULTS.privateImageOnly, delayClass: 'private-image-only' });
    return true;
  }

  /** 私聊图文到达：取消原定时器，保留原决策立即执行。 */
  function promote(chatKey) {
    if (!pendingWake.has(chatKey)) return false;
    clearImageBatch(chatKey);
    if (capacityQueued.has(chatKey)) {
      // 等运行槽时只能保持排队；不套用 0ms 定时器制造额外并发唤醒。
      onDispatch({ wakeDelayMs: 0, delayClass: 'private-text-image' });
      return true;
    }
    arm(chatKey, 0);
    onDispatch({ wakeDelayMs: 0, delayClass: 'private-text-image' });
    return true;
  }

  // ── Wake lifecycle methods (migrated from Orchestrator) ─────────────────

  function isChatStarting(chatKey) {
    return computeChatStarting(chatKey, {
      queuedStarting,
      startingTasks,
    });
  }

  function isRunning(chatKey) {
    return runningChats.has(chatKey);
  }

  function hasPendingWake(chatKey) {
    return pendingWake.has(chatKey);
  }

  function isVerified(chatKey) {
    return verifiedWakes.has(chatKey);
  }

  /** 当前有效占用的并发名额：runningChats 与启动占位按 chatKey 去重计数。 */
  function occupiedSlots() {
    return occupiedSlotCount({ runningChats, queuedStarting });
  }

  function isRunningOwner(chatKey, token) {
    if (token == null) return false;
    return runningOwners.has(chatKey) && runningOwners.get(chatKey) === token;
  }

  function beginRunning(chatKey, token) {
    runningOwners.set(chatKey, token);
    runningChats.add(chatKey);
    return token;
  }

  /** 只释放自己拥有的运行占位，不误删后来任务的状态。 */
  function releaseRunning(chatKey, token) {
    if (!isRunningOwner(chatKey, token)) return false;
    runningOwners.delete(chatKey);
    runningChats.delete(chatKey);
    return true;
  }

  /** 只释放 task 自己拥有的启动占位。 */
  function releaseTaskReservation(task) {
    if (!task?.reserved) return false;
    const owned = queuedStarting.get(task.chatKey) === task;
    if (owned) queuedStarting.delete(task.chatKey);
    task.reserved = false;
    return owned;
  }

  function reserveTask(task) {
    if (!task?.chatKey) return false;
    task.reserved = true;
    queuedStarting.set(task.chatKey, task);
    return true;
  }

  function releaseTaskHolding(task) {
    const releasedReservation = releaseTaskReservation(task);
    if (task?.verifiedOwner != null) {
      releaseVerified(task.chatKey, task.verifiedOwner);
      task.verifiedOwner = null;
    }
    if (task?.decisionOwner != null) {
      clearDecision(task.chatKey, task.decisionOwner);
      task.decisionOwner = null;
    }
    return releasedReservation;
  }

  /**
   * 统一执行资格 guard：所有异步准备步骤返回后、正式进入 runningChats 前都走这里。
   * 返回无效原因码；null 表示仍可继续。失效任务只能收尾自己的等待会话。
   */
  function wakeInvalidReason(task, options = {}) {
    return computeWakeInvalidReason(task, options, {
      aborted: isAborted(),
      paused: isPaused(),
      wakeEpoch,
      runningChats,
      queuedStarting,
      sessions,
    });
  }

  /**
   * 并发检查：满则释放占位并进入容量队列；有空位则登记启动占位。
   * @returns {boolean} true 已获准继续（已 reserveTask），false 已排队等待。
   */
  function admitOrQueue(task, {
    waitingSessionId = task?.waitingSessionId ?? null,
    reuseSessionId = task?.reuseSessionId ?? null,
    capacity,
  } = {}) {
    if (!task?.chatKey) return false;
    const limit = capacity === undefined || capacity === null ? effectiveCapacity() : Number(capacity);
    const occupied = occupiedSlots() - (task.reserved ? 1 : 0);
    if (!Number.isFinite(limit) || occupied >= limit) {
      releaseTaskReservation(task);
      enqueueCapacity(task.chatKey, { waitingSessionId, reuseSessionId });
      return false;
    }
    reserveTask(task);
    return true;
  }

  /** 失效任务只恢复自己未产生业务效果的消费，并收尾自己的等待会话。 */
  function settleInvalidTask(task, reason, error = '') {
    try { restoreConsumption(task); } catch (restoreError) {
      console.error(`[orchestrator] 移除无效 Wake 时恢复消费失败:`, diagnosticErrorCode(restoreError));
    }
    const sessionId = task?.waitingSessionId;
    if (!sessionId) return;
    finishWaiting(sessionId, 'aborted', '', reason);
  }

  /**
   * 暂停/停止：递增生命周期版本，释放所有准备期占位并收尾失效任务自己的等待会话。
   * startingTasks 由 wake 包装器 finally 收尾，这里不清空。
   */
  function invalidate(reason) {
    wakeEpoch += 1;
    for (const task of queuedStarting.values()) {
      if (task && typeof task === 'object') task.reserved = false;
    }
    queuedStarting.clear();
    const snapshot = [...startingTasks];
    for (const task of snapshot) settleInvalidTask(task, reason);
    return snapshot.length;
  }

  /** 运行槽释放时按 FIFO 立即派发容量队列（无独立定时器）。 */
  function pumpCapacity() {
    if (pumpingCapacity) return;
    pumpingCapacity = true;
    try {
      if (isAborted() || isPaused()) return;
      const capacity = effectiveCapacity();
      while (true) {
        if (occupiedSlots() >= capacity) break;
        const next = dequeueCapacity();
        if (!next) break;
        const { chatKey, waitingSessionId = null, reuseSessionId = null, verifiedOwner = null, decisionOwner = null } = next;
        const releaseDropped = () => {
          if (verifiedOwner != null) releaseVerified(chatKey, verifiedOwner);
          if (decisionOwner != null) clearDecision(chatKey, decisionOwner);
        };
        if (isAborted() || isPaused()) {
          releaseDropped();
          if (waitingSessionId) finishWaiting(waitingSessionId, 'aborted', '', isAborted() ? 'bot-stopped' : 'bot-paused');
          continue;
        }
        if (runningChats.has(chatKey) || isChatStarting(chatKey)) {
          releaseDropped();
          if (waitingSessionId) finishWaiting(waitingSessionId, 'aborted', '', 'chat-already-running');
          continue;
        }
        const token = {
          chatKey,
          epoch: wakeEpoch,
          waitingSessionId,
          reuseSessionId,
          proactive: false,
          reserved: true,
          verifiedOwner: verifiedOwner ?? null,
          decisionOwner: decisionOwner ?? null,
        };
        queuedStarting.set(chatKey, token);
        let launched;
        try {
          launched = wake(chatKey, { waitingSessionId, reuseSessionId, reservation: token });
        } catch (error) {
          console.error(`[orchestrator] queued wake ${chatKey} 出错:`, diagnosticErrorCode(error));
          releaseTaskHolding(token);
          continue;
        }
        Promise.resolve(launched)
          .catch((error) => console.error(`[orchestrator] queued wake ${chatKey} 出错:`, diagnosticErrorCode(error)))
          .finally(() => {
            if (releaseTaskReservation(token)) pumpCapacity();
          });
      }
    } finally {
      pumpingCapacity = false;
    }
  }

  /**
   * Full wake wrapper (replaces Orchestrator's wake wrapper): checks abort,
   * creates/reuses the wake task, tracks it in startingTasks/inFlightWakes,
   * runs executeWake at a microtask boundary, then releases holdings and pumps.
   */
  async function wakeTask(chatKey, options = {}, executeWake = null) {
    const opts = options && typeof options === 'object' ? options : {};
    if (isAborted()) {
      if (opts.reservation) releaseTaskHolding(opts.reservation);
      if (opts.decisionOwner != null) clearDecision(chatKey, opts.decisionOwner);
      return;
    }
    const task = opts.reservation ?? {
      chatKey,
      epoch: wakeEpoch,
      waitingSessionId: opts.waitingSessionId ?? null,
      proactive: opts.proactive === true,
      reserved: false,
      verifiedOwner: opts.verifiedOwner ?? null,
      decisionOwner: opts.decisionOwner ?? null,
    };
    startingTasks.add(task);
    const inflight = Promise.resolve().then(() => (typeof executeWake === 'function' ? executeWake(task, opts) : undefined));
    inFlightWakes.add(inflight);
    try {
      return await inflight;
    } finally {
      inFlightWakes.delete(inflight);
      startingTasks.delete(task);
      const released = releaseTaskHolding(task);
      if (released) pumpCapacity();
      try {
        const pending = afterWakeTask(task);
        if (pending && typeof pending.catch === 'function') pending.catch(() => { /* best-effort */ });
      } catch { /* follow-up is best-effort */ }
    }
  }

  return {
    runningChats,
    startingTasks,
    queuedStarting,
    inFlightWakes,
    runningOwners,
    wakeTimers,
    pendingWake,
    pendingSessions,
    wakeDecisions,
    verifiedWakes,
    imageBatches,
    capacityQueue,
    capacityQueued,
    schedule,
    scheduleWake,
    arm,
    cancel,
    enqueueCapacity,
    dequeueCapacity,
    abortPending,
    releaseVerified,
    setDecision,
    clearDecision,
    takeDecision,
    refreshImageBatch,
    noteImageBatch,
    clearImageBatch,
    promote,
    getEpoch,
    currentEpoch: getEpoch,
    invalidate,
    isChatStarting,
    isRunning,
    hasPendingWake,
    isVerified,
    occupiedSlots,
    isRunningOwner,
    beginRunning,
    releaseRunning,
    reserveTask,
    releaseTaskReservation,
    releaseTaskHolding,
    wakeInvalidReason,
    admitOrQueue,
    settleInvalidTask,
    pumpCapacity,
    wake: wakeTask,
  };
}
