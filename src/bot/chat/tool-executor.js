// 工具批次执行纯核心（MA-07-C1）：不依赖 Amadeus Runtime 全局 Registry / 宿主模块。
// 外部开发者可只引入本模块 + 少量自定义 Tool Definitions 与 run 函数即可运行执行核心。
//
// 分类原则：**失败关闭**。静态执行策略由注入的 resolvePolicy 解析；缺省时一律保守
// （write/串行/不去重/不缓存/阻断自动重试）。工具授权范围、参数、结果都没有被改写。
//
// 并发边界：
//   · 同一批内所有调用都必须声明 parallel 且没有 Skill before-tool/after-tool 钩子时
//     才并发执行；否则完整退回旧的串行循环。
//   · 并发度受 maxParallel 限制；结果按原始调用顺序返回，模型看到的消息顺序不变。
//   · 同批内 (工具名, 原始参数) 完全相同的可去重调用只执行一次，重复项复用结果并标记
//     deduped=true（写操作/未声明去重从不走这条）。
//   · 单个调用失败/超时/取消只影响该调用，其它调用继续（部分失败语义）。
//   · 每条结果（成功/失败/取消/超时/未启动/去重）的 effect 来自该调用策略；缺省保守=write。
import {
  TOOL_EXECUTION_EFFECT,
  createToolPolicyResolver,
  isRetrySafeEffect,
  normalizeToolPolicyResolver,
  policyTargetOf,
  resolveToolPolicySafely,
  toolPolicyEffect,
  toolPolicyRetryEffect
} from './tool-policy-core.js';
import { truncationNotice, unicodeSafeSlice } from '../../capabilities/mcp/result-governance.js';

export const DEFAULT_EXECUTION = Object.freeze({
  parallelReadOnly: true,
  dedupeReadOnly: true,
  maxParallel: 4,
  timeoutMs: 0
});

function clampParallel(value) {
  return Math.max(1, Math.min(8, Number(value) || 4));
}

export function toolEffect(name, resolvePolicy) {
  return toolPolicyEffect(resolveToolPolicySafely(resolvePolicy, policyTargetOf(name)));
}

export function toolSideEffect(name, resolvePolicy) {
  return toolPolicyRetryEffect(resolveToolPolicySafely(resolvePolicy, policyTargetOf(name)));
}

/** 自动整轮重试是否允许重复执行该工具（只读/可重复写允许；非幂等、外部与未知阻断）。 */
export function toolAllowsAutomaticRetry(name, resolvePolicy) {
  const effect = toolSideEffect(name, resolvePolicy);
  return isRetrySafeEffect(effect);
}

function callName(call) {
  return String(call?.function?.name ?? '');
}

function callArgs(call) {
  const raw = call?.function?.arguments;
  return typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
}

/**
 * 规划一批工具调用：是否需要串行、哪些调用可去重。
 * hooksPresent=true（有 Skill 钩子）时强制串行，钩子的顺序与否决语义保持旧行为。
 */
export function planToolBatch(calls, {
  parallelReadOnly = true,
  dedupeReadOnly = true,
  maxParallel = 4,
  hooksPresent = false,
  resolvePolicy
} = {}) {
  const list = Array.isArray(calls) ? calls : [];
  const policies = list.map((call) => resolveToolPolicySafely(resolvePolicy, callName(call)));
  const effects = policies.map(toolPolicyEffect);
  const readable = list.length >= 2 && parallelReadOnly && !hooksPresent
    && policies.every((policy) => policy.effect === TOOL_EXECUTION_EFFECT.READ && policy.parallel === true);
  const seen = new Map();
  const dedupeOf = list.map((call, index) => {
    if (!readable || !dedupeReadOnly || policies[index].dedupe !== true) return -1;
    const key = `${callName(call)}\u0000${callArgs(call)}`;
    if (seen.has(key)) return seen.get(key);
    seen.set(key, index);
    return -1;
  });
  return {
    parallel: readable,
    serial: !readable,
    maxParallel: clampParallel(maxParallel),
    effects,
    dedupeOf,
    uniqueCount: readable ? new Set(dedupeOf.map((v, i) => (v >= 0 ? v : i))).size : list.length
  };
}

// ── Run 局部实际执行容量（超时/取消后底层仍在跑时继续占位）──
// 只记录一个 Run 内真实在途的底层工具 Promise，不落盘、不跨 Run 共享。
// 容量释放以底层 Promise 真正 settle 为准；对外仅暴露只读计数与 limit 更新入口。
const executionStateInternals = new WeakMap();

/**
 * 创建一个 Run 局部的实际执行容量状态。
 * 不同 Run 各自创建，互不影响；可跨同 Run 的多个工具批次/模型轮次复用。
 */
export function createToolExecutionState({ maxParallel = 4 } = {}) {
  const internals = {
    active: 0,
    limit: clampParallel(maxParallel),
    stats: {
      started: 0,
      lateCompletions: 0,
      lateErrors: 0,
      timeouts: 0,
      cancellations: 0,
      notStarted: 0
    },
    listeners: new Set(),
    notify() {
      for (const listener of [...internals.listeners]) {
        try { listener(); } catch { /* 监听方异常不影响容量计数 */ }
      }
    },
    acquire() {
      internals.active += 1;
      internals.stats.started += 1;
    },
    release() {
      if (internals.active > 0) internals.active -= 1;
      internals.notify();
    },
    setLimit(next) {
      internals.limit = clampParallel(next);
      internals.notify();
    },
    subscribe(listener) {
      internals.listeners.add(listener);
      return () => { internals.listeners.delete(listener); };
    }
  };
  const state = {};
  Object.defineProperties(state, {
    active: { enumerable: true, get: () => internals.active },
    limit: {
      enumerable: true,
      get: () => internals.limit,
      set: (value) => internals.setLimit(value)
    },
    stats: { enumerable: true, get: () => internals.stats }
  });
  Object.defineProperty(state, 'setLimit', {
    enumerable: false,
    value: (value) => internals.setLimit(value)
  });
  executionStateInternals.set(state, internals);
  return state;
}

function errorText(error) {
  try { return String(error?.message || error); } catch { return 'unknown error'; }
}

function cancelledResult(index, name, effect, started, execMs = 0) {
  return {
    index, name, effect, deduped: false, cancelled: true, timedOut: false, notStarted: false,
    started, execMs,
    value: { content: `错误：工具 ${name} 已取消（本轮已中止）`, isError: true }
  };
}

function notStartedResult(index, name, effect) {
  return {
    index, name, effect, deduped: false, cancelled: false, timedOut: false, notStarted: true,
    started: false, execMs: 0,
    value: { content: `错误：工具 ${name} 未启动（并发容量被超时任务占用）`, isError: true }
  };
}

function failedResult(index, name, effect, startedAt, error) {
  return {
    index, name, effect, deduped: false, cancelled: false, timedOut: false, notStarted: false,
    started: true, execMs: Math.max(0, Date.now() - startedAt),
    error: errorText(error),
    value: { content: `错误：工具 ${name} 执行失败`, isError: true }
  };
}

/**
 * 执行一批工具调用。run(call, index, { signal }) 返回工具结果；第三参为可选的局部取消信号。
 * options.state 为 Run 局部实际执行容量（不传时内部新建，兼容旧调用方）。
 * options.resolvePolicy 解析每条调用的静态策略（缺省保守=write）。
 * 返回与 calls 等长的数组：{ index, name, effect, deduped, started, notStarted, timedOut, cancelled, error?, value, execMs }。
 */
export async function executeToolBatch(calls, run, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const list = Array.isArray(calls) ? calls : [];
  const dedupeOf = Array.isArray(opts.dedupeOf) ? opts.dedupeOf : [];
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
  const signal = opts.signal ?? null;
  const resolvePolicy = opts.resolvePolicy;
  const effects = list.map((call) => toolEffect(callName(call), resolvePolicy));
  const results = new Array(list.length);

  const unique = [];
  for (let i = 0; i < list.length; i++) {
    const owner = dedupeOf[i];
    if (owner >= 0 && owner < i) continue;
    unique.push(i);
  }

  let internals = opts.state ? executionStateInternals.get(opts.state) : null;
  if (!internals) {
    const generated = createToolExecutionState({ maxParallel: opts.maxParallel !== undefined ? opts.maxParallel : 4 });
    internals = executionStateInternals.get(generated);
  } else if (opts.maxParallel !== undefined) {
    internals.setLimit(opts.maxParallel);
  }

  const finishDedupe = () => {
    // 去重项：复用首个调用结果（含超时/未启动/取消终态），标记 deduped，不重复执行、不重复计耗时。
    for (let i = 0; i < list.length; i++) {
      const owner = dedupeOf[i];
      if (owner >= 0 && owner !== i && results[owner]) {
        results[i] = { ...results[owner], index: i, deduped: true, execMs: 0 };
      }
    }
    return results;
  };

  // 批次在启动前已中止：保持旧语义，全部直接取消，不占用容量、不调用 run。
  if (signal?.aborted) {
    for (const index of unique) {
      const name = callName(list[index]);
      internals.stats.cancellations += 1;
      results[index] = cancelledResult(index, name, effects[index], false, 0);
    }
    return finishDedupe();
  }

  const activeRecords = new Set();
  let logicalActive = 0; // 本批已启动且逻辑终态尚未确定的调用（仍可能释放容量）
  let cursor = 0;
  let waiter = null;

  const signalChange = () => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve();
    }
  };
  const waitChange = () => new Promise((resolve) => { waiter = resolve; });

  const settleLogical = (record, build) => {
    if (record.logicalSettled) return false;
    record.logicalSettled = true;
    try {
      if (record.timer) {
        clearTimeout(record.timer);
        record.timer = null;
      }
    } catch { /* ignore timer cleanup failure */ }
    logicalActive = Math.max(0, logicalActive - 1);
    let result;
    try {
      result = build();
    } catch (assemblyError) {
      result = failedResult(record.index, record.name, record.effect, record.startedAt, assemblyError);
    }
    results[record.index] = result;
    signalChange();
    return true;
  };

  const startCall = (index) => {
    const call = list[index];
    const name = callName(call);
    const effect = effects[index];
    const startedAt = Date.now();
    const controller = new AbortController();
    internals.acquire();
    const record = {
      index, name, effect, startedAt, controller, timer: null, logicalSettled: false
    };
    activeRecords.add(record);
    logicalActive += 1;

    if (timeoutMs > 0) {
      record.timer = setTimeout(() => {
        record.timer = null;
        if (record.logicalSettled) return;
        internals.stats.timeouts += 1;
        settleLogical(record, () => ({
          index, name, effect, deduped: false, cancelled: false, timedOut: true, notStarted: false,
          started: true, execMs: Math.max(0, Date.now() - startedAt),
          value: { content: `错误：工具 ${name} 执行超时（${timeoutMs}ms）`, isError: true }
        }));
        try { controller.abort(); } catch { /* ignore abort listener failures */ }
      }, timeoutMs);
    }

    let task;
    try {
      task = Promise.resolve(run(call, index, { signal: controller.signal }));
    } catch (error) {
      task = Promise.reject(error);
    }

    const releaseUnderlying = () => {
      activeRecords.delete(record);
      try { internals.release(); } catch { /* ignore release failure */ }
    };

    task.then(
      (value) => {
        try {
          if (!record.logicalSettled) {
            settleLogical(record, () => ({
              index, name, effect, deduped: false, cancelled: false, timedOut: false, notStarted: false,
              started: true, execMs: Math.max(0, Date.now() - startedAt), value
            }));
          } else {
            // 迟到成功：只释放容量并计数，不改变已返回终态、不产生未处理拒绝。
            internals.stats.lateCompletions += 1;
          }
        } catch {
          if (!record.logicalSettled) settleLogical(record, () => failedResult(index, name, effect, startedAt, new Error('result processing failed')));
        } finally {
          releaseUnderlying();
        }
      },
      (error) => {
        try {
          if (!record.logicalSettled) {
            settleLogical(record, () => failedResult(index, name, effect, startedAt, error));
          } else {
            internals.stats.lateErrors += 1;
          }
        } catch {
          if (!record.logicalSettled) settleLogical(record, () => failedResult(index, name, effect, startedAt, error));
        } finally {
          releaseUnderlying();
        }
      }
    );
  };

  const cancelUnstarted = () => {
    while (cursor < unique.length) {
      const index = unique[cursor++];
      const name = callName(list[index]);
      internals.stats.cancellations += 1;
      results[index] = cancelledResult(index, name, effects[index], false, 0);
    }
  };

  const markUnstartedNotStarted = () => {
    while (cursor < unique.length) {
      const index = unique[cursor++];
      const name = callName(list[index]);
      internals.stats.notStarted += 1;
      results[index] = notStartedResult(index, name, effects[index]);
    }
  };

  const onAbort = () => {
    for (const record of [...activeRecords]) {
      if (record.logicalSettled) continue;
      internals.stats.cancellations += 1;
      settleLogical(record, () => cancelledResult(record.index, record.name, record.effect, true, Math.max(0, Date.now() - record.startedAt)));
      try { record.controller.abort(); } catch { /* ignore abort listener failures */ }
    }
    signalChange();
  };

  const unsubscribe = internals.subscribe(signalChange);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        onAbort();
        cancelUnstarted();
        break;
      }
      while (cursor < unique.length && !signal?.aborted && internals.active < internals.limit) {
        const index = unique[cursor++];
        startCall(index);
      }
      if (signal?.aborted) {
        onAbort();
        cancelUnstarted();
        break;
      }
      if (cursor >= unique.length && logicalActive === 0) break;
      if (cursor < unique.length) {
        // 容量不足：只有本批仍有活跃逻辑调用可能释放容量时才等待；
        // 否则（如迟到任务占满容量）对剩余项立即返回未启动容量错误，不调用 run、不无限等待。
        if (logicalActive === 0) {
          markUnstartedNotStarted();
          continue;
        }
        await waitChange();
        continue;
      }
      await waitChange();
    }
  } finally {
    unsubscribe();
    if (signal) signal.removeEventListener('abort', onAbort);
  }

  return finishDedupe();
}

/** 大体积结果的结构化装配：截断正文但保留长度与取回路径，不删除原始记录。
 * 边界切片与截断提示复用 result-governance 单一实现（含 Unicode 边界保护）。 */
export function clampToolResult(contentStr, { maxChars = 0, recoverHint = '' } = {}) {
  const text = String(contentStr ?? '');
  if (!maxChars || maxChars <= 0 || text.length <= maxChars) return { content: text, truncated: false, originalChars: text.length };
  const limit = Math.floor(Number(maxChars) || 0);
  const tail = truncationNotice(text.length, limit, recoverHint);
  return { content: unicodeSafeSlice(text, limit) + tail, truncated: true, originalChars: text.length };
}

/**
 * 独立执行器工厂：只需少量自定义 Tool Definitions 与 run 函数即可运行，无需全局 Registry。
 * 调度复用同文件 planToolBatch / executeToolBatch，不另写一套算法。
 * 缺省策略只信任显式传入的 definitions 对象；未声明/未知/非法声明保守（write/串行）。
 */
export function createToolExecutor({
  definitions = [],
  resolvePolicy,
  run,
  timeoutMs = 0,
  maxParallel = 4,
  parallelReadOnly = true,
  dedupeReadOnly = true,
  hooksPresent = false,
  signal = null,
  state
} = {}) {
  const defs = Array.isArray(definitions) ? definitions : [];
  const policyResolver = normalizeToolPolicyResolver(
    resolvePolicy,
    createToolPolicyResolver({ definitions: defs })
  );
  const executionState = state ?? createToolExecutionState({ maxParallel });
  const defaultRun = typeof run === 'function' ? run : null;

  const executor = {
    definitions: defs,
    resolvePolicy: policyResolver,
    state: executionState,
    toolEffect: (name) => toolEffect(name, policyResolver),
    toolSideEffect: (name) => toolSideEffect(name, policyResolver),
    allowsAutomaticRetry: (name) => toolAllowsAutomaticRetry(name, policyResolver),
    plan(calls, options = {}) {
      const opts = options && typeof options === 'object' ? options : {};
      return planToolBatch(calls, {
        parallelReadOnly: opts.parallelReadOnly !== undefined ? opts.parallelReadOnly : parallelReadOnly,
        dedupeReadOnly: opts.dedupeReadOnly !== undefined ? opts.dedupeReadOnly : dedupeReadOnly,
        maxParallel: opts.maxParallel !== undefined ? opts.maxParallel : maxParallel,
        hooksPresent: opts.hooksPresent !== undefined ? opts.hooksPresent : hooksPresent,
        resolvePolicy: normalizeToolPolicyResolver(opts.resolvePolicy, policyResolver)
      });
    },
    async execute(calls, runOrOptions, maybeOptions) {
      let opts;
      let runFn;
      if (typeof runOrOptions === 'function') {
        runFn = runOrOptions;
        opts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
      } else {
        opts = runOrOptions && typeof runOrOptions === 'object'
          ? runOrOptions
          : (maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {});
        runFn = typeof opts.run === 'function' ? opts.run : defaultRun;
      }
      if (typeof runFn !== 'function') {
        throw new TypeError('createToolExecutor: 必须在构造或 execute 时提供 run 函数');
      }
      const list = Array.isArray(calls) ? calls : [];
      const activeResolver = normalizeToolPolicyResolver(opts.resolvePolicy, policyResolver);
      const plan = planToolBatch(list, {
        parallelReadOnly: opts.parallelReadOnly !== undefined ? opts.parallelReadOnly : parallelReadOnly,
        dedupeReadOnly: opts.dedupeReadOnly !== undefined ? opts.dedupeReadOnly : dedupeReadOnly,
        maxParallel: opts.maxParallel !== undefined ? opts.maxParallel : maxParallel,
        hooksPresent: opts.hooksPresent !== undefined ? opts.hooksPresent : hooksPresent,
        resolvePolicy: activeResolver
      });
      const dedupeOf = opts.dedupeOf !== undefined
        ? opts.dedupeOf
        : (plan.parallel ? plan.dedupeOf : list.map(() => -1));
      const requestedMaxParallel = opts.maxParallel !== undefined ? opts.maxParallel : maxParallel;
      return executeToolBatch(list, runFn, {
        dedupeOf,
        // 非并行规划（写/未知/混合/钩子/开关关闭）强制串行；复用 executeToolBatch 调度。
        maxParallel: plan.parallel ? requestedMaxParallel : 1,
        timeoutMs: opts.timeoutMs !== undefined ? opts.timeoutMs : timeoutMs,
        signal: opts.signal !== undefined ? opts.signal : signal,
        state: opts.state !== undefined ? opts.state : executionState,
        resolvePolicy: activeResolver
      });
    }
  };
  return executor;
}
