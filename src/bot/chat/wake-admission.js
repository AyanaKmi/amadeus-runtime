// Pure wake admission / ownership predicates extracted from Orchestrator's #wake closure.
// No timers, stores, sessions, model calls or network: callers own all state and mutations.
// Invalid/expired tasks are still settled by the Orchestrator; this module only decides why.

/** Same predicate as Orchestrator#isChatStarting (queued reservation or in-flight preparation). */
export function isChatStarting(chatKey, { queuedStarting, startingTasks } = {}) {
  const key = String(chatKey ?? '');
  if (!key) return false;
  if (queuedStarting?.has(key)) return true;
  for (const task of startingTasks ?? []) {
    if (task?.chatKey === key) return true;
  }
  return false;
}

/** Effective occupied run slots (runningChats deduped with queued startup reservations). */
export function occupiedSlotCount({ runningChats, queuedStarting } = {}) {
  let occupied = runningChats.size;
  for (const chatKey of queuedStarting.keys()) {
    if (!runningChats.has(chatKey)) occupied += 1;
  }
  return occupied;
}

/**
 * Decide whether a wake task is still admissible before/after each async preparation step.
 * Returns a stable invalid reason code, or null when the task may continue.
 * Ownership semantics: only the task that owns the reservation/waiting session may proceed.
 */
export function wakeInvalidReason(task, {
  proactive = false,
  ignoreRunning = false,
  checkWaiting = true,
} = {}, {
  aborted,
  paused,
  wakeEpoch,
  runningChats,
  queuedStarting,
  sessions,
} = {}) {
  if (aborted) return 'bot-stopped';
  if (paused && !proactive) return 'bot-paused';
  if (task.epoch !== wakeEpoch) return 'bot-paused';
  if (!ignoreRunning && runningChats.has(task.chatKey)) return 'chat-already-running';
  const holder = queuedStarting.get(task.chatKey);
  if (holder && holder !== task) return 'chat-already-running';
  if (task.reserved && holder !== task) return 'wake-invalidated';
  if (checkWaiting && task.waitingSessionId) {
    const waiting = sessions.current.get(task.waitingSessionId);
    if (!waiting || waiting.status !== 'waiting') return 'wake-invalidated';
  }
  return null;
}
