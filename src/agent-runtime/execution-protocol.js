// Shared pure execution protocol for agent runtimes.
// Zero dependencies: no fs/config/environment/host references.

export const EXECUTION_STOP_REASONS = Object.freeze({
  COMPLETED: 'completed',
  MAX_ROUNDS: 'max-rounds',
  MAX_TOOL_ROUNDS: 'max-tool-rounds',
  CANCELLED: 'cancelled',
  FAILED: 'failed'
});

function normalizeLimit(value) {
  return Number.isInteger(value) && value >= 0 ? value : Infinity;
}

function sanitizeCount(count) {
  return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
}

export function createExecutionTracker(limits = {}) {
  const source = limits && typeof limits === 'object' ? limits : {};
  const maxRounds = normalizeLimit(source.maxRounds);
  const maxToolRounds = normalizeLimit(source.maxToolRounds);
  const maxToolCallsPerRound = normalizeLimit(source.maxToolCallsPerRound);
  const maxTotalToolCalls = normalizeLimit(source.maxTotalToolCalls);

  let rounds = 0;
  let toolRounds = 0;
  let declaredToolCalls = 0;
  let totalToolCalls = 0;

  const tracker = {
    beginModelRound() {
      rounds += 1;
      return rounds;
    },

    canStartModelRound({ retry = false } = {}) {
      return retry === true || rounds < maxRounds;
    },

    toolBatchStopReason() {
      if (toolRounds >= maxToolRounds) return EXECUTION_STOP_REASONS.MAX_TOOL_ROUNDS;
      if (rounds >= maxRounds) return EXECUTION_STOP_REASONS.MAX_ROUNDS;
      return null;
    },

    allocateToolCallBudget() {
      const remainingTotal = Number.isFinite(maxTotalToolCalls)
        ? Math.max(0, maxTotalToolCalls - totalToolCalls)
        : Infinity;
      return Math.min(maxToolCallsPerRound, remainingTotal);
    },

    recordDeclaredToolCalls(count) {
      const previous = declaredToolCalls;
      declaredToolCalls += sanitizeCount(count);
      return previous;
    },

    recordToolBatch(declaredCount, budget = Infinity) {
      const declared = sanitizeCount(declaredCount);
      toolRounds += 1;
      const used = Number.isFinite(budget) && budget >= 0
        ? Math.min(declared, Math.floor(budget))
        : declared;
      totalToolCalls += used;
      return { toolRounds, totalToolCalls };
    },

    stats() {
      return { rounds, toolRounds, declaredToolCalls, totalToolCalls };
    }
  };

  Object.defineProperties(tracker, {
    rounds: { get: () => rounds, enumerable: true },
    toolRounds: { get: () => toolRounds, enumerable: true },
    declaredToolCalls: { get: () => declaredToolCalls, enumerable: true },
    totalToolCalls: { get: () => totalToolCalls, enumerable: true }
  });

  return tracker;
}

/**
 * 共享模型轮次准入：先检查轮次预算（可带 retry 例外），通过后递增轮次并返回
 * 1-based 轮次号；不允许开始时返回 0。两个执行入口共用同一准入与 retry 语义。
 */
export function tryStartModelRound(execution, { retry = false } = {}) {
  if (!execution || typeof execution.canStartModelRound !== 'function') return 0;
  if (!execution.canStartModelRound({ retry })) return 0;
  return execution.beginModelRound();
}

/**
 * 共享工具批次入场：记录模型声明的调用序号并分配本轮调用预算。
 * enforceLimit=true 时先按 tracker 推导工具批次/轮次停止原因（不执行该批）；
 * 生产 Chat 的既有轮次语义不在此处提前截断时传 enforceLimit=false。
 */
export function prepareToolBatch(execution, declaredCount = 0, { enforceLimit = true } = {}) {
  if (!execution || typeof execution !== 'object') {
    return Object.freeze({ stopReason: null, budget: Infinity, declaredOrdinal: 0 });
  }
  const stopReason = enforceLimit && typeof execution.toolBatchStopReason === 'function'
    ? execution.toolBatchStopReason()
    : null;
  const declaredOrdinal = typeof execution.recordDeclaredToolCalls === 'function'
    ? execution.recordDeclaredToolCalls(declaredCount)
    : 0;
  if (stopReason) {
    return Object.freeze({ stopReason, budget: 0, declaredOrdinal });
  }
  const budget = typeof execution.allocateToolCallBudget === 'function'
    ? execution.allocateToolCallBudget()
    : Infinity;
  return Object.freeze({ stopReason: null, budget, declaredOrdinal });
}

/** 共享工具批次结算：批次完成后统一累计工具轮次与实际/预算调用数。 */
export function completeToolBatch(execution, declaredCount = 0, budget = Infinity) {
  if (!execution || typeof execution.recordToolBatch !== 'function') {
    return { toolRounds: 0, totalToolCalls: 0 };
  }
  return execution.recordToolBatch(declaredCount, budget);
}

/** 把 tracker 停止原因统一映射为执行失败结果字段；非限制停止返回 null。 */
export function executionLimitFailure(stopReason) {
  if (stopReason === EXECUTION_STOP_REASONS.MAX_TOOL_ROUNDS) {
    return Object.freeze({
      status: stopReason,
      finishReason: stopReason,
      error: Object.freeze({
        code: 'AGENT_MAX_TOOL_ROUNDS',
        kind: 'limit',
        message: '达到最大工具轮次限制',
        retryable: false
      })
    });
  }
  if (stopReason === EXECUTION_STOP_REASONS.MAX_ROUNDS) {
    return Object.freeze({
      status: stopReason,
      finishReason: stopReason,
      error: Object.freeze({
        code: 'AGENT_MAX_ROUNDS',
        kind: 'limit',
        message: '达到最大运行轮次限制',
        retryable: false
      })
    });
  }
  return null;
}

/**
 * 共享执行取消原因推导：只保留结构化原因码，不携带提示词、正文或错误自由文本。
 * 独立 Runtime 与宿主 Runner 可复用同一优先级；宿主特有的上下文通过选项注入。
 */
export function abortReasonOf({
  error = null,
  signal = null,
  isAborted = () => false,
  isSessionAborted = () => false,
  explicit = ''
} = {}) {
  if (typeof explicit === 'string' && explicit) return explicit;
  if (typeof error?.reasonCode === 'string' && error.reasonCode) return error.reasonCode;
  if (error?.code === 'PRIVACY_CHANGED' || signal?.reason?.code === 'PRIVACY_CHANGED') return 'privacy-changed';
  if (error?.code === 'GROUP_RUN_DEADLINE' || signal?.reason?.code === 'GROUP_RUN_DEADLINE') return 'group-run-deadline';
  if (error?.code === 'BOT_STOPPED' || signal?.reason?.code === 'BOT_STOPPED') return 'bot-stopped';
  if (isSessionAborted?.()) return 'user-abort';
  if (isAborted?.()) return 'bot-stopped';
  if (signal?.aborted) {
    if (signal.reason?.code === 'PRIVACY_CHANGED') return 'privacy-changed';
    if (signal.reason?.code === 'BOT_STOPPED') return 'bot-stopped';
    return 'agent-aborted';
  }
  return 'agent-aborted';
}

/** 共享中止结果最小结构（宿主可叠加自己的 outcome 投影）。 */
export function abortResult({ error = null, ...options } = {}) {
  return { status: 'aborted', abortReason: abortReasonOf({ error, ...options }) };
}
