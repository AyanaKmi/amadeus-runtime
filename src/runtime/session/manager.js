// Session Manager（内存实现，不持久化，不提供 ChatStore）。
// 来源类型：公开独立实现（复用 createRuntimeContext 的 runtime 对象；不修改 runtime 根）。
import { randomUUID } from 'node:crypto';
import { SessionError } from './errors.js';
import { createSessionController, isValidSessionId } from './session.js';
import { DEFAULT_MAX_HISTORY_MESSAGES } from './history.js';

function assertRuntime(runtime) {
  if (!runtime || typeof runtime !== 'object') {
    throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'runtime' });
  }
  if (typeof runtime.createRun !== 'function') {
    throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'runtime.createRun' });
  }
  const signal = runtime.signal;
  if (!signal || typeof signal !== 'object'
    || typeof signal.addEventListener !== 'function'
    || typeof signal.removeEventListener !== 'function'
    || !('aborted' in signal)) {
    throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'runtime.signal' });
  }
}

/**
 * 创建 Session Manager。
 * @param {{ runtime: object, maxHistoryMessages?: number, now?: () => number }} options
 */
export function createSessionManager(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'options' });
  }
  const runtime = options.runtime;
  assertRuntime(runtime);
  const maxHistoryMessages = options.maxHistoryMessages === undefined
    ? DEFAULT_MAX_HISTORY_MESSAGES : options.maxHistoryMessages;
  if (!Number.isSafeInteger(maxHistoryMessages) || maxHistoryMessages < 1) {
    throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'maxHistoryMessages' });
  }
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'now' });
  }
  const clock = options.now !== undefined
    ? options.now
    : (typeof runtime.clock === 'function' ? runtime.clock : () => Date.now());

  const sessions = new Map(); // insertion order: Map
  let closed = false;
  let closeSummary = null;
  let listenerAttached = false;

  function detachRuntimeListener() {
    if (!listenerAttached) return;
    listenerAttached = false;
    try { runtime.signal.removeEventListener('abort', onRuntimeSignalAbort); } catch { /* 幂等清理 */ }
  }

  function shutdownFromRuntimeClose() {
    if (closed) return closeSummary;
    detachRuntimeListener();
    closed = true;
    let adoptedRuns = 0;
    for (const controller of sessions.values()) {
      if (controller.internal.isClosed()) continue;
      const summary = controller.internal.adoptRuntimeClose();
      if (summary && summary.adoptedRunId) adoptedRuns += 1;
    }
    closeSummary = Object.freeze({
      ok: true,
      closedSessions: sessions.size,
      cancelledRuns: adoptedRuns,
      adoptedRuns,
      source: 'runtime-close'
    });
    return closeSummary;
  }

  function onRuntimeSignalAbort() {
    listenerAttached = false;
    // Runtime 关闭时（closed 先置 true 再 abort）清理 Session 与活动 Run；
    // 单独的 runtime.abort 只停止新 Run/传播信号，不替调用方写终态。
    if (runtime.closed) shutdownFromRuntimeClose();
  }

  if (runtime.signal.aborted) {
    if (runtime.closed) shutdownFromRuntimeClose();
  } else {
    runtime.signal.addEventListener('abort', onRuntimeSignalAbort, { once: true });
    listenerAttached = true;
  }

  function syncRuntime() {
    if (!closed && runtime.closed) shutdownFromRuntimeClose();
  }

  function createSession(sessionOptions = {}) {
    syncRuntime();
    if (closed) throw new SessionError('SESSION_MANAGER_CLOSED', { field: 'createSession' });
    if (!sessionOptions || typeof sessionOptions !== 'object' || Array.isArray(sessionOptions)) {
      throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'session' });
    }
    const hasId = sessionOptions.id !== undefined;
    const hasSessionId = sessionOptions.sessionId !== undefined;
    if (hasId && hasSessionId && sessionOptions.id !== sessionOptions.sessionId) {
      throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'session.id' });
    }
    const id = hasId ? sessionOptions.id
      : (hasSessionId ? sessionOptions.sessionId : `session-${randomUUID()}`);
    if (!isValidSessionId(id)) throw new SessionError('SESSION_ID_INVALID', { field: 'session.id' });
    if (sessions.has(id)) throw new SessionError('SESSION_ID_EXISTS', { sessionId: id });

    const controller = createSessionController({ id, runtime, now: clock, maxHistoryMessages });
    sessions.set(id, controller);
    return controller.handle;
  }

  function getSession(id) {
    syncRuntime();
    if (closed) throw new SessionError('SESSION_MANAGER_CLOSED', { field: 'getSession' });
    if (!isValidSessionId(id)) throw new SessionError('SESSION_ID_INVALID', { field: 'id' });
    const controller = sessions.get(id);
    if (!controller) throw new SessionError('SESSION_NOT_FOUND', { sessionId: id });
    return controller.handle;
  }

  function listSessions(listOptions = {}) {
    syncRuntime();
    if (closed) throw new SessionError('SESSION_MANAGER_CLOSED', { field: 'listSessions' });
    if (!listOptions || typeof listOptions !== 'object' || Array.isArray(listOptions)) {
      throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'list.options' });
    }
    const includeClosed = listOptions.includeClosed === undefined ? false : listOptions.includeClosed;
    if (typeof includeClosed !== 'boolean') {
      throw new SessionError('SESSION_INVALID_ARGUMENT', { field: 'list.includeClosed' });
    }
    const out = [];
    for (const controller of sessions.values()) {
      if (includeClosed || !controller.internal.isClosed()) out.push(controller.handle);
    }
    return out;
  }

  function closeSession(id) {
    syncRuntime();
    if (closed) throw new SessionError('SESSION_MANAGER_CLOSED', { field: 'closeSession' });
    if (!isValidSessionId(id)) throw new SessionError('SESSION_ID_INVALID', { field: 'id' });
    const controller = sessions.get(id);
    if (!controller) throw new SessionError('SESSION_NOT_FOUND', { sessionId: id });
    return controller.internal.close('SESSION_CLOSED');
  }

  function close() {
    if (closeSummary) return closeSummary;
    detachRuntimeListener();
    closed = true;
    let cancelledRuns = 0;
    for (const controller of sessions.values()) {
      if (controller.internal.isClosed()) continue;
      const summary = controller.internal.close('SESSION_CLOSED');
      if (summary && summary.cancelledRunId) cancelledRuns += 1;
    }
    closeSummary = Object.freeze({
      ok: true,
      closedSessions: sessions.size,
      cancelledRuns,
      adoptedRuns: 0,
      source: 'manager-close'
    });
    return closeSummary;
  }

  const handle = {};
  Object.defineProperties(handle, {
    kind: { value: 'session-manager', enumerable: true },
    runtime: { value: runtime, enumerable: true },
    closed: { get: () => { syncRuntime(); return closed; }, enumerable: true },
    createSession: { value: createSession },
    getSession: { value: getSession },
    listSessions: { value: listSessions },
    closeSession: { value: closeSession },
    close: { value: close }
  });
  Object.freeze(handle);
  return handle;
}
