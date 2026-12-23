// Session 控制器（内存实现，不持久化）。
// 来源类型：公开独立实现（历史由 history.js 持有，Run 控制由 run-control.js 提供，
// Run 根/Trace/Invocation 全部由 src/runtime/context.js 提供）。
import { SessionError } from './errors.js';
import {
  createHistoryStore,
  toPromptMessages,
  DEFAULT_MAX_HISTORY_MESSAGES
} from './history.js';
import { createRunControl } from './run-control.js';

const SLUG_RE = /^[\w./:-]{1,64}$/;

/** Session id 与 Runtime 的 sessionId 规则一致：1..64 字符，单词/./ /:- 组成。 */
export function isValidSessionId(id) {
  return typeof id === 'string' && SLUG_RE.test(id);
}

function traceErrorSummary(error) {
  if (!error || typeof error !== 'object') return { name: 'Error', code: 'TRACE_FINISH_FAILED' };
  return {
    name: typeof error.name === 'string' ? error.name : 'Error',
    code: typeof error.code === 'string' ? error.code : 'TRACE_FINISH_FAILED'
  };
}

/**
 * 创建一个 Session 的内部控制器与公开 Handle。
 * @param {{ id: string, runtime: object, now?: () => number, maxHistoryMessages?: number }} deps
 */
export function createSessionController(deps) {
  const { id, runtime } = deps;
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const history = createHistoryStore({
    maxMessages: deps.maxHistoryMessages === undefined
      ? DEFAULT_MAX_HISTORY_MESSAGES : deps.maxHistoryMessages
  });
  const createdAt = clock();

  let closed = false;
  let closeSummary = null;
  let active = null; // { handle, internal } | null
  let handle = null;

  function detach(entry) {
    if (active === entry) active = null;
  }

  function requireOpenForWrite() {
    if (closed) throw new SessionError('SESSION_CLOSED', { sessionId: id });
  }

  function createRun(options = {}) {
    requireOpenForWrite();
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new SessionError('SESSION_INVALID_ARGUMENT', { sessionId: id, field: 'run.options' });
    }
    if (options.session !== undefined && options.session !== handle) {
      throw new SessionError('SESSION_INVALID_ARGUMENT', { sessionId: id, field: 'run.session' });
    }
    if (options.sessionId !== undefined && options.sessionId !== id) {
      throw new SessionError('SESSION_INVALID_ARGUMENT', { sessionId: id, field: 'run.sessionId' });
    }

    if (active) {
      active.internal.syncRuntime();
      if (active) {
        throw new SessionError('SESSION_RUN_ACTIVE', { sessionId: id, runId: active.handle.runId });
      }
    }

    if (runtime.closed) {
      // Runtime 已关闭：清理本 Session 活动 Run 并明确拒绝。Runtime 自身 createRun
      // 仍由 context.js 抛 RUNTIME_CLOSED；本分支只覆盖未收到关闭事件时的惰性同步。
      try { closeInternal('RUNTIME_CLOSED'); } catch { /* 关闭清理不掩盖拒绝原因 */ }
      throw new SessionError('SESSION_CLOSED', { sessionId: id });
    }

    let run;
    try {
      run = runtime.createRun({ ...options, session: handle, sessionId: id });
    } catch (error) {
      // runtime.createRun 失败时不占用活动槽，错误原样上抛。
      throw error;
    }

    let entry = null;
    try {
      const control = createRunControl({
        run,
        runtime,
        session: handle,
        sessionId: id,
        now: clock,
        onTerminal: () => detach(entry)
      });
      entry = control;
      active = entry;
      return entry.handle;
    } catch (error) {
      // 极端异常：Run 根已创建但控制句柄构造失败，尽量收口后上抛。
      try { run.finish('error', { error: { code: 'SESSION_CONTROL_FAILED' } }); } catch { /* 保留原始错误 */ }
      throw error;
    }
  }

  function appendMessage(message) {
    requireOpenForWrite();
    return history.append(message);
  }

  function getHistory(readOptions = {}) {
    return history.read(readOptions);
  }

  function getPromptHistory(readOptions = {}) {
    if (!readOptions || typeof readOptions !== 'object' || Array.isArray(readOptions)) {
      throw new SessionError('SESSION_HISTORY_INVALID_ARGUMENT', { sessionId: id, field: 'options' });
    }
    const limit = readOptions.limit;
    const messages = history.read({ limit, includeInternal: false });
    return toPromptMessages(messages);
  }

  function adoptRuntimeClose() {
    if (closed) return closeSummary || Object.freeze({ id, closed: true });
    closed = true;
    let adoptedRunId = null;
    if (active) {
      const entry = active;
      const result = entry.internal.adoptRuntimeClose();
      adoptedRunId = result ? result.runId : null;
      if (active === entry) active = null;
    }
    closeSummary = Object.freeze({
      id,
      closed: true,
      cancelledRunId: null,
      adoptedRunId,
      runtimeClosed: true
    });
    return closeSummary;
  }

  function closeInternal(reason = 'SESSION_CLOSED') {
    if (closed) return closeSummary || Object.freeze({ id, closed: true });
    let cancelledRunId = null;
    let traceError = null;

    if (active) {
      const entry = active;
      try {
        entry.internal.syncRuntime();
        if (!entry.internal.isTerminal()) {
          const result = entry.handle.cancel(reason);
          if (result && result.status === 'CANCELLED') cancelledRunId = entry.handle.runId;
        }
      } catch (error) {
        traceError = traceErrorSummary(error);
      }
      if (active === entry) active = null;
    }

    closed = true;
    closeSummary = Object.freeze({
      id,
      closed: true,
      cancelledRunId,
      ...(traceError === null ? {} : { traceError })
    });
    return closeSummary;
  }

  handle = {};
  Object.defineProperties(handle, {
    kind: { value: 'session', enumerable: true },
    id: { value: id, enumerable: true },
    createdAt: { value: createdAt, enumerable: true },
    closed: { get: () => closed, enumerable: true },
    activeRun: {
      get() {
        if (active) active.internal.syncRuntime();
        return active ? active.handle : null;
      },
      enumerable: true
    },
    messageCount: { get: () => history.size, enumerable: true },
    createRun: { value: createRun },
    appendMessage: { value: appendMessage },
    getHistory: { value: getHistory },
    getPromptHistory: { value: getPromptHistory },
    close: { value: () => closeInternal('SESSION_CLOSED') },
    toJSON: {
      value() {
        return {
          kind: 'session',
          id,
          closed: handle.closed,
          messageCount: history.size,
          activeRunId: handle.activeRun ? handle.activeRun.runId : null
        };
      }
    }
  });
  Object.freeze(handle);

  return {
    handle,
    internal: {
      close: closeInternal,
      adoptRuntimeClose,
      isClosed: () => closed
    }
  };
}
