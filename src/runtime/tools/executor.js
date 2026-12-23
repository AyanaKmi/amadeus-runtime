// Tool executor: ToolCall -> trusted definition -> argument validation -> policy
// -> approval -> side-effect traits -> Invocation -> handler -> cancellation /
// timeout -> result normalization -> sanitized Trace -> Invocation dispose.
//
// The executor never re-runs an uncertain write after a timeout/cancel. Only
// PURE/READ_ONLY definitions that explicitly declare retryable:true can be
// retried, and only when the handler error itself is marked retryable.
import { createHash, randomUUID } from 'node:crypto';
import { ToolError, TOOL_ERROR_CODE as E, normalizeErrorCode } from './errors.js';
import {
  parseToolArguments, validateArguments, describeValidationErrors, DEFAULT_ARGUMENT_LIMITS
} from './schema.js';
import {
  createToolPolicy, resolveToolExecutionTraits, TOOL_POLICY_DECISION,
  isReadOnlySideEffect, normalizeSideEffect, normalizeApprovalDecision
} from './policy.js';
import { createToolCache } from './cache.js';
import { createInvocationContext } from '../context-identity.js';
import { isPlainObject, stableStringify, truncateText } from './util.js';

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 64;
const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_MAX_ATTEMPTS = 10;
const MAX_TIMEOUT_MS = 600000;
const MAX_CALL_ID_LENGTH = 128;
const MAX_USED_APPROVALS = 2048;

function normalizedNow(value) {
  if (typeof value !== 'function') throw new ToolError(E.INVALID_EXECUTOR_CONFIG, 'now must be a function');
  return value;
}

function normalizeConcurrency(value) {
  if (value === undefined) return DEFAULT_CONCURRENCY;
  const raw = isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, 'max') ? value.max : value;
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > MAX_CONCURRENCY) {
    throw new ToolError(E.INVALID_EXECUTOR_CONFIG, `concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }
  return raw;
}

function normalizeMaxAttempts(value) {
  if (value === undefined) return DEFAULT_MAX_ATTEMPTS;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_MAX_ATTEMPTS) {
    throw new ToolError(E.INVALID_EXECUTOR_CONFIG, `maxAttempts must be an integer between 1 and ${MAX_MAX_ATTEMPTS}`);
  }
  return value;
}

function normalizeTimeout(value) {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMEOUT_MS) {
    throw new ToolError(E.INVALID_EXECUTOR_CONFIG, `timeoutMs must be an integer between 0 and ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

function resolvePolicyPort(policyOption) {
  if (policyOption === undefined || policyOption === null) return createToolPolicy();
  if (typeof policyOption === 'function') return { evaluate: policyOption };
  if (typeof policyOption === 'object' && typeof policyOption.evaluate === 'function') return policyOption;
  throw new ToolError(E.INVALID_EXECUTOR_CONFIG, 'policy must expose evaluate()');
}

function resolveApprovalPort(port) {
  if (port === null || port === undefined) return null;
  if (typeof port === 'function') return { decide: port };
  if (typeof port === 'object' && typeof port.decide === 'function') return port;
  return null;
}

function resolveCachePort(cacheOption) {
  if (cacheOption === false || cacheOption === null) return null;
  if (cacheOption === undefined || cacheOption === true) return createToolCache();
  if (isPlainObject(cacheOption)) {
    if (
      typeof cacheOption.get === 'function'
      && typeof cacheOption.set === 'function'
      && typeof cacheOption.clearScope === 'function'
    ) return cacheOption;
    return createToolCache(cacheOption);
  }
  throw new ToolError(E.INVALID_EXECUTOR_CONFIG, 'cache must be a boolean, config object, or cache port');
}

function combineSignals(signals) {
  const valid = [];
  for (const signal of signals) {
    if (
      signal && typeof signal === 'object'
      && typeof signal.addEventListener === 'function'
      && typeof signal.removeEventListener === 'function'
      && 'aborted' in signal
    ) {
      if (!valid.includes(signal)) valid.push(signal);
    }
  }
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];
  return AbortSignal.any(valid);
}

function waitWithSignal(promise, signal) {
  if (!signal) {
    return promise.then(
      (value) => ({ aborted: false, value }),
      (error) => ({ aborted: false, error })
    );
  }
  if (signal.aborted) return Promise.resolve({ aborted: true });
  return new Promise((resolve) => {
    let done = false;
    const cleanup = () => {
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ aborted: false, value });
      },
      (error) => {
        if (done) return;
        done = true;
        cleanup();
        resolve({ aborted: false, error });
      }
    );
  });
}

function readToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) {
    return { ok: false, name: '', callId: `call-${randomUUID()}`, rawArgs: undefined };
  }
  const fn = toolCall.function && typeof toolCall.function === 'object' ? toolCall.function : null;
  const name = typeof toolCall.name === 'string'
    ? toolCall.name
    : (fn && typeof fn.name === 'string' ? fn.name : '');
  const callId = typeof toolCall.id === 'string' && toolCall.id.length > 0 && toolCall.id.length <= MAX_CALL_ID_LENGTH
    ? toolCall.id
    : `call-${randomUUID()}`;
  let rawArgs;
  if (Object.prototype.hasOwnProperty.call(toolCall, 'arguments')) {
    rawArgs = toolCall.arguments;
  } else if (fn && Object.prototype.hasOwnProperty.call(fn, 'arguments')) {
    rawArgs = fn.arguments;
  }
  return { ok: true, name, callId, rawArgs };
}

function hashArgs(args) {
  return createHash('sha256').update(stableStringify(args)).digest('hex');
}

function normalizePolicyResult(raw, name, sideEffect) {
  const decisions = new Set(Object.values(TOOL_POLICY_DECISION));
  if (!raw || typeof raw !== 'object' || !decisions.has(raw.decision)) {
    return Object.freeze({
      decision: TOOL_POLICY_DECISION.DENY,
      code: E.POLICY_ERROR,
      reason: 'policy returned an invalid decision',
      tool: name,
      sideEffect
    });
  }
  return Object.freeze({
    decision: raw.decision,
    code: typeof raw.code === 'string' && raw.code ? raw.code.slice(0, 80) : null,
    reason: typeof raw.reason === 'string' ? truncateText(raw.reason, 300) : null,
    tool: name,
    sideEffect
  });
}

function snapshotPolicy(policyDecision) {
  return Object.freeze({
    decision: policyDecision.decision,
    code: policyDecision.code ?? null,
    reason: policyDecision.reason ?? null
  });
}

function errorObject(code, message, options = {}) {
  const error = { code: code || E.HANDLER_ERROR, retryable: options.retryable === true };
  if (message) error.message = truncateText(message, 500);
  if (options.sideEffectUncertain === true) error.sideEffectUncertain = true;
  return error;
}

function timeoutError(name, sideEffect, handlerStarted) {
  return errorObject(E.TIMEOUT, `tool ${name} timed out`, {
    sideEffectUncertain: handlerStarted && !isReadOnlySideEffect(sideEffect)
  });
}

function cancelError(sideEffect, handlerStarted) {
  return errorObject(E.CANCELLED, 'tool execution was cancelled', {
    sideEffectUncertain: handlerStarted && !isReadOnlySideEffect(sideEffect)
  });
}

function classifyThrownError(error) {
  const code = normalizeErrorCode(error && typeof error === 'object' ? error.code : null) ?? E.HANDLER_ERROR;
  const retryable = Boolean(error && typeof error === 'object' && error.retryable === true);
  // Never copy the raw handler error message into the result: it may contain
  // sensitive arguments. Keep the code/retryable semantics and a fixed message.
  return errorObject(code, 'tool handler failed', { retryable });
}

function normalizeHandlerValue(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (value.isError === true) {
      const code = normalizeErrorCode(value.code) ?? E.RESULT_ERROR;
      return {
        status: 'error',
        content: typeof value.content === 'string' ? value.content : undefined,
        error: errorObject(code, 'tool handler returned an error', { retryable: value.retryable === true })
      };
    }
    if (typeof value.content === 'string') {
      return { status: 'completed', content: value.content };
    }
  }
  if (typeof value === 'string') return { status: 'completed', content: value };
  if (value === undefined) return { status: 'completed', content: '' };
  let content;
  try {
    content = JSON.stringify(value);
  } catch {
    content = String(value);
  }
  if (content === undefined) content = String(value);
  return { status: 'completed', content };
}

function createSemaphore(limit) {
  let active = 0;
  let maxActive = 0;
  let started = 0;
  const waiters = [];

  const makeRelease = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      active = Math.max(0, active - 1);
      while (waiters.length > 0) {
        const waiter = waiters.shift();
        if (waiter.signal) {
          try { waiter.signal.removeEventListener('abort', waiter.onAbort); } catch { /* ignore */ }
        }
        if (waiter.signal && waiter.signal.aborted) {
          waiter.resolve(null);
          continue;
        }
        active += 1;
        maxActive = Math.max(maxActive, active);
        started += 1;
        waiter.resolve(makeRelease());
        return;
      }
    };
  };

  function acquire(signal) {
    if (signal && signal.aborted) return Promise.resolve(null);
    if (active < limit) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started += 1;
      return Promise.resolve(makeRelease());
    }
    return new Promise((resolve) => {
      const waiter = { resolve, signal: signal ?? null, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          resolve(null);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      waiters.push(waiter);
    });
  }

  return {
    acquire,
    get active() { return active; },
    get queued() { return waiters.length; },
    get maxActive() { return maxActive; },
    get started() { return started; }
  };
}

// Reader/writer lock: parallel (safe) tools share the lock; non-parallel tools
// (all writes, external side effects, UNKNOWN, and any read tool without
// explicit parallel:true) run exclusively. FIFO prevents writer starvation.
function createRwLock() {
  let shared = 0;
  let exclusive = false;
  const queue = [];

  const removeListener = (waiter) => {
    if (waiter.signal && waiter.onAbort) {
      try { waiter.signal.removeEventListener('abort', waiter.onAbort); } catch { /* ignore */ }
    }
  };

  const makeRelease = (kind) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (kind === 'shared') shared = Math.max(0, shared - 1);
      else exclusive = false;
      drain();
    };
  };

  function drain() {
    while (queue.length > 0) {
      const next = queue[0];
      if (next.signal && next.signal.aborted) {
        queue.shift();
        removeListener(next);
        next.resolve(null);
        continue;
      }
      if (next.type === 'shared') {
        if (exclusive) return;
        queue.shift();
        removeListener(next);
        shared += 1;
        next.resolve(makeRelease('shared'));
        continue;
      }
      if (exclusive || shared > 0) return;
      queue.shift();
      removeListener(next);
      exclusive = true;
      next.resolve(makeRelease('exclusive'));
      return;
    }
  }

  function acquire(type, signal) {
    if (signal && signal.aborted) return Promise.resolve(null);
    if (queue.length === 0 && (type === 'shared' ? !exclusive : (!exclusive && shared === 0))) {
      if (type === 'shared') {
        shared += 1;
        return Promise.resolve(makeRelease('shared'));
      }
      exclusive = true;
      return Promise.resolve(makeRelease('exclusive'));
    }
    return new Promise((resolve) => {
      const waiter = { type, resolve, signal: signal ?? null, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          resolve(null);
          drain();
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      queue.push(waiter);
    });
  }

  return {
    acquireShared: (signal) => acquire('shared', signal),
    acquireExclusive: (signal) => acquire('exclusive', signal)
  };
}

/**
 * Create a tool executor.
 * @param {{
 *   registry: object, policy?: object, approval?: object, runtime?: object,
 *   concurrency?: number|{max:number}, cache?: boolean|object, now?: () => number,
 *   maxAttempts?: number, timeoutMs?: number, scopeOf?: (input:object) => string|null
 * }} [options]
 */
export function createToolExecutor(options = {}) {
  const input = options === undefined || options === null ? {} : options;
  if (!isPlainObject(input)) throw new ToolError(E.INVALID_EXECUTOR_CONFIG, 'executor options must be an object');
  if (!input.registry || typeof input.registry.get !== 'function') {
    throw new ToolError(E.INVALID_EXECUTOR_CONFIG, 'executor requires a registry');
  }
  const registry = input.registry;
  const policy = resolvePolicyPort(input.policy);
  const defaultApproval = resolveApprovalPort(input.approval);
  const cache = resolveCachePort(input.cache);
  const now = normalizedNow(input.now === undefined ? () => Date.now() : input.now);
  const maxAttempts = normalizeMaxAttempts(input.maxAttempts);
  const defaultTimeoutMs = normalizeTimeout(input.timeoutMs);
  const limit = normalizeConcurrency(input.concurrency);
  const scopeOf = typeof input.scopeOf === 'function' ? input.scopeOf : null;
  const runtime = input.runtime ?? null;

  const semaphore = createSemaphore(limit);
  const rwLock = createRwLock();
  const inFlight = new Map();
  const usedApprovals = new Set();
  const argumentLimits = DEFAULT_ARGUMENT_LIMITS;

  function invalidateScope(scopeKey) {
    if (!cache || !scopeKey) return 0;
    try {
      return typeof cache.clearScope === 'function' ? cache.clearScope(scopeKey) : 0;
    } catch {
      return 0;
    }
  }

  function computeScope(run, parentInvocation) {
    if (!run || typeof run !== 'object' || typeof run.runId !== 'string' || !run.runId) return null;
    const sessionId = typeof run.sessionId === 'string'
      ? run.sessionId
      : (run.session && typeof run.session.id === 'string' ? run.session.id : '');
    let domain = 'default';
    if (scopeOf) {
      let value;
      try {
        value = scopeOf({ run, invocation: parentInvocation ?? null });
      } catch {
        return null;
      }
      if (value === null || value === undefined || value === '') return null;
      if (typeof value !== 'string') return null;
      domain = value;
    }
    return `${run.runId}|${sessionId}|${domain}`;
  }

  function deniedResult(name, callId, code, message, policySnapshot, sideEffect, attempts = 0) {
    return {
      ok: false,
      status: 'denied',
      tool: name,
      callId,
      error: errorObject(code, message),
      policy: policySnapshot,
      sideEffect,
      attempts
    };
  }

  function invalidArgumentsResult(name, callId, code, message, sideEffect) {
    return {
      ok: false,
      status: 'invalid_arguments',
      tool: name,
      callId,
      error: errorObject(code, message),
      sideEffect,
      attempts: 0
    };
  }

  function approvalResult(name, callId, code, message, policySnapshot, sideEffect) {
    return {
      ok: false,
      status: 'approval_required',
      tool: name,
      callId,
      error: errorObject(code, message),
      policy: policySnapshot,
      sideEffect,
      attempts: 0
    };
  }

  function cancelledResult(name, callId, attempts, sideEffect, policySnapshot, started) {
    return {
      ok: false,
      status: 'cancelled',
      tool: name,
      callId,
      error: cancelError(sideEffect, started === true),
      policy: policySnapshot,
      sideEffect,
      attempts
    };
  }

  function freezeResult(result) {
    if (result.error) Object.freeze(result.error);
    if (result.policy) Object.freeze(result.policy);
    return Object.freeze(result);
  }

  function traceToolCall(run, result, durationMs) {
    if (!run || typeof run !== 'object' || typeof run.toolCall !== 'function') return;
    try {
      const blocked = result.status === 'denied' || result.status === 'approval_required';
      const reason = result.error?.code ?? result.policy?.code ?? null;
      const meta = {
        tool: result.tool,
        callId: result.callId,
        ok: result.ok === true,
        blocked,
        dedup: result.deduped === true,
        exec: result.attempts,
        outcome: result.status,
        reason,
        durationMs: Math.max(0, Number(durationMs) || 0),
        error: result.ok === true ? null : { code: reason ?? 'TOOL_ERROR' }
      };
      // `call` is a legacy numeric counter in TracePort. Only pass it when a
      // caller supplied a valid numeric value; ToolCall ids are strings and go
      // through the whitelisted `callId` field instead.
      if (Number.isSafeInteger(result.call) && result.call >= 0) meta.call = result.call;
      run.toolCall(meta);
    } catch {
      // Trace is observational; a trace failure never changes a tool result.
    }
  }

  function normalizeApprovalPortForCall(execOptions) {
    if (Object.prototype.hasOwnProperty.call(execOptions, 'approval') && execOptions.approval !== undefined) {
      return resolveApprovalPort(execOptions.approval);
    }
    return defaultApproval;
  }

  function rememberApproval(approvalId) {
    if (!approvalId) return false;
    if (usedApprovals.has(approvalId)) return false;
    usedApprovals.add(approvalId);
    while (usedApprovals.size > MAX_USED_APPROVALS) {
      usedApprovals.delete(usedApprovals.values().next().value);
    }
    return true;
  }

  async function requestApproval(context) {
    const {
      name, callId, args, run, traits, policyDecision, execOptions, externalSignal
    } = context;
    const port = normalizeApprovalPortForCall(execOptions);
    const policySnapshot = snapshotPolicy(policyDecision);
    if (!port || typeof port.decide !== 'function') {
      return {
        approved: false,
        code: E.APPROVAL_UNAVAILABLE,
        message: 'approval is required but no approval implementation is available'
      };
    }
    const argsHash = hashArgs(args);
    const runId = run && typeof run.runId === 'string' ? run.runId : null;
    const sessionId = run
      ? (typeof run.sessionId === 'string' ? run.sessionId : (run.session && typeof run.session.id === 'string' ? run.session.id : null))
      : null;
    const request = Object.freeze({
      callId,
      tool: name,
      args,
      argsHash,
      runId,
      sessionId,
      sideEffect: traits.sideEffect,
      policy: policySnapshot
    });
    let response;
    try {
      const outcome = await waitWithSignal(
        Promise.resolve().then(() => port.decide(request)),
        externalSignal
      );
      if (outcome.aborted) return { approved: false, cancelled: true };
      if (outcome.error) {
        return { approved: false, code: E.APPROVAL_ERROR, message: 'approval decision failed' };
      }
      response = outcome.value;
    } catch {
      return { approved: false, code: E.APPROVAL_ERROR, message: 'approval decision failed' };
    }
    const decision = normalizeApprovalDecision(response, {
      callId, tool: name, runId, sessionId, argsHash
    });
    if (!decision.approved) {
      if (decision.bindingMismatch) {
        return {
          approved: false,
          code: E.APPROVAL_BINDING_MISMATCH,
          message: 'approval is not bound to this call'
        };
      }
      return { approved: false, code: E.APPROVAL_DENIED, message: 'approval was not granted' };
    }
    if (decision.approvalId && !rememberApproval(decision.approvalId)) {
      return {
        approved: false,
        code: E.APPROVAL_REUSED,
        message: 'approval token was already used'
      };
    }
    return { approved: true };
  }

  async function runAttempt(params) {
    const {
      name, callId, args, def, run, externalSignal, traits, timeoutMs, scopeKey
    } = params;
    const sideEffect = traits.sideEffect;
    const releaseSlot = await semaphore.acquire(externalSignal);
    if (!releaseSlot) {
      return {
        result: {
          ok: false, status: 'cancelled', tool: name, callId,
          error: cancelError(sideEffect, false)
        },
        handlerInvocations: 0,
        retryable: false
      };
    }
    let releaseLock = null;
    if (traits.parallel !== true) {
      releaseLock = await rwLock.acquireExclusive(externalSignal);
      if (!releaseLock) {
        releaseSlot();
        return {
          result: {
            ok: false, status: 'cancelled', tool: name, callId,
            error: cancelError(sideEffect, false)
          },
          handlerInvocations: 0,
          retryable: false
        };
      }
    } else {
      releaseLock = await rwLock.acquireShared(externalSignal);
      if (!releaseLock) {
        releaseSlot();
        return {
          result: {
            ok: false, status: 'cancelled', tool: name, callId,
            error: cancelError(sideEffect, false)
          },
          handlerInvocations: 0,
          retryable: false
        };
      }
    }

    let released = false;
    const releaseResources = () => {
      if (released) return;
      released = true;
      try { if (releaseLock) releaseLock(); } catch { /* ignore */ }
      try { releaseSlot(); } catch { /* ignore */ }
    };

    let invocation = null;
    let handlerStarted = false;
    try {
      if (externalSignal && externalSignal.aborted) {
        releaseResources();
        return {
          result: {
            ok: false, status: 'cancelled', tool: name, callId,
            error: cancelError(sideEffect, false)
          },
          handlerInvocations: 0,
          retryable: false
        };
      }

      let handlerSignal;
      let handlerCtx;
      let invocationId;
      if (run && typeof run.invoke === 'function') {
        try {
          invocation = run.invoke({ signal: externalSignal ?? undefined });
        } catch (error) {
          releaseResources();
          const runFinished = error && (error.code === 'RUN_FINISHED' || error.code === 'RUNTIME_CLOSED');
          return {
            result: {
              ok: false, status: 'cancelled', tool: name, callId,
              error: errorObject(
                runFinished ? E.RUN_FINISHED : E.INTERNAL_ERROR,
                runFinished ? 'run is no longer accepting invocations' : 'failed to create invocation'
              )
            },
            handlerInvocations: 0,
            retryable: false
          };
        }
        handlerSignal = combineSignals([invocation.signal, externalSignal]);
        invocationId = invocation.id;
        if (handlerSignal !== invocation.signal && typeof invocation.abort === 'function') {
          handlerCtx = createInvocationContext(invocation.context, handlerSignal, {
            abort: (reason) => invocation.abort(reason),
            cancel: (reason) => invocation.abort(reason)
          });
        } else {
          handlerCtx = invocation.context;
        }
      } else {
        const controller = new AbortController();
        const localAbort = (reason) => {
          if (!controller.signal.aborted) controller.abort(reason);
        };
        handlerSignal = externalSignal
          ? AbortSignal.any([externalSignal, controller.signal])
          : controller.signal;
        invocation = {
          id: null,
          signal: handlerSignal,
          abort: localAbort,
          dispose: () => localAbort(new ToolError(E.CANCELLED, 'invocation disposed'))
        };
        handlerCtx = createInvocationContext({}, handlerSignal, {
          abort: localAbort,
          cancel: localAbort
        });
      }

      const attachInvocationId = (result) => {
        if (typeof invocationId === 'string') result.invocationId = invocationId;
        return result;
      };

      if (handlerSignal.aborted) {
        try { invocation.dispose(); } catch { /* ignore */ }
        releaseResources();
        return {
          result: attachInvocationId({
            ok: false, status: 'cancelled', tool: name, callId,
            error: cancelError(sideEffect, false)
          }),
          handlerInvocations: 0,
          retryable: false
        };
      }

      // A write-like tool may change data read by cached tools.
      if (cache && scopeKey && !isReadOnlySideEffect(sideEffect)) invalidateScope(scopeKey);

      let settled = false;
      let timedOut = false;
      let resolveRace;
      const race = new Promise((resolve) => { resolveRace = resolve; });
      let timer = null;
      let onAbort = null;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (onAbort) {
          try { handlerSignal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
          onAbort = null;
        }
      };
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveRace(outcome);
      };
      onAbort = () => {
        finish({ kind: timedOut ? 'timeout' : 'cancelled' });
      };
      handlerSignal.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          try {
            if (invocation && typeof invocation.abort === 'function') {
              invocation.abort(new ToolError(E.TIMEOUT, `tool ${name} timed out`));
            }
          } catch { /* ignore abort failures */ }
          finish({ kind: 'timeout' });
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }

      let handlerPromise;
      handlerStarted = true;
      try {
        handlerPromise = Promise.resolve(def.handler(args, handlerCtx));
      } catch (error) {
        handlerPromise = Promise.reject(error);
      }
      handlerPromise.then(
        (value) => {
          try {
            finish({ kind: 'ok', value });
          } finally {
            releaseResources();
          }
        },
        (error) => {
          try {
            finish({ kind: 'error', error });
          } finally {
            releaseResources();
          }
        }
      );

      const outcome = await race;
      cleanup();
      try { invocation.dispose(); } catch { /* ignore */ }
      if (cache && scopeKey && !isReadOnlySideEffect(sideEffect)) invalidateScope(scopeKey);

      if (outcome.kind === 'timeout') {
        return {
          result: attachInvocationId({
            ok: false, status: 'timeout', tool: name, callId,
            error: timeoutError(name, sideEffect, handlerStarted)
          }),
          handlerInvocations: 1,
          retryable: false
        };
      }
      if (outcome.kind === 'cancelled') {
        return {
          result: attachInvocationId({
            ok: false, status: 'cancelled', tool: name, callId,
            error: cancelError(sideEffect, handlerStarted)
          }),
          handlerInvocations: 1,
          retryable: false
        };
      }
      if (outcome.kind === 'error') {
        const error = classifyThrownError(outcome.error);
        if (handlerStarted && !isReadOnlySideEffect(sideEffect)) error.sideEffectUncertain = true;
        return {
          result: attachInvocationId({
            ok: false, status: 'error', tool: name, callId, error
          }),
          handlerInvocations: 1,
          retryable: error.retryable === true
        };
      }
      const normalized = normalizeHandlerValue(outcome.value);
      if (normalized.status === 'error') {
        if (handlerStarted && !isReadOnlySideEffect(sideEffect)) normalized.error.sideEffectUncertain = true;
        const result = attachInvocationId({
          ok: false, status: 'error', tool: name, callId,
          error: normalized.error
        });
        if (normalized.content !== undefined) result.content = normalized.content;
        return { result, handlerInvocations: 1, retryable: normalized.error.retryable === true };
      }
      return {
        result: attachInvocationId({
          ok: true, status: 'completed', tool: name, callId, content: normalized.content
        }),
        handlerInvocations: 1,
        retryable: false
      };
    } catch {
      const error = errorObject(E.INTERNAL_ERROR, 'tool execution failed');
      if (handlerStarted && !isReadOnlySideEffect(sideEffect)) error.sideEffectUncertain = true;
      return {
        result: {
          ok: false, status: 'error', tool: name, callId,
          error
        },
        handlerInvocations: handlerStarted ? 1 : 0,
        retryable: false
      };
    } finally {
      if (!handlerStarted) releaseResources();
    }
  }

  async function runWithRetries(params) {
    const {
      name, callId, args, def, run, externalSignal, traits, timeoutMs, scopeKey, policySnapshot
    } = params;
    const allowedAttempts = traits.retryable ? maxAttempts : 1;
    let attempts = 0;
    for (let attemptIndex = 1; attemptIndex <= allowedAttempts; attemptIndex += 1) {
      if (externalSignal && externalSignal.aborted) {
        return cancelledResult(name, callId, attempts, traits.sideEffect, policySnapshot, attempts > 0);
      }
      const outcome = await runAttempt({
        name, callId, args, def, run, externalSignal, traits, timeoutMs, scopeKey
      });
      attempts += outcome.handlerInvocations;
      const result = {
        ...outcome.result,
        attempts,
        policy: policySnapshot,
        sideEffect: traits.sideEffect
      };
      if (result.ok === true) {
        delete result.retryable;
        return result;
      }
      delete result.retryable;
      const canRetry = outcome.retryable === true
        && traits.retryable === true
        && result.status === 'error'
        && attemptIndex < allowedAttempts
        && !(externalSignal && externalSignal.aborted);
      if (!canRetry) return result;
    }
    return {
      ok: false, status: 'error', tool: name, callId,
      error: errorObject(E.INTERNAL_ERROR, 'tool execution failed'),
      policy: policySnapshot, sideEffect: traits.sideEffect, attempts
    };
  }

  function cloneForFollower(leader, name, callId, policySnapshot, sideEffect) {
    const clone = {
      ok: leader.ok,
      status: leader.status,
      tool: name,
      callId,
      attempts: 0,
      deduped: true,
      policy: policySnapshot,
      sideEffect
    };
    if (leader.content !== undefined) clone.content = leader.content;
    if (leader.cached === true) clone.cached = true;
    if (leader.error) clone.error = { ...leader.error };
    return clone;
  }

  function storeCacheIfNeeded(result, cacheKey, scopeKey, traits) {
    if (!cache || !cacheKey || !traits.cache) return;
    if (result.ok !== true || result.status !== 'completed' || typeof result.content !== 'string') return;
    try {
      cache.set(cacheKey, { content: result.content, scope: scopeKey });
    } catch {
      // Cache failures are observational; the tool result stays valid.
    }
  }

  async function executeAuthorized(params) {
    const {
      name, callId, args, def, run, externalSignal, traits, timeoutMs, scopeKey,
      cacheKey, policySnapshot
    } = params;

    if (cache && cacheKey && traits.cache) {
      let cachedContent = null;
      try { cachedContent = cache.get(cacheKey); } catch { cachedContent = null; }
      if (typeof cachedContent === 'string') {
        return {
          ok: true,
          status: 'completed',
          tool: name,
          callId,
          content: cachedContent,
          cached: true,
          attempts: 0,
          policy: policySnapshot,
          sideEffect: traits.sideEffect
        };
      }
    }

    if (traits.dedupe && cacheKey) {
      const existing = inFlight.get(cacheKey);
      if (existing) {
        const awaited = await waitWithSignal(existing, externalSignal);
        if (awaited.aborted) {
          return cancelledResult(name, callId, 0, traits.sideEffect, policySnapshot, false);
        }
        if (awaited.error || !awaited.value) {
          return {
            ok: false, status: 'error', tool: name, callId,
            error: errorObject(E.INTERNAL_ERROR, 'deduplicated execution failed'),
            policy: policySnapshot, sideEffect: traits.sideEffect, attempts: 0
          };
        }
        return cloneForFollower(awaited.value, name, callId, policySnapshot, traits.sideEffect);
      }
      let resolveLeader;
      const leaderPromise = new Promise((resolve) => { resolveLeader = resolve; });
      inFlight.set(cacheKey, leaderPromise);
      let result;
      try {
        result = await runWithRetries({
          name, callId, args, def, run, externalSignal, traits, timeoutMs, scopeKey, policySnapshot
        });
        storeCacheIfNeeded(result, cacheKey, scopeKey, traits);
      } catch {
        result = {
          ok: false, status: 'error', tool: name, callId,
          error: errorObject(E.INTERNAL_ERROR, 'tool execution failed'),
          policy: policySnapshot, sideEffect: traits.sideEffect, attempts: 0
        };
      } finally {
        inFlight.delete(cacheKey);
        resolveLeader(result);
      }
      return result;
    }

    const result = await runWithRetries({
      name, callId, args, def, run, externalSignal, traits, timeoutMs, scopeKey, policySnapshot
    });
    storeCacheIfNeeded(result, cacheKey, scopeKey, traits);
    return result;
  }

  async function executeInner(parsed, execOptions) {
    const { name, callId, rawArgs } = parsed;
    if (!parsed.ok) {
      return {
        ok: false,
        status: 'invalid_arguments',
        tool: name,
        callId,
        error: errorObject(E.INVALID_CALL, 'tool call must be an object'),
        attempts: 0
      };
    }
    const def = registry.get(name);
    if (!def) {
      return deniedResult(
        name, callId, E.UNKNOWN, 'tool is not registered',
        Object.freeze({ decision: 'DENY', code: E.UNKNOWN, reason: 'tool is not registered' }),
        'UNKNOWN'
      );
    }
    if (def.trusted !== true) {
      return deniedResult(
        name, callId, E.UNTRUSTED, 'tool definition is not trusted',
        Object.freeze({ decision: 'DENY', code: E.UNTRUSTED, reason: 'tool definition is not trusted' }),
        normalizeSideEffect(def.sideEffect)
      );
    }
    const traits = resolveToolExecutionTraits(def);
    const parsedArgs = parseToolArguments(rawArgs, argumentLimits);
    if (!parsedArgs.ok) {
      return invalidArgumentsResult(name, callId, parsedArgs.code, parsedArgs.message, traits.sideEffect);
    }
    const args = parsedArgs.value;
    const validation = validateArguments(def.parameters, args);
    if (!validation.ok) {
      return invalidArgumentsResult(
        name, callId, E.INVALID_ARGUMENTS,
        describeValidationErrors(validation.errors), traits.sideEffect
      );
    }

    const run = execOptions.run ?? null;
    let rawDecision;
    try {
      rawDecision = await policy.evaluate({
        tool: def,
        args,
        run,
        invocation: execOptions.invocation ?? null,
        context: execOptions.context
      });
    } catch {
      rawDecision = {
        decision: TOOL_POLICY_DECISION.DENY,
        code: E.POLICY_ERROR,
        reason: 'policy evaluation failed'
      };
    }
    let policyDecision = normalizePolicyResult(rawDecision, name, traits.sideEffect);
    if (policyDecision.decision === TOOL_POLICY_DECISION.DENY) {
      return deniedResult(
        name, callId,
        policyDecision.code || E.POLICY_DENIED,
        policyDecision.reason || 'denied by policy',
        snapshotPolicy(policyDecision),
        traits.sideEffect
      );
    }
    if (policyDecision.decision === TOOL_POLICY_DECISION.ALLOW && traits.requiresApproval) {
      policyDecision = Object.freeze({
        ...policyDecision,
        decision: TOOL_POLICY_DECISION.REQUIRE_APPROVAL,
        code: 'APPROVAL_REQUIRED',
        reason: 'tool requires approval before execution'
      });
    }

    const externalSignal = combineSignals([
      execOptions.signal,
      run && run.runSignal,
      runtime && runtime.signal,
      execOptions.invocation && execOptions.invocation.signal
    ]);
    const policySnapshot = snapshotPolicy(policyDecision);
    if (externalSignal && externalSignal.aborted) {
      return cancelledResult(name, callId, 0, traits.sideEffect, policySnapshot, false);
    }

    if (policyDecision.decision === TOOL_POLICY_DECISION.REQUIRE_APPROVAL) {
      const approval = await requestApproval({
        name, callId, args, run, traits, policyDecision, execOptions, externalSignal
      });
      if (!approval.approved) {
        if (approval.cancelled) {
          return cancelledResult(name, callId, 0, traits.sideEffect, policySnapshot, false);
        }
        return approvalResult(
          name, callId,
          approval.code || E.APPROVAL_DENIED,
          approval.message || 'approval was not granted',
          policySnapshot, traits.sideEffect
        );
      }
      if (externalSignal && externalSignal.aborted) {
        return cancelledResult(name, callId, 0, traits.sideEffect, policySnapshot, false);
      }
    }

    const timeoutMs = traits.timeoutMs > 0 ? traits.timeoutMs : defaultTimeoutMs;
    const scopeKey = computeScope(run, execOptions.invocation);
    const argsHash = hashArgs(args);
    const revision = typeof registry.revisionOf === 'function' ? registry.revisionOf(name) : 0;
    const cacheKey = scopeKey ? `${scopeKey}\u0000${name}\u0000${revision}\u0000${argsHash}` : null;

    return executeAuthorized({
      name, callId, args, def, run, externalSignal, traits, timeoutMs, scopeKey,
      cacheKey, policySnapshot
    });
  }

  async function execute(toolCall, executeOptions = {}) {
    const startedAt = now();
    const execOptions = executeOptions && typeof executeOptions === 'object' && !Array.isArray(executeOptions)
      ? executeOptions
      : {};
    const parsed = readToolCall(toolCall);
    let result;
    try {
      result = await executeInner(parsed, execOptions);
    } catch {
      result = {
        ok: false,
        status: 'error',
        tool: parsed.name,
        callId: parsed.callId,
        error: errorObject(E.INTERNAL_ERROR, 'tool execution failed'),
        attempts: 0
      };
    }
    result = freezeResult(result);
    traceToolCall(execOptions.run, result, now() - startedAt);
    return result;
  }

  function invalidateCache(scope) {
    if (!cache) return 0;
    if (typeof scope === 'string' && scope) {
      return typeof cache.clearScope === 'function' ? cache.clearScope(scope) : 0;
    }
    if (typeof cache.clear === 'function') cache.clear();
    return 0;
  }

  return Object.freeze({
    execute,
    policy,
    registry,
    cache,
    concurrency: limit,
    stats: Object.freeze({
      get active() { return semaphore.active; },
      get queued() { return semaphore.queued; },
      get maxActive() { return semaphore.maxActive; },
      get started() { return semaphore.started; }
    }),
    invalidateCache
  });
}
