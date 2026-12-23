// Narrow JSONL stdio I/O transport shared by worker/agent protocol clients.
//
// It owns only transport mechanics: one child process handle, incremental
// UTF-8 line framing, bounded line/stderr buffers, stdin backpressure-aware
// writes, ready waiting, and awaited stop/dispose. Protocol semantics
// (request ids, queues, retries, restart policy, JSON-RPC/MCP framing,
// cancellation policy) stay in each protocol client.
import { StringDecoder } from 'node:string_decoder';
import { spawnOwned, ownChild, isOwnedHandle } from './owned-process.js';

export const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_STDERR_TAIL_BYTES = 8192;

export class StdioTransportError extends Error {
  constructor(code, message, details = undefined) {
    super(String(message ?? code));
    this.name = 'StdioTransportError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function unrefTimer(ms, fn) {
  const timer = setTimeout(fn, Math.max(0, Number.isFinite(ms) ? ms : 0));
  timer.unref?.();
  return timer;
}

function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

function normalizeChunk(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk ?? ''), 'utf8');
}

export function createStdioJsonlTransport(options = {}) {
  const maxFrameBytesRaw = options.maxFrameBytes ?? options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const maxFrameBytes = Number.isFinite(maxFrameBytesRaw) && maxFrameBytesRaw > 0
    ? Math.floor(maxFrameBytesRaw) : DEFAULT_MAX_LINE_BYTES;
  const stderrTailBytesRaw = options.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;
  const stderrTailBytes = Number.isFinite(stderrTailBytesRaw) && stderrTailBytesRaw >= 0
    ? Math.floor(stderrTailBytesRaw) : DEFAULT_STDERR_TAIL_BYTES;
  const stderrMaxLinesRaw = options.stderrMaxLines ?? 30;
  const stderrMaxLines = Number.isFinite(stderrMaxLinesRaw) && stderrMaxLinesRaw >= 0
    ? Math.floor(stderrMaxLinesRaw) : 30;
  const captureStderrLines = options.captureStderrLines !== false;
  const onLine = typeof options.onLine === 'function' ? options.onLine : null;
  const onError = typeof options.onError === 'function' ? options.onError : null;
  const onProtocolError = typeof options.onProtocolError === 'function' ? options.onProtocolError : null;
  const onExit = typeof options.onExit === 'function' ? options.onExit : null;
  const onStderr = typeof options.onStderr === 'function' ? options.onStderr : null;
  const onStderrLine = typeof options.onStderrLine === 'function' ? options.onStderrLine : null;
  const listeners = {
    line: new Set(onLine ? [onLine] : []),
    error: new Set(onError ? [onError] : []),
    protocol: new Set(onProtocolError ? [onProtocolError] : []),
    exit: new Set(onExit ? [onExit] : []),
    stderr: new Set(onStderr ? [onStderr] : []),
    'stderr-line': new Set(onStderrLine ? [onStderrLine] : []),
  };

  function dispatch(event, ...args) {
    for (const handler of [...listeners[event]]) {
      try { handler(...args); } catch { /* consumer listeners never break transport */ }
    }
  }

  function eventKey(event) {
    return event === 'protocol-error' ? 'protocol' : event;
  }

  function on(event, handler) {
    const key = eventKey(event);
    if (!listeners[key] || typeof handler !== 'function') return () => {};
    listeners[key].add(handler);
    return () => listeners[key].delete(handler);
  }

  function once(event, handler) {
    if (typeof handler !== 'function') return () => {};
    let remove = () => {};
    const wrapped = (...args) => {
      try { remove(); } finally { handler(...args); }
    };
    remove = on(event, wrapped);
    return remove;
  }

  function notifyError(error, meta = {}) {
    dispatch('error', error, meta);
  }

  function makeProtocolError(message, details) {
    return new StdioTransportError('FRAME_TOO_LARGE', message, { maxFrameBytes, ...(details || {}) });
  }

  // ── Spawn / adopt ownership ────────────────────────────────────────────
  let owned = null;
  let spawnError = null;
  let child = options.child || null;

  function adopt(value) {
    if (!value) throw new StdioTransportError('SPAWN_FAILED', 'spawn returned no child');
    if (isOwnedHandle(value)) return value;
    return ownChild(value);
  }

  try {
    if (child) {
      owned = isOwnedHandle(child) ? child : ownChild(child);
    } else if (typeof options.spawn === 'function') {
      if (options.command !== undefined) {
        const spawnOptions = { shell: false, windowsHide: true, ...(options.spawnOptions || {}) };
        const created = options.spawn(options.command, options.args || [], spawnOptions);
        owned = adopt(created);
      } else {
        owned = adopt(options.spawn());
      }
    } else {
      owned = spawnOwned(options.command, options.args || [], {
        ...(options.spawnOptions || {}),
        ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
      });
    }
    child = owned.child || child;
  } catch (error) {
    spawnError = error instanceof StdioTransportError
      ? error
      : new StdioTransportError('SPAWN_FAILED', String(error?.message ?? error), { cause: error });
    owned = spawnOwned(undefined, [], {
      spawnImpl: () => { throw error; },
    });
    child = null;
  }

  const stdin = child?.stdin || null;
  const stdout = child?.stdout || null;
  const stderr = child?.stderr || null;

  let closed = false;
  let closing = false;
  let failed = false;
  let spawnFailed = false;
  let exitHandled = false;
  let exitInfo = null;
  let protocolError = null;
  let stdinEnded = false;
  let backpressured = false;
  let disposed = false;
  let disposePromise = null;
  let terminationPromise = null;
  let spawnResolve = null;
  const spawnedPromise = new Promise((resolve) => { spawnResolve = resolve; });
  const pendingWrites = new Set();
  let resolveExited = null;
  const exitedPromise = new Promise((resolve) => { resolveExited = resolve; });

  // ── Frame decoding (UTF-8 incremental, bounded) ─────────────────────────
  const stdoutDecoder = new StringDecoder('utf8');
  let stdoutBuffer = '';
  let ignoreStdout = false;

  function failProtocol(error) {
    if (failed || exitHandled) return;
    failed = true;
    closed = true;
    protocolError = error;
    stdoutBuffer = '';
    ignoreStdout = true;
    abortPendingWrites(error);
    notifyError(error, { phase: 'protocol', fatal: true });
    dispatch('protocol', error);
    if (owned) {
      try {
        terminationPromise = Promise.resolve(owned.stop({ timeoutMs: 500, force: true })).catch(() => null);
      } catch { /* ignore */ }
    }
  }

  function emitLine(rawLine) {
    if (failed || closed && exitHandled) return;
    let line = rawLine;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) return;
    dispatch('line', line);
  }

  function onStdoutData(chunk) {
    if (ignoreStdout || failed || exitHandled) return;
    const buf = normalizeChunk(chunk);
    if (!buf.length) return;
    let text;
    try {
      text = stdoutDecoder.write(buf);
    } catch (error) {
      failProtocol(new StdioTransportError('FRAME_DECODE_FAILED', String(error?.message ?? error)));
      return;
    }
    if (!text) return;
    let start = 0;
    while (start <= text.length) {
      const newline = text.indexOf('\n', start);
      const piece = newline < 0 ? text.slice(start) : text.slice(start, newline);
      if (byteLength(stdoutBuffer) + byteLength(piece) > maxFrameBytes) {
        // Do not append or accumulate an oversized frame.
        failProtocol(makeProtocolError('stdio frame exceeds maxLineBytes'));
        return;
      }
      if (newline < 0) {
        stdoutBuffer += piece;
        return;
      }
      const line = stdoutBuffer + piece;
      stdoutBuffer = '';
      if (byteLength(line) > maxFrameBytes) {
        failProtocol(makeProtocolError('stdio frame exceeds maxLineBytes'));
        return;
      }
      emitLine(line);
      if (failed) return;
      start = newline + 1;
      if (start === text.length) return;
    }
  }

  // ── Bounded stderr tail ────────────────────────────────────────────────
  const stderrChunks = [];
  let stderrBufferedBytes = 0;
  let stderrBytes = 0;
  const stderrDecoder = new StringDecoder('utf8');
  let stderrLineBuffer = '';
  const stderrLines = [];

  function pushStderrLine(line) {
    const value = String(line ?? '').trimEnd();
    if (!value) return;
    if (stderrMaxLines <= 0) return;
    const bounded = stderrTailBytes > 0 && byteLength(value) > stderrTailBytes
      ? Buffer.from(value, 'utf8').subarray(-stderrTailBytes).toString('utf8')
      : value;
    stderrLines.push(bounded);
    if (stderrLines.length > stderrMaxLines) stderrLines.splice(0, stderrLines.length - stderrMaxLines);
    dispatch('stderr-line', bounded);
  }

  function onStderrData(chunk) {
    if (disposed) return;
    const buf = normalizeChunk(chunk);
    if (!buf.length) return;
    stderrBytes += buf.length;
    if (stderrTailBytes > 0) {
      if (buf.length >= stderrTailBytes) {
        const tail = Buffer.from(buf.subarray(buf.length - stderrTailBytes));
        stderrChunks.length = 0;
        stderrChunks.push(tail);
        stderrBufferedBytes = tail.length;
      } else {
        stderrChunks.push(Buffer.from(buf));
        stderrBufferedBytes += buf.length;
        while (stderrBufferedBytes > stderrTailBytes && stderrChunks.length > 0) {
          const first = stderrChunks[0];
          const excess = stderrBufferedBytes - stderrTailBytes;
          if (first.length <= excess) {
            stderrChunks.shift();
            stderrBufferedBytes -= first.length;
          } else {
            stderrChunks[0] = first.subarray(excess);
            stderrBufferedBytes -= excess;
          }
        }
      }
    }
    if (captureStderrLines && stderrMaxLines > 0) {
      const text = stderrDecoder.write(buf);
      if (text) {
        stderrLineBuffer += text;
        let newline;
        while ((newline = stderrLineBuffer.indexOf('\n')) >= 0) {
          const line = stderrLineBuffer.slice(0, newline);
          stderrLineBuffer = stderrLineBuffer.slice(newline + 1);
          pushStderrLine(line);
        }
        if (stderrTailBytes > 0 && byteLength(stderrLineBuffer) > stderrTailBytes) {
          stderrLineBuffer = Buffer.from(stderrLineBuffer, 'utf8')
            .subarray(-stderrTailBytes).toString('utf8');
        }
      }
    }
    dispatch('stderr', buf.length);
  }

  function stderrText() {
    return Buffer.concat(stderrChunks, stderrBufferedBytes).toString('utf8');
  }

  function stderrTail(maxChars = stderrTailBytes) {
    const text = stderrText();
    const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : text.length;
    return text.length > limit ? text.slice(text.length - limit) : text;
  }

  function stderrTailLines(maxLines = stderrMaxLines) {
    const limit = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : stderrLines.length;
    return stderrLines.slice(-limit);
  }

  function clearStderr() {
    stderrChunks.length = 0;
    stderrBufferedBytes = 0;
    stderrBytes = 0;
    stderrLines.length = 0;
    stderrLineBuffer = '';
  }

  // ── stdin writes with backpressure awareness ───────────────────────────
  function stdinWritable() {
    return Boolean(!closed && !failed && !stdinEnded && stdin && !stdin.destroyed
      && stdin.writable !== false && !stdin.writableEnded);
  }

  function wrapWriteError(error, code = 'STDIO_WRITE_FAILED') {
    if (error instanceof StdioTransportError) return error;
    return new StdioTransportError(code, String(error?.message ?? error), { cause: error });
  }

  function abortPendingWrites(error) {
    for (const abort of [...pendingWrites]) {
      try { abort(error); } catch { /* ignore */ }
    }
  }

  function onDrain() {
    backpressured = false;
  }

  function writeLineSync(line) {
    if (!stdinWritable()) {
      throw new StdioTransportError('STDIO_CLOSED', 'stdio stdin is not writable');
    }
    const payload = `${String(line)}${String(line).endsWith('\n') ? '' : '\n'}`;
    try {
      const ok = stdin.write(payload, 'utf8');
      if (ok === false) backpressured = true;
      return ok !== false;
    } catch (error) {
      const wrapped = wrapWriteError(error);
      notifyError(wrapped, { phase: 'stdin' });
      throw wrapped;
    }
  }

  function writeLine(line, { timeoutMs = 10000, signal = null } = {}) {
    if (signal?.aborted) {
      return Promise.reject(new StdioTransportError('WRITE_ABORTED', 'write aborted'));
    }
    if (!stdinWritable()) {
      return Promise.reject(new StdioTransportError('STDIO_CLOSED', 'stdio stdin is not writable'));
    }
    const payload = `${String(line)}${String(line).endsWith('\n') ? '' : '\n'}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      let cbDone = false;
      let needsDrain = false;
      let drainDone = true;
      let waitDrain = null;
      let waitError = null;
      let waitClose = null;
      let abortHandler = null;
      let timer = null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (waitDrain && typeof stdin.off === 'function') stdin.off('drain', waitDrain);
        if (waitError && typeof stdin.off === 'function') stdin.off('error', waitError);
        if (waitClose && typeof stdin.off === 'function') stdin.off('close', waitClose);
        if (signal && abortHandler) { try { signal.removeEventListener('abort', abortHandler); } catch { /* ignore */ } }
        pendingWrites.delete(abortWrite);
      };
      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error instanceof StdioTransportError ? error : wrapWriteError(error));
        else resolve();
      };
      const abortWrite = (error) => finish(error || new StdioTransportError('STDIO_CLOSED', 'stdio closed'));
      const maybeFinish = () => {
        if (cbDone && drainDone) finish(null);
      };
      pendingWrites.add(abortWrite);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => finish(new StdioTransportError('WRITE_TIMEOUT', 'stdin write timed out', { timeoutMs })), timeoutMs);
      }
      if (signal) {
        abortHandler = () => finish(new StdioTransportError('WRITE_ABORTED', 'write aborted'));
        signal.addEventListener('abort', abortHandler, { once: true });
      }
      waitError = (error) => finish(error);
      waitClose = () => finish(new StdioTransportError('STDIO_CLOSED', 'stdin closed before write completed'));
      if (typeof stdin.once === 'function') {
        stdin.once('error', waitError);
        stdin.once('close', waitClose);
      }
      let ok;
      try {
        ok = stdin.write(payload, 'utf8', (error) => {
          if (settled) return;
          if (error) { finish(error); return; }
          cbDone = true;
          maybeFinish();
        });
      } catch (error) {
        finish(error);
        return;
      }
      if (ok === false) {
        needsDrain = true;
        drainDone = false;
        backpressured = true;
        waitDrain = () => { if (settled) return; drainDone = true; maybeFinish(); };
        if (typeof stdin.once === 'function') stdin.once('drain', waitDrain);
      }
    });
  }

  function closeStdin() {
    if (!stdin) { stdinEnded = true; return; }
    if (stdinEnded) return;
    stdinEnded = true;
    try { stdin.end?.(); } catch { /* ignore */ }
  }

  // ── Ready wait helper ──────────────────────────────────────────────────
  function readyRejection(error) {
    if (error instanceof StdioTransportError) return error;
    return new StdioTransportError('SPAWN_FAILED', String(error?.message ?? error ?? 'process failed to start'), {
      cause: error || null,
      errorCode: error?.code ?? null,
    });
  }

  function waitForReady({ timeoutMs = 15000, predicate = null, signal = null } = {}) {
    if (spawnFailed || failed) {
      return Promise.reject(readyRejection(protocolError || spawnError || new StdioTransportError('SPAWN_FAILED', 'process failed to start')));
    }
    if (exitHandled) {
      return Promise.reject(new StdioTransportError('PROCESS_EXITED', 'process exited before ready', exitInfo));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let removeLine = null;
      let removeExit = null;
      let removeError = null;
      let abortHandler = null;
      const finish = (error, value) => {
        if (error) error = readyRejection(error);
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { removeLine?.(); } catch { /* ignore */ }
        try { removeExit?.(); } catch { /* ignore */ }
        try { removeError?.(); } catch { /* ignore */ }
        if (signal && abortHandler) { try { signal.removeEventListener('abort', abortHandler); } catch { /* ignore */ } }
        if (error) reject(error); else resolve(value);
      };
      if (signal?.aborted) {
        finish(new StdioTransportError('READY_ABORTED', 'ready wait aborted'));
        return;
      }
      if (signal) {
        abortHandler = () => finish(new StdioTransportError('READY_ABORTED', 'ready wait aborted'));
        signal.addEventListener('abort', abortHandler, { once: true });
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => finish(new StdioTransportError('READY_TIMEOUT', 'process did not become ready', { timeoutMs })), timeoutMs);
      }
      removeLine = on('line', (line) => {
        let ready = false;
        try { ready = predicate ? predicate(line) : true; }
        catch (error) { finish(error); return; }
        if (ready) finish(null, line);
      });
      removeExit = on('exit', (info) => {
        finish(new StdioTransportError('PROCESS_EXITED', 'process exited before ready', info));
      });
      removeError = on('error', (error, meta) => {
        if (meta?.fatal) finish(error);
      });
    });
  }

  // ── Exit / stream error handling ───────────────────────────────────────
  function finishExit(info = {}) {
    if (exitHandled) return;
    exitHandled = true;
    closed = true;
    const normalized = {
      code: info.code ?? null,
      signal: info.signal ?? null,
      at: info.at ?? Date.now(),
      expected: info.expected === true,
      natural: info.natural === true,
      forced: info.forced === true,
      spawnFailed: info.spawnFailed === true || spawnFailed,
      error: info.error || null,
      ownerToken: info.ownerToken ?? owned?.ownerToken ?? null,
      pid: info.pid ?? owned?.pid ?? child?.pid ?? null,
    };
    exitInfo = Object.freeze(normalized);
    const error = normalized.spawnFailed ? (normalized.error || spawnError) : normalized.error;
    if (normalized.spawnFailed && error && protocolError !== error) {
      notifyError(error, { phase: 'spawn', fatal: true });
    }
    if (!disposed) abortPendingWrites(new StdioTransportError('STDIO_CLOSED', 'process exited'));
    spawnResolve?.({
      ok: !normalized.spawnFailed,
      error: normalized.spawnFailed ? error : null,
      pid: normalized.pid,
      ownerToken: normalized.ownerToken,
    });
    resolveExited?.(normalized);
    dispatch('exit', normalized);
  }

  function finishSpawnFailure(error) {
    if (spawnFailed) return;
    spawnFailed = true;
    spawnError = error || spawnError || new StdioTransportError('SPAWN_FAILED', 'spawn failed');
    closed = true;
    if (!spawnResolve) {
      // finishExit will resolve spawn wait and notify error exactly once.
    }
    finishExit({
      code: null,
      signal: null,
      spawnFailed: true,
      error: spawnError,
      natural: false,
      at: Date.now(),
    });
    spawnResolve?.({ ok: false, error: spawnError, pid: null, ownerToken: owned?.ownerToken ?? null });
  }

  // ── Listener registration / cleanup ────────────────────────────────────
  const attached = [];
  function listen(emitter, event, handler) {
    if (!emitter || typeof emitter.on !== 'function') return;
    emitter.on(event, handler);
    attached.push([emitter, event, handler]);
  }

  let handleExitSync = null;
  if (child) {
    handleExitSync = (code, signal) => {
      finishExit(owned?.exitInfo || { code: code ?? null, signal: signal ?? null, at: Date.now() });
    };
    listen(child, 'exit', handleExitSync);
  }
  if (stdout) {
    listen(stdout, 'data', onStdoutData);
    listen(stdout, 'error', (error) => notifyError(wrapWriteError(error, 'STDIO_STREAM_ERROR'), { phase: 'stdout' }));
  }
  if (stderr) {
    listen(stderr, 'data', onStderrData);
    listen(stderr, 'error', (error) => notifyError(wrapWriteError(error, 'STDIO_STREAM_ERROR'), { phase: 'stderr' }));
  }
  if (stdin) {
    listen(stdin, 'drain', onDrain);
    listen(stdin, 'error', (error) => notifyError(wrapWriteError(error, 'STDIO_STREAM_ERROR'), { phase: 'stdin' }));
  }

  owned?.whenSpawned?.().then((info) => {
    if (!info?.ok) {
      finishSpawnFailure(info?.error || spawnError || new StdioTransportError('SPAWN_FAILED', 'spawn failed'));
    } else if (!spawnFailed) {
      // Ensure spawn waiters see success even if no exit event arrives.
      if (owned?.spawnError) finishSpawnFailure(owned.spawnError);
      else spawnResolve?.({ ok: true, error: null, pid: info.pid ?? owned?.pid ?? null, ownerToken: owned?.ownerToken ?? null });
    }
  }, (error) => finishSpawnFailure(error));
  owned?.exited?.then((info) => finishExit(info), () => finishExit({ spawnFailed: true, error: spawnError }));

  function cleanupListeners() {
    for (const [emitter, event, handler] of attached.splice(0)) {
      try { emitter.removeListener?.(event, handler); } catch { /* ignore */ }
    }
  }

  function destroyStreams() {
    for (const stream of [stdin, stdout, stderr]) {
      try { if (stream && !stream.destroyed && typeof stream.destroy === 'function') stream.destroy(); } catch { /* ignore */ }
    }
  }

  function mapStopResult(result) {
    if (!result) {
      return {
        ok: Boolean(exitHandled), exited: Boolean(exitHandled), processExited: Boolean(exitHandled),
        forced: false, pending: !exitHandled, timedOut: !exitHandled,
        code: exitInfo?.code ?? null, signal: exitInfo?.signal ?? null, pid: owned?.pid ?? child?.pid ?? null,
      };
    }
    return {
      ...result,
      exited: Boolean(result.exited ?? exitHandled),
      processExited: Boolean(result.exited ?? exitHandled),
      forced: Boolean(result.forced ?? result.forceKilled ?? false),
      pending: Boolean(result.pending ?? !(result.exited ?? exitHandled)),
      timedOut: Boolean(result.timedOut ?? result.pending ?? false),
    };
  }

  function stop(stopOptions = {}) {
    closing = true;
    if (terminationPromise) {
      return terminationPromise.then(() => owned?.stop?.(stopOptions) || null).then(mapStopResult);
    }
    if (owned) {
      if (exitHandled) {
        return Promise.resolve(mapStopResult({
          ok: true, exited: true, alreadyExited: true, forced: false, pending: false, timedOut: false,
          code: exitInfo?.code ?? null, signal: exitInfo?.signal ?? null, pid: exitInfo?.pid ?? null,
        }));
      }
      return Promise.resolve(owned.stop(stopOptions)).then(mapStopResult);
    }
    return Promise.resolve(mapStopResult(null));
  }

  function dispose(disposeOptions = {}) {
    if (disposePromise) return disposePromise;
    disposed = true;
    closing = true;
    closed = true;
    disposePromise = (async () => {
      let result = null;
      if (owned) {
        result = await owned.dispose(disposeOptions);
      } else if (exitHandled) {
        result = { ok: true, exited: true, alreadyExited: true };
      }
      cleanupListeners();
      abortPendingWrites(new StdioTransportError('STDIO_CLOSED', 'transport disposed'));
      if (exitHandled || failed || spawnFailed) {
        destroyStreams();
        if (owned?.exitInfo) finishExit(owned.exitInfo);
      }
      return mapStopResult(result);
    })();
    return disposePromise;
  }

  const transport = {
    owned,
    child,
    pid: owned?.pid ?? child?.pid ?? null,
    ownerToken: owned?.ownerToken ?? null,
    get spawnError() { return spawnError; },
    get spawnFailed() { return spawnFailed; },
    get protocolError() { return protocolError; },
    get closed() { return closed || exitHandled || failed; },
    get closing() { return closing; },
    get exited() { return exitHandled; },
    get exitInfo() { return exitInfo; },
    get exitCode() { return exitInfo?.code ?? (exitHandled ? null : (child?.exitCode ?? null)); },
    get signalCode() { return exitInfo?.signal ?? (exitHandled ? null : (child?.signalCode ?? null)); },
    get killed() { return Boolean(owned?.killed || child?.killed); },
    get alive() { return Boolean(!exitHandled && !failed && owned ? owned.alive : false); },
    get writable() { return stdinWritable(); },
    get stdinEnded() { return stdinEnded; },
    get backpressured() { return backpressured; },
    get stderrBytes() { return stderrBytes; },
    get stdoutBufferBytes() { return byteLength(stdoutBuffer); },
    whenSpawned: () => spawnedPromise,
    spawned: spawnedPromise,
    exitedPromise,
    waitForExit: (timeoutMs) => (exitHandled
      ? Promise.resolve(true)
      : new Promise((resolve) => {
        let settled = false;
        const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
        const timer = unrefTimer(timeoutMs, () => finish(false));
        exitedPromise.then(() => finish(true), () => finish(true));
      })),
    on,
    once,
    writeLine,
    writeLineSync,
    closeStdin,
    waitForReady,
    stderrTail,
    stderrText,
    stderrTailLines,
    clearStderr,
    stop,
    close: dispose,
    dispose,
    cleanup: () => { cleanupListeners(); },
  };
  return transport;
}
