// Narrow cancellation/deadline primitives shared by execution call sites.
// This module owns no business result mapping, retry or scheduling policy:
// callers keep their own error codes, outcome shapes and late-result rules.
import { addAbortListener } from 'node:events';

const deadlineBySignal = new WeakMap();

function abortReason(signal) {
  if (signal?.reason !== undefined) return signal.reason;
  return Object.assign(new Error('Operation aborted'), { name: 'AbortError', code: 'ABORTED' });
}

function timeoutReasonOrDefault(reason) {
  if (reason !== undefined) return reason;
  return Object.assign(new Error('Operation timed out'), { name: 'TimeoutError', code: 'TIMEOUT' });
}

function listenAbort(signal, handler) {
  try {
    const listener = addAbortListener(signal, handler);
    if (listener && typeof listener[Symbol.dispose] === 'function') {
      return () => { try { listener[Symbol.dispose](); } catch { /* optional cleanup */ } };
    }
  } catch { /* fall through to EventTarget API for duck-typed signals */ }
  try {
    signal.addEventListener('abort', handler, { once: true });
    return () => { try { signal.removeEventListener('abort', handler); } catch { /* optional cleanup */ } };
  } catch {
    return () => {};
  }
}

/** Duck-type check matching the AbortSignal surface used by the service boundaries. */
export function isAbortSignal(value) {
  return Boolean(value && typeof value === 'object'
    && typeof value.aborted === 'boolean' && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function');
}

/**
 * Combine abort signals while preserving duck-typed signal compatibility.
 * Native inputs use AbortSignal.any; duck-typed inputs are bridged through a
 * local AbortController whose listeners are released by cleanup() or on abort.
 * Returns { signal, cleanup }.
 */
export function combineAbortSignals(signals) {
  const list = (Array.isArray(signals) ? signals : [signals]).filter(isAbortSignal);
  if (!list.length) return { signal: undefined, cleanup() {} };
  if (list.length === 1) return { signal: list[0], cleanup() {} };
  const native = typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function';
  if (native && list.every(signal => signal instanceof AbortSignal)) {
    return { signal: AbortSignal.any(list), cleanup() {} };
  }
  const controller = new AbortController();
  const already = list.find(signal => signal.aborted);
  if (already) controller.abort(abortReason(already));
  let disposers = [];
  const cleanup = () => {
    const pending = disposers;
    disposers = [];
    for (const dispose of pending) {
      try { dispose(); } catch { /* optional cleanup */ }
    }
  };
  if (!controller.signal.aborted) {
    for (const signal of list) {
      disposers.push(listenAbort(signal, () => {
        if (!controller.signal.aborted) {
          try { controller.abort(abortReason(signal)); }
          catch { /* already aborted or reason rejected */ }
        }
        // Once the combined signal aborts, no input listener is needed anymore;
        // release listeners on every non-aborted input immediately so callers
        // that await the combined signal without cleanup() cannot leak.
        cleanup();
      }));
    }
  }
  if (controller.signal.aborted) cleanup();
  return { signal: controller.signal, cleanup };
}

/**
 * Await a promise or lazily-created operation, settling immediately with
 * signal.reason when signal aborts. A pre-aborted signal never starts a factory.
 * Late settle/reject from the underlying operation is always observed/absorbed.
 * `cleanup` (optional) runs exactly once when the wait settles or is cancelled.
 */
export function awaitWithSignal(promiseOrFactory, signal, options = {}) {
  const isFactory = typeof promiseOrFactory === 'function';
  const cleanup = typeof options === 'function' ? options : options?.cleanup;
  let cleaned = false;
  const finishCleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof cleanup === 'function') {
      try { cleanup(); } catch { /* cleanup cannot replace the outcome */ }
    }
  };
  if (signal?.aborted) {
    if (!isFactory && promiseOrFactory && typeof promiseOrFactory.then === 'function') {
      try { Promise.resolve(promiseOrFactory).catch(() => {}); } catch { /* already rejected */ }
    }
    finishCleanup();
    return Promise.reject(abortReason(signal));
  }
  let started;
  try {
    started = isFactory ? promiseOrFactory() : promiseOrFactory;
  } catch (error) {
    finishCleanup();
    return Promise.reject(error);
  }
  let operation;
  try {
    operation = Promise.resolve(started);
  } catch (error) {
    finishCleanup();
    return Promise.reject(error);
  }
  if (!signal) {
    return operation.then(
      (value) => { finishCleanup(); return value; },
      (error) => { finishCleanup(); throw error; }
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let dispose = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      const release = dispose;
      dispose = null;
      if (release) release();
      finishCleanup();
      fn(value);
    };
    dispose = listenAbort(signal, () => settle(reject, abortReason(signal)));
    if (signal.aborted) {
      settle(reject, abortReason(signal));
      return;
    }
    operation.then(
      (value) => settle(resolve, value),
      (error) => settle(reject, error)
    );
  });
}

/** Run fn under signal. A pre-aborted signal rejects with its reason without starting fn. */
export async function runWithAbort(signal, fn) {
  if (typeof fn !== 'function') throw new TypeError('runWithAbort requires a function');
  if (signal?.aborted) throw abortReason(signal);
  return await awaitWithSignal(fn, signal);
}

/**
 * Create a per-call AbortController with a timeout budget composed against an
 * optional parent signal. The parent's remaining budget (for signals created by
 * this helper) caps the child deadline. timedOut() distinguishes our timeout
 * from an external parent cancellation; signal.reason carries the actual cause.
 * Callers must invoke cleanup() (idempotent) when the scope ends.
 */
export function withDeadline({ timeoutMs = null, parentSignal = null, reason = undefined, unref = false } = {}) {
  const controller = new AbortController();
  const parent = isAbortSignal(parentSignal) ? parentSignal : null;
  const numeric = Number(timeoutMs);
  const finite = timeoutMs !== null && timeoutMs !== undefined && Number.isFinite(numeric);
  const now = Date.now();
  const ownDeadlineAt = finite ? now + Math.max(0, numeric) : Infinity;
  const parentDeadlineAt = parent ? (deadlineBySignal.get(parent) ?? Infinity) : Infinity;
  const deadlineAt = Math.min(ownDeadlineAt, parentDeadlineAt);
  // If the parent deadline is earlier or equal, rely on the parent's own timer
  // and abort propagation so the parent's timeout reason/timedOut state wins.
  const ownTimeoutWins = finite && ownDeadlineAt < parentDeadlineAt;
  const timeoutValue = timeoutReasonOrDefault(reason);
  let timedOut = false;
  let timer = null;
  let disposeParent = null;
  let cleaned = false;

  const releaseResources = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    const release = disposeParent;
    disposeParent = null;
    if (release) release();
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    releaseResources();
    if (deadlineBySignal.get(controller.signal) === deadlineAt) deadlineBySignal.delete(controller.signal);
  };
  const abortFrom = (value, byTimeout) => {
    if (controller.signal.aborted) return;
    if (byTimeout) timedOut = true;
    releaseResources();
    try { controller.abort(value); }
    catch { try { controller.abort(); } catch { /* already aborted */ } }
  };

  if (parent?.aborted) {
    abortFrom(parent.reason, false);
  } else {
    if (parent) {
      disposeParent = listenAbort(parent, () => abortFrom(parent.reason, false));
      if (parent.aborted) abortFrom(parent.reason, false);
    }
    if (!controller.signal.aborted && ownTimeoutWins) {
      if (ownDeadlineAt <= now) {
        abortFrom(timeoutValue, true);
      } else {
        const delay = Math.max(0, ownDeadlineAt - now);
        timer = setTimeout(() => {
          const fired = timer;
          timer = null;
          // Explicitly clear the fired handle so timer ownership is uniform
          // for instrumentation/tests that track every scheduled timer.
          if (fired) clearTimeout(fired);
          if (parent?.aborted) abortFrom(parent.reason, false);
          else abortFrom(timeoutValue, true);
        }, delay);
        if (unref) timer.unref?.();
      }
    }
  }
  if (!controller.signal.aborted) deadlineBySignal.set(controller.signal, deadlineAt);
  return {
    controller,
    signal: controller.signal,
    deadlineAt,
    reason: timeoutValue,
    cleanup,
    timedOut: () => timedOut
  };
}
