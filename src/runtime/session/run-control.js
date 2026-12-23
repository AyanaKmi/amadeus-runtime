// Session Run 生命周期控制（Session 状态机 + 受控终态写入）。
// 来源类型：公开独立实现（复用 runtime.createRun 返回的 Run 根与 context.js 的 runStateOf）。
//
// 约束：
//   · Run 根、Trace 根、Invocation 均由 src/runtime/context.js 创建；本模块不创建第二个
//     Run 身份、Trace 根或并行 WeakMap 状态；
//   · 状态机：CREATED → RUNNING → WAITING → {SUCCEEDED, FAILED, CANCELLED, PARTIAL}，
//     RUNNING ↔ WAITING；任意非终态可直接进入终态；终态不可覆盖；
//   · finish 是唯一受控完成入口，映射到 Run 根 trace 状态：
//     SUCCEEDED→ok、FAILED→error、CANCELLED→cancelled、PARTIAL→partial；
//   · 取消与成功/失败竞态：先到者写终态，迟到调用只记诊断，不改终态、不重写 Trace。
import { runStateOf } from '../context.js';
import { SessionError } from './errors.js';
import { cloneJsonValue, isPlainObject } from './history.js';

export const SESSION_RUN_STATUSES = Object.freeze([
  'CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'PARTIAL'
]);
export const SESSION_RUN_TERMINAL_STATUSES = Object.freeze([
  'SUCCEEDED', 'FAILED', 'CANCELLED', 'PARTIAL'
]);
export const SESSION_RUN_TRACE_STATUS = Object.freeze({
  SUCCEEDED: 'ok',
  FAILED: 'error',
  CANCELLED: 'cancelled',
  PARTIAL: 'partial'
});

const FINISH_ALIASES = Object.freeze({
  ok: 'SUCCEEDED', success: 'SUCCEEDED', succeeded: 'SUCCEEDED',
  error: 'FAILED', failed: 'FAILED', failure: 'FAILED',
  cancelled: 'CANCELLED', canceled: 'CANCELLED', aborted: 'CANCELLED',
  partial: 'PARTIAL'
});
const ERROR_CODE_RE = /^[A-Z0-9_]{1,40}$/;
const MAX_LATE_STATUSES = 16;

function normalizeFinishStatus(status) {
  if (typeof status !== 'string') return null;
  const key = status.trim().toLowerCase();
  return Object.hasOwn(FINISH_ALIASES, key) ? FINISH_ALIASES[key] : null;
}

function transitionError(runId, from, to) {
  return new SessionError('SESSION_RUN_INVALID_TRANSITION', { runId, field: `${from}->${to}` });
}

function terminalError(runId, status, action) {
  return new SessionError('SESSION_RUN_TERMINAL', { runId, field: `${status}:${action}` });
}

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

function normalizeEvidence(evidence, runId) {
  const invalid = () => new SessionError('SESSION_RUN_PARTIAL_EVIDENCE_REQUIRED', { runId, field: 'evidence' });
  if (!isPlainObject(evidence) || Object.keys(evidence).length === 0) throw invalid();
  let cloned;
  try {
    cloned = cloneJsonValue(evidence, 'evidence');
  } catch {
    throw invalid();
  }
  // 证据是业务记录的 JSON 快照；深度与 run-control 的深度上限一致（clone 已限制 16 层）。
  return deepFreeze(cloned);
}

function firstErrorSummary(error) {
  if (!error || typeof error !== 'object') return { name: 'Error', code: 'TRACE_FINISH_FAILED' };
  return {
    name: typeof error.name === 'string' ? error.name : 'Error',
    code: typeof error.code === 'string' ? error.code : 'TRACE_FINISH_FAILED'
  };
}

/**
 * 为一个已由 runtime.createRun() 创建的 Run 根创建受控 Handle。
 * @param {{
 *   run: object, runtime: object, session: object, sessionId: string,
 *   now: () => number, onTerminal?: () => void
 * }} deps
 * @returns {{ handle: object, internal: { adoptRuntimeClose: Function, syncRuntime: Function, isTerminal: Function } }}
 */
export function createRunControl(deps) {
  const { run, runtime, session, sessionId, onTerminal } = deps;
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now();

  let status = 'CREATED';
  let finishedAt = null;
  let terminalResult = null;
  let adoptedFromRuntimeClose = false;
  let lateFinishCount = 0;
  let lateCancelCount = 0;
  const lateFinishStatuses = [];

  function recordLateFinish(target) {
    lateFinishCount += 1;
    if (lateFinishStatuses.length >= MAX_LATE_STATUSES) lateFinishStatuses.shift();
    lateFinishStatuses.push(target);
  }

  function detach() {
    try { if (typeof onTerminal === 'function') onTerminal(); } catch { /* 清理失败不改变终态 */ }
  }

  function adoptRuntimeClose() {
    if (terminalResult) return terminalResult;
    status = 'CANCELLED';
    adoptedFromRuntimeClose = true;
    finishedAt = clock();
    terminalResult = Object.freeze({
      status: 'CANCELLED',
      runId: run.runId,
      sessionId,
      traceStatus: 'cancelled',
      traceRecord: null,
      errorCode: null,
      finishedAt,
      runtimeClosed: true
    });
    detach();
    return terminalResult;
  }

  function syncRuntime() {
    if (!terminalResult && runtime && runtime.closed) adoptRuntimeClose();
  }

  function terminate(target, options) {
    let evidence;
    let finishOptions = {};
    if (target === 'PARTIAL') {
      evidence = normalizeEvidence(options.evidence, run.runId);
    }
    if (target === 'FAILED') {
      const rawCode = options.error && typeof options.error === 'object'
        ? options.error.code
        : options.errorCode;
      if (typeof rawCode === 'string' && ERROR_CODE_RE.test(rawCode)) {
        finishOptions = { error: { code: rawCode } };
      }
    }

    status = target;
    finishedAt = clock();
    detach();

    let traceRecord = null;
    let traceError = null;
    let thrown = null;
    try {
      traceRecord = run.finish(SESSION_RUN_TRACE_STATUS[target], finishOptions);
    } catch (error) {
      thrown = error;
      traceError = firstErrorSummary(error);
    }

    const runtimeState = runStateOf(run);
    const result = {
      status: target,
      runId: run.runId,
      sessionId,
      traceStatus: SESSION_RUN_TRACE_STATUS[target],
      traceRecord,
      errorCode: runtimeState && runtimeState.errorCode !== undefined ? runtimeState.errorCode : null,
      finishedAt
    };
    if (evidence !== undefined) result.evidence = evidence;
    if (traceError !== null) result.traceError = traceError;
    terminalResult = Object.freeze(result);

    if (thrown !== null) throw thrown;
    return terminalResult;
  }

  function start() {
    syncRuntime();
    if (terminalResult) throw terminalError(run.runId, status, 'start');
    if (status === 'RUNNING') return status;
    if (status !== 'CREATED') throw transitionError(run.runId, status, 'RUNNING');
    status = 'RUNNING';
    return status;
  }

  function markRunning() {
    syncRuntime();
    if (terminalResult) throw terminalError(run.runId, status, 'markRunning');
    if (status === 'RUNNING') return status;
    if (status !== 'CREATED' && status !== 'WAITING') {
      throw transitionError(run.runId, status, 'RUNNING');
    }
    status = 'RUNNING';
    return status;
  }

  function markWaiting() {
    syncRuntime();
    if (terminalResult) throw terminalError(run.runId, status, 'markWaiting');
    if (status === 'WAITING') return status;
    if (status !== 'RUNNING') throw transitionError(run.runId, status, 'WAITING');
    status = 'WAITING';
    return status;
  }

  function invoke(invokeOptions = {}) {
    syncRuntime();
    if (terminalResult) throw terminalError(run.runId, status, 'invoke');
    if (status !== 'CREATED' && status !== 'RUNNING') {
      throw transitionError(run.runId, status, 'RUNNING');
    }
    const wasCreated = status === 'CREATED';
    // Run 根自己校验 invocation 参数；失败时不改变控制状态。
    const invocation = run.invoke(invokeOptions);
    if (wasCreated) status = 'RUNNING';
    return invocation;
  }

  function finish(rawStatus, finishOptions = {}) {
    syncRuntime();
    const target = normalizeFinishStatus(rawStatus);
    if (!target) throw new SessionError('SESSION_RUN_INVALID_STATUS', { runId: run.runId, field: 'status' });
    if (terminalResult) {
      recordLateFinish(target);
      return terminalResult;
    }
    if (finishOptions === null || typeof finishOptions !== 'object' || Array.isArray(finishOptions)) {
      throw new SessionError('SESSION_INVALID_ARGUMENT', { runId: run.runId, field: 'finish.options' });
    }
    return terminate(target, finishOptions);
  }

  function cancel(reason) {
    syncRuntime();
    if (terminalResult) {
      lateCancelCount += 1;
      return terminalResult;
    }
    const abortReason = reason === undefined
      ? Object.assign(new Error('SESSION_RUN_CANCELLED'), { code: 'SESSION_RUN_CANCELLED' })
      : reason;
    try { run.abort(abortReason); } catch { /* 信号取消失败仍兜底写终态 */ }
    return terminate('CANCELLED', {});
  }

  function abort(reason) {
    syncRuntime();
    if (terminalResult) return status;
    run.abort(reason);
    return status;
  }

  function diagnostics() {
    syncRuntime();
    return Object.freeze({
      lateFinishCount,
      lateCancelCount,
      lateFinishStatuses: Object.freeze([...lateFinishStatuses]),
      adoptedFromRuntimeClose
    });
  }

  function result() {
    syncRuntime();
    return terminalResult;
  }

  const handle = {};
  Object.defineProperties(handle, {
    kind: { value: 'run-control', enumerable: true },
    id: { value: run.runId, enumerable: true },
    runId: { value: run.runId, enumerable: true },
    sessionId: { value: sessionId, enumerable: true },
    run: { value: run, enumerable: true },
    session: { value: session, enumerable: true },
    model: { value: run.model, enumerable: true },
    startedAt: { value: runStateOf(run) ? runStateOf(run).startedAt : null, enumerable: true },
    status: { get: () => { syncRuntime(); return status; }, enumerable: true },
    terminal: { get: () => { syncRuntime(); return Boolean(terminalResult); }, enumerable: true },
    diagnostics: { get: () => diagnostics(), enumerable: true },
    result: { get: () => result(), enumerable: true },
    start: { value: start },
    markRunning: { value: markRunning },
    markWaiting: { value: markWaiting },
    invoke: { value: invoke },
    finish: { value: finish },
    abort: { value: abort },
    cancel: { value: cancel },
    toJSON: {
      value() {
        return {
          kind: 'run-control',
          runId: run.runId,
          sessionId,
          status: handle.status,
          terminal: handle.terminal
        };
      }
    }
  });
  Object.freeze(handle);

  return {
    handle,
    internal: {
      adoptRuntimeClose,
      syncRuntime,
      isTerminal: () => { syncRuntime(); return Boolean(terminalResult); }
    }
  };
}
