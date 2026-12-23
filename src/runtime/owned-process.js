// Narrow process ownership authority.
//
// One spawnOwned() call creates one child process and one ownership token. The
// returned handle can only terminate that exact child/process tree; there is no
// API to stop or signal an arbitrary PID. Stale/late exit events are recorded
// exactly once, stop() is idempotent, and callers get an explicit awaited
// result (exited / pending timeout) instead of fire-and-forget kills.
import { spawn as nodeSpawn, ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export const DEFAULT_STOP_TIMEOUT_MS = 2000;
const DEFAULT_FORCE_WAIT_MS = 2000;
const DEFAULT_TASKKILL_TIMEOUT_MS = 5000;

function unrefTimer(ms, fn) {
  const timer = setTimeout(fn, Math.max(0, Number.isFinite(ms) ? ms : 0));
  timer.unref?.();
  return timer;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function waitForTaskkill(pid, timeoutMs) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) {
      resolve({ ok: false, skipped: true });
      return;
    }
    let settled = false;
    let killer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, timeout: true }), timeoutMs);
    timer.unref?.();
    try {
      killer = nodeSpawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch (error) {
      finish({ ok: false, error });
      return;
    }
    killer.once('error', (error) => finish({ ok: false, error }));
    killer.once('close', (code, signal) => finish({ ok: code === 0, code, signal }));
  });
}

function createOwnedHandle(rawChild, { ownerToken, spawnError = null, assumedSpawned = false } = {}) {
  const token = ownerToken || randomUUID();
  const child = rawChild || null;
  const realChild = Boolean(child && (child instanceof ChildProcess || typeof child.spawnfile === 'string'));
  let pid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null;
  let exitedFlag = false;
  let exitInfo = null;
  let spawnSettled = false;
  let spawnErrorValue = spawnError || null;
  let lastError = spawnError || null;
  let killRequested = false;
  let forcedRequested = false;
  let disposed = false;
  let disposePromise = null;
  let stopInFlight = null;
  let stopSeq = 0;
  let lastStopResult = null;
  let spawnResolve = null;
  const spawned = new Promise((resolve) => { spawnResolve = resolve; });
  let exitResolve = null;
  const exited = new Promise((resolve) => { exitResolve = resolve; });
  const listeners = [];

  function addListener(emitter, event, handler) {
    if (!emitter || typeof emitter.on !== 'function') return;
    emitter.on(event, handler);
    listeners.push([emitter, event, handler]);
  }

  function settleSpawn(value) {
    if (spawnSettled) return;
    spawnSettled = true;
    spawnResolve?.(Object.freeze({ ...value, ownerToken: token }));
  }

  function settleExit(info) {
    if (exitedFlag) return;
    exitedFlag = true;
    exitInfo = Object.freeze({
      ownerToken: token,
      pid,
      ...info,
    });
    // A child can exit before Node emits 'spawn' on exotic failures; never
    // leave the spawn wait hanging.
    if (!spawnSettled) {
      settleSpawn({ ok: false, error: exitInfo.error || new Error('process exited before spawn'), pid });
    }
    exitResolve?.(exitInfo);
  }

  function snapshotResult(extra = {}) {
    return {
      ownerToken: token,
      pid,
      exited: exitedFlag,
      spawnFailed: Boolean(exitInfo?.spawnFailed || (exitedFlag && spawnErrorValue && !child)),
      code: exitInfo?.code ?? null,
      signal: exitInfo?.signal ?? null,
      exitInfo,
      ...extra,
    };
  }

  function recordSpawnError(error) {
    lastError = error || null;
    spawnErrorValue = error || null;
    if (!spawnSettled) settleSpawn({ ok: false, error: lastError, pid });
  }

  function waitExit(timeoutMs) {
    if (exitedFlag) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0));
      exited.then(() => finish(true), () => finish(true));
    });
  }

  async function forceTerminate(timeoutMs) {
    // Ownership guard: the only target is this handle's own child, and only
    // while it is still alive. Never accept an external PID.
    if (exitedFlag || !child) return false;
    const ownPid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : pid;
    pid = ownPid || pid;
    if (!realChild || !Number.isInteger(ownPid) || ownPid <= 0) {
      // Injected/fake child handle: only its own kill method is used and no
      // external PID lookup/signal is attempted.
      killRequested = true;
      forcedRequested = true;
      try { child.kill?.('SIGKILL'); } catch { /* best effort on our own child */ }
      if (exitedFlag) return true;
      const waitMs = Number.isInteger(ownPid) && ownPid > 0
        ? Math.min(Math.max(timeoutMs, 250), 500)
        : Math.min(10, Math.max(0, timeoutMs));
      const quick = await waitExit(waitMs);
      return quick;
    }
    const alive = child.exitCode == null && child.signalCode == null && isPidAlive(ownPid);
    if (!alive) {
      // The kernel says this owned PID is already gone; wait briefly for the
      // exit event instead of sending a signal to a possibly reused PID.
      const gone = await waitExit(Math.min(250, Math.max(10, timeoutMs)));
      return exitedFlag || gone;
    }
    killRequested = true;
    forcedRequested = true;
    if (process.platform === 'win32') {
      // Only this owned live PID/tree: taskkill is verified alive immediately
      // before launch and never targets a historical/diagnostic lastPid.
      if (isPidAlive(ownPid) && child.exitCode == null && child.signalCode == null) {
        const taskkill = await waitForTaskkill(ownPid, Math.max(timeoutMs, DEFAULT_TASKKILL_TIMEOUT_MS));
        if (taskkill.error) lastError = taskkill.error;
      }
    } else if (isPidAlive(ownPid) && child.exitCode == null && child.signalCode == null) {
      try { child.kill?.('SIGKILL'); } catch { /* best effort on our own child */ }
    }
    let done = await waitExit(timeoutMs);
    if (!done && !exitedFlag && process.platform !== 'win32'
      && isPidAlive(ownPid) && child.exitCode == null && child.signalCode == null) {
      try { child.kill?.('SIGKILL'); } catch { /* best effort */ }
      done = await waitExit(Math.min(500, Math.max(50, timeoutMs)));
    }
    return done;
  }

  async function gracefulTerminate(timeoutMs) {
    if (exitedFlag || !child) return true;
    killRequested = true;
    try {
      // On Windows ChildProcess.kill() terminates this owned child only;
      // taskkill tree termination is reserved for explicit force requests.
      child.kill?.('SIGTERM');
    } catch (error) {
      lastError = error || lastError;
    }
    return waitExit(timeoutMs);
  }

  async function performStop(options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(0, options.timeoutMs)
      : DEFAULT_STOP_TIMEOUT_MS;
    const force = options.force === true;
    const seq = ++stopSeq;
    if (!child) {
      const result = snapshotResult({
        ok: Boolean(exitedFlag) && !spawnErrorValue,
        alreadyExited: true,
        forced: false,
        pending: false,
        timedOut: false,
        spawnFailed: Boolean(spawnErrorValue),
        error: spawnErrorValue || null,
      });
      lastStopResult = result;
      return result;
    }
    if (exitedFlag) {
      const spawnFailed = exitInfo?.spawnFailed === true;
      const result = snapshotResult({
        ok: !spawnFailed,
        alreadyExited: true,
        forced: false,
        pending: false,
        timedOut: false,
        natural: exitInfo?.natural !== false,
        spawnFailed,
        error: spawnFailed ? (exitInfo?.error || spawnErrorValue || null) : null,
      });
      lastStopResult = result;
      return result;
    }
    let done;
    if (force) {
      done = await forceTerminate(timeoutMs || DEFAULT_FORCE_WAIT_MS);
    } else {
      done = await gracefulTerminate(timeoutMs);
    }
    const result = snapshotResult({
      ok: done,
      alreadyExited: false,
      forced: Boolean(force && forcedRequested),
      pending: !done,
      timedOut: !done,
      natural: false,
    });
    if (seq === stopSeq || !lastStopResult) lastStopResult = result;
    return result;
  }

  function stop(options = {}) {
    if (disposePromise) {
      return disposePromise.then(() => snapshotResult({
        ok: exitedFlag,
        alreadyExited: exitedFlag,
        forced: Boolean(forcedRequested),
        pending: !exitedFlag,
        timedOut: !exitedFlag,
        disposed: true,
      }));
    }
    if (exitedFlag || !child) return performStop(options);
    if (stopInFlight) return stopInFlight;
    const operation = performStop(options).finally(() => {
      if (stopInFlight === operation) stopInFlight = null;
    });
    stopInFlight = operation;
    return operation;
  }

  function dispose(options = {}) {
    if (disposePromise) return disposePromise;
    disposed = true;
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(0, options.timeoutMs)
      : DEFAULT_FORCE_WAIT_MS;
    const force = options.force !== false;
    disposePromise = (async () => {
      let result;
      if (!exitedFlag && child) {
        if (force) {
          // Force dispose must not queue behind an existing graceful stop wait:
          // escalate immediately (stdin EOF/graceful may have been ignored) so
          // the owned child is killed within this dispose budget.
          result = await performStop({ timeoutMs, force: true });
        } else {
          result = await (stopInFlight || stop({ timeoutMs, force: false }));
          if (!result.exited) result = await stop({ timeoutMs, force: true });
        }
      } else {
        result = await performStop({ timeoutMs, force: false });
      }
      for (const [emitter, event, handler] of listeners.splice(0)) {
        try { emitter.removeListener?.(event, handler); } catch { /* ignore */ }
      }
      if (exitedFlag) {
        for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
          try { if (stream && !stream.destroyed) stream.destroy?.(); } catch { /* ignore */ }
        }
      }
      return result;
    })();
    return disposePromise;
  }

  if (child) {
    addListener(child, 'spawn', () => {
      if (Number.isInteger(child.pid) && child.pid > 0) pid = child.pid;
      settleSpawn({ ok: true, pid });
    });
    addListener(child, 'error', (error) => {
      lastError = error || lastError;
      // A real ChildProcess emits 'error' instead of 'spawn' when the
      // executable cannot be created. Fake/injected emitters have no
      // spawnfile and are treated as already started.
      if (realChild && !spawnSettled) {
        spawnErrorValue = error || spawnErrorValue;
        settleSpawn({ ok: false, error: spawnErrorValue, pid });
        settleExit({
          code: null,
          signal: null,
          error: spawnErrorValue,
          spawnFailed: true,
          natural: false,
          at: Date.now(),
        });
      }
    });
    addListener(child, 'exit', (code, signal) => {
      const expected = killRequested;
      settleExit({
        code: code ?? null,
        signal: signal ?? null,
        error: null,
        spawnFailed: false,
        expected,
        natural: !expected,
        forced: Boolean(forcedRequested),
        at: Date.now(),
      });
      if (!spawnSettled) settleSpawn({ ok: true, pid });
    });
    if (assumedSpawned || !realChild
      || (Number.isInteger(child.pid) && child.pid > 0 && child.exitCode === null && child.signalCode === null)) {
      if (Number.isInteger(child.pid) && child.pid > 0) pid = child.pid;
      settleSpawn({ ok: true, pid });
    }
  } else if (spawnError) {
    settleSpawn({ ok: false, error: spawnError, pid: null });
    settleExit({
      code: null,
      signal: null,
      error: spawnError,
      spawnFailed: true,
      natural: false,
      at: Date.now(),
    });
  }

  const handle = {
    ownerToken: token,
    child,
    spawned,
    whenSpawned: () => spawned,
    exited,
    get pid() { return pid ?? (Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null); },
    get alive() { return !exitedFlag && !disposed && Boolean(child); },
    get exitedFlag() { return exitedFlag; },
    get exitInfo() { return exitInfo; },
    get exitCode() { return exitInfo ? (exitInfo.code ?? null) : (child?.exitCode ?? null); },
    get signalCode() { return exitInfo ? (exitInfo.signal ?? null) : (child?.signalCode ?? null); },
    get killed() { return Boolean(killRequested || child?.killed); },
    get forced() { return forcedRequested; },
    get spawnError() { return spawnErrorValue; },
    get lastError() { return lastError; },
    get disposed() { return disposed; },
    get lastStopResult() { return lastStopResult; },
    get lastStopSeq() { return stopSeq; },
    stop,
    dispose,
    waitForExit: waitExit,
  };
  return handle;
}

/**
 * Adopt a ChildProcess-like object created by an injected spawn wrapper. Only
 * the handle created here can stop that exact child.
 */
export function ownChild(child, options = {}) {
  return createOwnedHandle(child, {
    ownerToken: options.ownerToken,
    spawnError: options.spawnError || null,
    assumedSpawned: options.assumedSpawned === true,
  });
}

/**
 * Spawn one child process and return a narrow ownership handle.
 * Defaults: shell=false, windowsHide=true. An internal spawnImpl option (used
 * only by tests/consumers with a wrapped spawn) is never forwarded to Node.
 */
export function spawnOwned(command, args = [], options = {}) {
  const {
    spawnImpl = nodeSpawn,
    ownerToken,
    ...rawOptions
  } = options || {};
  const finalOptions = {
    shell: false,
    windowsHide: true,
    ...rawOptions,
  };
  if (typeof finalOptions.shell !== 'boolean') finalOptions.shell = false;
  if (typeof finalOptions.windowsHide !== 'boolean') finalOptions.windowsHide = true;
  let child = null;
  let syncError = null;
  try {
    child = (typeof spawnImpl === 'function' ? spawnImpl : nodeSpawn)(command, Array.isArray(args) ? args : [], finalOptions);
    if (!child || typeof child.on !== 'function') {
      throw new Error('spawn did not return a ChildProcess-like object');
    }
  } catch (error) {
    syncError = error || new Error('spawn failed');
    child = null;
  }
  return createOwnedHandle(child, { ownerToken, spawnError: syncError });
}

export function isOwnedHandle(value) {
  return Boolean(value && typeof value === 'object'
    && typeof value.ownerToken === 'string'
    && typeof value.stop === 'function'
    && typeof value.dispose === 'function'
    && value.exited && typeof value.exited.then === 'function');
}
