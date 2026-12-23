// Bounded resource ownership and teardown primitives for the application
// runtime. This module deliberately stays small: resources are registered
// explicitly by their owner, releases are isolated per resource, and the
// final result distinguishes complete, partial, pending and retained states.

export const LIFECYCLE_PHASES = Object.freeze([
  'entry', 'drain', 'services', 'flush', 'storage', 'observation', 'globals', 'lock'
]);

export const DEFAULT_RELEASE_TIMEOUT_MS = 5000;

function isThenable(value) {
  return Boolean(value) && typeof value.then === 'function';
}

function normalizeError(error, resource, phase) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_.-]{1,80}$/i.test(error.code)
    ? error.code
    : 'RELEASE_FAILED';
  let message = '';
  try { message = String(error?.message ?? error ?? 'release failed'); }
  catch { message = 'release failed'; }
  message = message.replace(/\s+/g, ' ').trim().slice(0, 240);
  return { resource, phase, reason: code, message };
}

/**
 * Normalize explicit failure results returned by release callbacks. Resolving a
 * promise is not enough: a callback that reports {ok:false}, {closed:false},
 * {complete:false}, {incomplete:true} or a failed status is a failed release.
 */
function explicitReleaseFailure(value, record) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const code = typeof value.code === 'string' && /^[A-Z0-9_.-]{1,80}$/i.test(value.code)
    ? value.code : null;
  const text = (raw) => String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (value.ok === false) {
    return { resource: record.id, phase: record.phase, reason: code || 'RELEASE_FAILED',
      message: text(value.reason || value.message || value.error?.message || 'release reported ok=false') };
  }
  if (value.closed === false) {
    return { resource: record.id, phase: record.phase, reason: code || 'CLOSE_FAILED',
      message: text(value.reason || value.message || value.error?.message || 'resource remained open') };
  }
  if (value.complete === false || value.incomplete === true) {
    return { resource: record.id, phase: record.phase, reason: code || 'CLOSE_INCOMPLETE',
      message: text(value.reason || value.message || 'release reported incomplete') };
  }
  if (typeof value.status === 'string' && ['FAILED', 'ERROR', 'TIMEOUT', 'INCOMPLETE'].includes(value.status.toUpperCase())) {
    return { resource: record.id, phase: record.phase, reason: code || 'RELEASE_FAILED',
      message: text(value.reason || value.message || `release status ${value.status}`) };
  }
  return null;
}

function resultFor(record, status, extra = {}) {
  const out = { resource: record.id, phase: record.phase, status };
  if (status === 'failed' || status === 'pending') {
    const failure = record.error ?? { resource: record.id, phase: record.phase,
      reason: status === 'pending' ? record.pendingReason || 'CLOSE_PENDING' : 'RELEASE_FAILED', message: '' };
    out.reason = failure.reason;
    out.message = failure.message;
    out.critical = record.critical;
  }
  return Object.assign(out, extra);
}

/**
 * Create a lifecycle controller for one application instance.
 * Registration is explicit; no resource is discovered by scanning the process.
 */
export function createLifecycleController({ name = 'app', defaultTimeoutMs = DEFAULT_RELEASE_TIMEOUT_MS } = {}) {
  const records = new Map();
  let nextOrder = 0;
  let phase = 'active'; // active | stopping | stopped | rolled-back
  let lastResult = null;
  let stoppingAt = null;
  let stoppedAt = null;

  function isAcceptingRegistrations() {
    return phase === 'active' || phase === 'stopping';
  }

  function closedError(id) {
    const error = new Error(`lifecycle registration closed: ${String(id)}`);
    error.code = 'LIFECYCLE_CLOSED';
    return error;
  }

  function register(id, release, options = {}) {
    const key = String(id);
    if (!key) throw new Error('lifecycle resource id is required');
    if (!isAcceptingRegistrations()) throw closedError(key);
    if (records.has(key)) throw new Error(`lifecycle resource already registered: ${key}`);
    if (typeof release !== 'function') throw new Error(`lifecycle release must be a function: ${key}`);
    const record = {
      id: key,
      phase: options.phase || 'services',
      order: ++nextOrder,
      release,
      critical: options.critical === true,
      retryable: options.retryable !== false,
      timeoutMs: options.timeoutMs,
      description: String(options.description || ''),
      state: 'registered',
      attempts: 0,
      error: null,
      pendingReason: null,
      registeredAt: Date.now(),
      firstStartedAt: null,
      finishedAt: null,
      lateOutcome: null,
      inFlight: null,
    };
    records.set(key, record);
    return record;
  }

  function cachedResult(record) {
    if (record.state === 'released') return resultFor(record, 'released', { alreadyReleased: true });
    if (record.state === 'failed') return resultFor(record, 'failed', { alreadyReleased: false, cached: true });
    if (record.state === 'pending') return resultFor(record, 'pending', { cached: true });
    if (record.state === 'retained') return resultFor(record, 'retained', { cached: true, reason: record.pendingReason });
    return null;
  }

  async function executeRecord(record, timeoutMs) {
    record.attempts += 1;
    record.state = 'releasing';
    record.error = null;
    record.pendingReason = null;
    record.firstStartedAt ??= Date.now();
    let timer = null;
    try {
      const value = record.release();
      if (!isThenable(value)) {
        const explicitFailure = explicitReleaseFailure(value, record);
        if (explicitFailure) {
          record.state = 'failed';
          record.error = explicitFailure;
          record.finishedAt = Date.now();
          return resultFor(record, 'failed');
        }
        record.state = 'released';
        record.finishedAt = Date.now();
        return resultFor(record, 'released');
      }
      const outcome = await new Promise((resolve) => {
        let settled = false;
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve({ kind: 'pending' });
          }, timeoutMs);
        }
        value.then(
          (resolved) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve({ kind: 'value', value: resolved });
          },
          (error) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve({ kind: 'error', error });
          }
        );
      });
      if (timer) clearTimeout(timer);
      if (outcome.kind === 'pending') {
        record.state = 'pending';
        record.pendingReason = 'CLOSE_TIMEOUT';
        record.finishedAt = Date.now();
        // Keep observing the late settlement to report it accurately. We do not
        // turn a timeout into proof that the underlying resource stopped.
        value.then(
          () => { record.lateOutcome = { status: 'resolved', at: Date.now() }; },
          (error) => {
            record.lateOutcome = {
              status: 'rejected', at: Date.now(),
              error: normalizeError(error, record.id, record.phase),
            };
          }
        );
        return resultFor(record, 'pending');
      }
      if (outcome.kind === 'error') {
        record.state = 'failed';
        record.error = normalizeError(outcome.error, record.id, record.phase);
        record.finishedAt = Date.now();
        return resultFor(record, 'failed');
      }
      const explicitFailure = explicitReleaseFailure(outcome.value, record);
      if (explicitFailure) {
        record.state = 'failed';
        record.error = explicitFailure;
        record.finishedAt = Date.now();
        return resultFor(record, 'failed');
      }
      record.state = 'released';
      record.finishedAt = Date.now();
      return resultFor(record, 'released');
    } catch (error) {
      if (timer) clearTimeout(timer);
      record.state = 'failed';
      record.error = normalizeError(error, record.id, record.phase);
      record.finishedAt = Date.now();
      return resultFor(record, 'failed');
    }
  }

  async function release(id, options = {}) {
    const key = String(id);
    let record = records.get(key);
    if (!record) {
      if (typeof options.release === 'function') {
        record = register(key, options.release, {
          phase: options.phase || 'services',
          critical: options.critical === true,
          retryable: options.retryable !== false,
          timeoutMs: options.timeoutMs,
        });
      } else {
        return { resource: key, phase: options.phase || 'unknown', status: 'skipped-missing' };
      }
    }
    if (record.state === 'released') return resultFor(record, 'released', { alreadyReleased: true });
    if (record.inFlight) return record.inFlight;
    if (record.state === 'failed' || record.state === 'pending' || record.state === 'retained') {
      if (options.retry === true && record.retryable && record.state === 'failed') {
        // Explicit retry only; normal repeated stop never blindly retries.
      } else {
        return cachedResult(record);
      }
    }
    const timeoutMs = options.timeoutMs ?? record.timeoutMs ?? defaultTimeoutMs;
    const op = executeRecord(record, timeoutMs);
    record.inFlight = op;
    try {
      return await op;
    } finally {
      if (record.inFlight === op) record.inFlight = null;
    }
  }

  /**
   * Release a resource, registering `fn` as a one-time release step only when
   * `id` has not been registered yet. An already-registered resource keeps its
   * single authoritative release callback: a duplicate step never replaces or
   * wraps the registered owner, and repeat calls reuse the cached result. Only
   * explicit retry/timeout options apply to that authoritative operation.
   */
  async function step(id, phaseName, fn, options = {}) {
    const key = String(id);
    const existing = records.get(key);
    if (existing) {
      if (phaseName && phaseName !== existing.phase) {
        const error = new Error(`lifecycle resource phase mismatch: ${key} registered=${existing.phase} step=${phaseName}`);
        error.code = 'LIFECYCLE_STEP_CONFLICT';
        throw error;
      }
      if (options.critical === true && !existing.critical) {
        if (existing.state !== 'registered') {
          const error = new Error(`lifecycle resource criticality changed after release started: ${key}`);
          error.code = 'LIFECYCLE_STEP_CONFLICT';
          throw error;
        }
        existing.critical = true;
      }
      return release(key, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.retry === true ? { retry: true } : {}),
      });
    }
    return release(key, { ...options, phase: phaseName, release: fn });
  }

  /** Release every still-live record in a phase, isolating each failure. */
  async function releasePhase(phaseName, options = {}) {
    const exclude = new Set(options.exclude || []);
    const list = [...records.values()]
      .filter(record => record.phase === phaseName && record.state !== 'released' && !exclude.has(record.id))
      .sort((a, b) => options.reverse ? b.order - a.order : a.order - b.order);
    const results = [];
    for (const record of list) results.push(await release(record.id));
    return results;
  }

  function retain(id, reason = 'RETAINED') {
    const record = records.get(String(id));
    if (!record || record.state === 'released') return null;
    record.state = 'retained';
    record.pendingReason = String(reason);
    record.finishedAt = Date.now();
    return resultFor(record, 'retained', { reason: record.pendingReason });
  }

  function criticalUnsafe(excludeId = null) {
    const out = [];
    for (const record of records.values()) {
      if (record.id === excludeId) continue;
      if (!record.critical) continue;
      if (record.state !== 'released') out.push(record);
    }
    return out;
  }

  function snapshot() {
    const failures = [];
    const pending = [];
    const retained = [];
    const released = [];
    const resources = [];
    for (const record of records.values()) {
      const base = {
        resource: record.id, phase: record.phase, critical: record.critical,
        state: record.state, attempts: record.attempts,
        ...(record.description ? { description: record.description } : {}),
      };
      if (record.error) base.error = record.error;
      if (record.pendingReason) base.reason = record.pendingReason;
      if (record.lateOutcome) base.lateOutcome = record.lateOutcome;
      resources.push(base);
      if (record.state === 'failed') {
        failures.push({
          resource: record.id, phase: record.phase, critical: record.critical,
          reason: record.error?.reason || 'RELEASE_FAILED',
          message: record.error?.message || '',
        });
      } else if (record.state === 'pending') {
        pending.push({
          resource: record.id, phase: record.phase, critical: record.critical,
          reason: record.pendingReason || 'CLOSE_PENDING',
          ...(record.lateOutcome ? { lateOutcome: record.lateOutcome } : {}),
        });
      } else if (record.state === 'retained') {
        retained.push({
          resource: record.id, phase: record.phase, critical: record.critical,
          reason: record.pendingReason || 'RETAINED',
        });
      } else if (record.state === 'released') {
        released.push(record.id);
      } else if (record.state === 'registered' || record.state === 'releasing') {
        pending.push({
          resource: record.id, phase: record.phase, critical: record.critical,
          reason: record.state === 'releasing' ? 'RELEASE_IN_PROGRESS' : 'NOT_RELEASED',
        });
      }
    }
    const criticalFailed = failures.some(item => item.critical)
      || pending.some(item => item.critical)
      || retained.some(item => item.critical);
    const knownLock = records.get('instance-lock')
      || [...records.values()].find(record => record.phase === 'lock');
    const lockReleased = !knownLock || knownLock.state === 'released';
    const releasedSafe = !criticalFailed && lockReleased && pending.length === 0
      && retained.length === 0 && failures.length === 0;
    let status;
    if (criticalFailed || pending.length > 0 || retained.length > 0 || !lockReleased) status = 'failed';
    else if (failures.length > 0) status = 'partial';
    else status = 'ok';
    if (status === 'failed' && failures.length === 0 && pending.length === 0 && retained.length === 0 && !lockReleased) {
      // handled by lock status below
    }
    return {
      name,
      status,
      ok: status === 'ok',
      released: lockReleased && !criticalFailed,
      failures,
      pending,
      retained,
      releasedResources: released,
      resources,
      shutdown: shutdownTiming(),
      lock: knownLock
        ? {
          state: knownLock.state,
          released: knownLock.state === 'released',
          retained: knownLock.state === 'retained',
          ...(knownLock.pendingReason ? { reason: knownLock.pendingReason } : {}),
        }
        : null,
    };
  }

  function shutdownTiming() {
    return {
      initiatedAt: stoppingAt,
      finishedAt: stoppedAt,
      elapsedMs: stoppingAt !== null && stoppedAt !== null ? Math.max(0, stoppedAt - stoppingAt) : null,
    };
  }
  function markStopping() {
    if (phase === 'active') {
      phase = 'stopping';
      if (stoppingAt === null) stoppingAt = Date.now();
    }
  }
  function markStopped(result) {
    phase = result?.ok ? 'stopped' : 'stopped-with-errors';
    stoppedAt = Date.now();
    lastResult = result;
  }
  function getState() {
    return { name, phase, shutdown: shutdownTiming(), lastResult, resources: [...records.values()].map(record => ({
      resource: record.id, phase: record.phase, critical: record.critical,
      state: record.state, attempts: record.attempts,
      ...(record.pendingReason ? { reason: record.pendingReason } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(record.lateOutcome ? { lateOutcome: record.lateOutcome } : {}),
    })) };
  }

  /**
   * Synchronous construction rollback. Every construction release is invoked
   * immediately in reverse acquisition order. Async releases are tracked and
   * exposed as a promise; the instance lock is only released after critical
   * resources are known to be safe.
   */
  function rollbackSync() {
    phase = 'rolled-back';
    const pendingPromises = [];
    const ordered = [...records.values()]
      .filter(record => record.state === 'registered' && record.phase !== 'lock')
      .sort((a, b) => b.order - a.order);
    for (const record of ordered) {
      record.attempts += 1;
      record.firstStartedAt ??= Date.now();
      try {
        const value = record.release();
        if (isThenable(value)) {
          record.state = 'pending';
          record.pendingReason = 'ASYNC_ROLLBACK';
          const timeoutMs = record.timeoutMs ?? defaultTimeoutMs;
          const tracked = new Promise((resolve) => {
            let settled = false;
            let timer = null;
            if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
              timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                record.state = 'pending';
                record.pendingReason = 'CLOSE_TIMEOUT';
                record.finishedAt = Date.now();
                resolve({ ok: false, pending: true });
              }, timeoutMs);
            }
            value.then(
              (resolved) => {
                if (settled) {
                  record.lateOutcome = { status: 'resolved', at: Date.now() };
                  return;
                }
                settled = true;
                if (timer) clearTimeout(timer);
                const explicitFailure = explicitReleaseFailure(resolved, record);
                if (explicitFailure) {
                  record.state = 'failed';
                  record.error = explicitFailure;
                  record.finishedAt = Date.now();
                  resolve({ ok: false, pending: false });
                  return;
                }
                record.state = 'released';
                record.finishedAt = Date.now();
                record.pendingReason = null;
                resolve({ ok: true, pending: false });
              },
              (error) => {
                if (settled) {
                  record.lateOutcome = {
                    status: 'rejected', at: Date.now(),
                    error: normalizeError(error, record.id, record.phase),
                  };
                  return;
                }
                settled = true;
                if (timer) clearTimeout(timer);
                record.state = 'failed';
                record.error = normalizeError(error, record.id, record.phase);
                record.finishedAt = Date.now();
                resolve({ ok: false, pending: false });
              }
            );
          });
          pendingPromises.push(tracked);
        } else {
          const explicitFailure = explicitReleaseFailure(value, record);
          if (explicitFailure) {
            record.state = 'failed';
            record.error = explicitFailure;
          } else {
            record.state = 'released';
            record.pendingReason = null;
          }
          record.finishedAt = Date.now();
        }
      } catch (error) {
        record.state = 'failed';
        record.error = normalizeError(error, record.id, record.phase);
        record.finishedAt = Date.now();
      }
    }

    const finalizeLock = () => {
      const lockRecord = records.get('instance-lock') || [...records.values()].find(record => record.phase === 'lock');
      if (!lockRecord || lockRecord.state !== 'registered') return null;
      const unsafe = criticalUnsafe(lockRecord.id);
      if (unsafe.length) {
        retain(lockRecord.id, `CRITICAL_RESOURCE_UNSAFE:${unsafe.map(item => item.id).join(',')}`);
        return null;
      }
      lockRecord.attempts += 1;
      lockRecord.firstStartedAt ??= Date.now();
      try {
        const value = lockRecord.release();
        if (isThenable(value)) {
          lockRecord.state = 'pending';
          lockRecord.pendingReason = 'ASYNC_LOCK_RELEASE';
          return value.then(
            () => { lockRecord.state = 'released'; lockRecord.finishedAt = Date.now(); return lockRecord; },
            (error) => {
              lockRecord.state = 'failed';
              lockRecord.error = normalizeError(error, lockRecord.id, lockRecord.phase);
              lockRecord.finishedAt = Date.now();
              return lockRecord;
            }
          );
        }
        lockRecord.state = 'released';
        lockRecord.finishedAt = Date.now();
      } catch (error) {
        lockRecord.state = 'failed';
        lockRecord.error = normalizeError(error, lockRecord.id, lockRecord.phase);
        lockRecord.finishedAt = Date.now();
      }
      return null;
    };

    if (pendingPromises.length === 0) {
      const asyncLock = finalizeLock();
      const result = snapshot();
      if (isThenable(asyncLock)) {
        const promise = Promise.resolve(asyncLock).then(() => snapshot());
        return { result, promise };
      }
      return { result, promise: null };
    }
    const criticalPending = [...records.values()].some(record =>
      record.id !== 'instance-lock' && record.critical && record.state === 'pending');
    if (!criticalPending) {
      // Non-critical log/observation drains may settle on the next microtask;
      // they do not own the data-directory protection and must not leave a
      // constructed application's lock behind on a synchronous constructor error.
      const asyncLock = finalizeLock();
      const promise = Promise.allSettled(pendingPromises)
        .then(() => isThenable(asyncLock) ? asyncLock : null)
        .then(() => snapshot());
      return { result: snapshot(), promise };
    }
    const promise = Promise.allSettled(pendingPromises)
      .then(() => finalizeLock())
      .then(asyncLock => isThenable(asyncLock) ? asyncLock : null)
      .then(() => snapshot());
    return { result: snapshot(), promise };
  }

  return {
    register, release, step, releasePhase, retain, snapshot, rollbackSync,
    markStopping, markStopped, getState, isAcceptingRegistrations,
    hasUnsafeCritical: criticalUnsafe,
  };
}
