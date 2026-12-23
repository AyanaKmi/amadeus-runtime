import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EmbeddingError, ERROR_CODES, fromErrorPayload, toErrorPayload } from './errors.js';

// In the repository/application the shared runtime transport is authoritative.
// The packed standalone @amadeus/embedding tarball cannot reach files outside
// its package root, so load it dynamically and fail closed only if a detached
// consumer actually tries to spawn a worker without that runtime present.
let sharedTransportFactory = null;
try {
  ({ createStdioJsonlTransport: sharedTransportFactory } = await import('../../runtime/stdio-transport.js'));
} catch {
  sharedTransportFactory = null;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WORKER_SCRIPT = path.join(HERE, 'worker.js');
const WORKER_MAX_LINE_BYTES = 4 * 1024 * 1024;
const WORKER_STDERR_TAIL_BYTES = 8192;
const WORKER_STDERR_MAX_LINES = 30;

export const CLIENT_DEFAULTS = Object.freeze({
  workerScript: DEFAULT_WORKER_SCRIPT,
  nodePath: process.execPath,
  workerArgs: [],
  env: {},
  appRoot: undefined,
  runtimeDir: undefined,
  modelCacheDir: undefined,
  modelDir: undefined,
  modelId: 'Xenova/multilingual-e5-small',
  dtype: 'q8',
  maxTokens: undefined,
  threadCount: null,
  batchSize: 16,
  maxQueue: 32,
  maxInputChars: 100000,
  idleUnloadMs: 30000,
  idleUnloadAction: 'exit',
  queryPrefix: 'query: ',
  documentPrefix: 'passage: ',
  requestTimeoutMs: 30000,
  initTimeoutMs: 60000,
  gracefulShutdownTimeoutMs: 3000,
  vectorType: 'float32',
  autoRestart: true,
  workerConfig: {},
});

function validateInputText(text, field, maxInputChars) {
  if (typeof text !== 'string') {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, `${field} must be a string`);
  }
  if (text.trim().length === 0) {
    throw new EmbeddingError(ERROR_CODES.EMPTY_INPUT, `${field} must not be empty`);
  }
  if (text.length > maxInputChars) {
    throw new EmbeddingError(
      ERROR_CODES.INPUT_TOO_LONG,
      `${field} length ${text.length} exceeds maxInputChars ${maxInputChars}`,
      { maxInputChars, length: text.length },
    );
  }
}

function convertVector(vector, expectedDimensions, vectorType) {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new EmbeddingError(ERROR_CODES.MODEL_OUTPUT_INVALID, 'worker returned an empty or invalid vector');
  }
  if (expectedDimensions && vector.length !== expectedDimensions) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_OUTPUT_INVALID,
      `worker vector dimension ${vector.length} does not match expected ${expectedDimensions}`,
    );
  }
  for (let i = 0; i < vector.length; i += 1) {
    if (typeof vector[i] !== 'number' || !Number.isFinite(vector[i])) {
      throw new EmbeddingError(ERROR_CODES.MODEL_OUTPUT_INVALID, `worker vector contains non-finite value at ${i}`);
    }
  }
  return vectorType === 'array' ? Array.from(vector) : Float32Array.from(vector);
}

export function createWorkerClient(options = {}) {
  const documentPrefix = options.documentPrefix ?? options.passagePrefix;
  const opts = { ...CLIENT_DEFAULTS };
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && key !== 'passagePrefix') opts[key] = value;
  }
  if (documentPrefix !== undefined) opts.documentPrefix = documentPrefix;
  if (!Array.isArray(opts.workerArgs)) opts.workerArgs = [];
  if (!opts.env || typeof opts.env !== 'object') opts.env = {};
  if (!opts.workerConfig || typeof opts.workerConfig !== 'object') opts.workerConfig = {};
  if (opts.vectorType !== 'float32' && opts.vectorType !== 'array') {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'vectorType must be "float32" or "array"');
  }
  if (!Number.isInteger(opts.batchSize) || opts.batchSize < 1) {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'batchSize must be a positive integer');
  }
  if (!Number.isInteger(opts.maxQueue) || opts.maxQueue < 1) {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'maxQueue must be a positive integer');
  }
  if (!Number.isInteger(opts.maxInputChars) || opts.maxInputChars < 1) {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'maxInputChars must be a positive integer');
  }
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};

  let disposed = false;
  let disposePromise = null;
  let child = null;
  let childPid = null;
  let spawnPromise = null;
  let initPromise = null;
  let nextId = 1;
  let expectedExit = false;
  let lastEvent = null;
  let lastExit = null;
  let lastCrash = null;
  let lastWorkerError = null;
  let lastWorkerStatus = null;
  let lastStderrLines = [];
  let expectedDimensions = null;
  let spawnCount = 0;
  let inflightCount = 0;
  let modelLoaded = false;
  let blockedAfterCrash = false;
  const pending = new Map();

  function buildWorkerConfig() {
    return {
      dtype: opts.dtype,
      modelId: opts.modelId,
      modelDir: opts.modelDir,
      modelCacheDir: opts.modelCacheDir,
      appRoot: opts.appRoot,
      runtimeDir: opts.runtimeDir,
      maxTokens: opts.maxTokens,
      threadCount: opts.threadCount,
      batchSize: opts.batchSize,
      maxQueue: opts.maxQueue,
      maxInputChars: opts.maxInputChars,
      idleUnloadMs: opts.idleUnloadMs,
      idleUnloadAction: opts.idleUnloadAction,
      queryPrefix: opts.queryPrefix,
      documentPrefix: opts.documentPrefix,
      ...opts.workerConfig,
    };
  }

  function writeRaw(proc, message) {
    if (!proc || !proc.writable) {
      throw new EmbeddingError(ERROR_CODES.WORKER_CRASHED, 'worker stdin is not writable');
    }
    try {
      proc.writeLineSync(JSON.stringify(message));
    } catch (error) {
      if (error instanceof EmbeddingError) throw error;
      throw new EmbeddingError(ERROR_CODES.WORKER_CRASHED, 'worker stdin is not writable');
    }
  }

  function buildPendingError(baseCode, message, details) {
    if (disposed) {
      return new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed', details);
    }
    return new EmbeddingError(baseCode, message, details);
  }

  function rejectAllPending(error) {
    for (const entry of [...pending.values()]) entry.fail(error);
  }

  function handleLine(proc, line) {
    if (child !== proc) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      lastWorkerError = { code: ERROR_CODES.WORKER_PROTOCOL_ERROR, message: 'worker wrote non-JSON output' };
      try {
        proc.stop({ timeoutMs: 100, force: true }).catch(() => {});
      } catch {
        // ignore
      }
      return;
    }
    if (message?.type === 'event') {
      lastEvent = { event: message.event, data: message.data ?? null, at: Date.now() };
      if (message.event === 'idleExit') {
        expectedExit = true;
        modelLoaded = false;
      } else if (message.event === 'modelUnloaded') {
        modelLoaded = false;
      }
      try {
        onEvent({ type: 'worker-event', event: message.event, data: message.data ?? null });
      } catch {
        // listener errors must not break the protocol loop
      }
      return;
    }
    if (message?.type !== 'response') {
      lastWorkerError = { code: ERROR_CODES.WORKER_PROTOCOL_ERROR, message: 'unexpected worker message type' };
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return; // late response after cancel/timeout/crash
    if (message.ok) entry.succeed(message.result);
    else entry.fail(fromErrorPayload(message.error));
  }

  function recentStderrLines(proc) {
    try { return proc?.stderrTailLines?.(5) ?? lastStderrLines.slice(-5); }
    catch { return lastStderrLines.slice(-5); }
  }

  function handleExit(proc, code, signal) {
    const stderrTail = recentStderrLines(proc);
    if (child === proc) {
      lastStderrLines = stderrTail;
      child = null;
      childPid = null;
      initPromise = null;
      modelLoaded = false;
    }
    const intentional = expectedExit || disposed;
    expectedExit = false;
    lastExit = { code, signal, expected: intentional, at: Date.now() };
    const hadPending = pending.size > 0;
    const crashed = !intentional && (hadPending || code !== 0);
    if (crashed) {
      lastCrash = { code, signal, at: Date.now() };
      if (!opts.autoRestart) blockedAfterCrash = true;
    }
    if (crashed) {
      try {
        onEvent({ type: 'worker-crash', code, signal, hadPending });
      } catch {
        // ignore
      }
    } else if (!intentional || disposed) {
      try {
        onEvent({ type: 'worker-exit', code, signal, expected: intentional });
      } catch {
        // ignore
      }
    }
    const error = buildPendingError(
      intentional ? ERROR_CODES.WORKER_UNAVAILABLE : ERROR_CODES.WORKER_CRASHED,
      intentional
        ? 'embedding worker exited'
        : `embedding worker crashed (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      { exitCode: code, signal, stderrTail },
    );
    rejectAllPending(error);
  }

  function spawnChild() {
    if (typeof sharedTransportFactory !== 'function') {
      return Promise.reject(new EmbeddingError(
        ERROR_CODES.WORKER_START_FAILED,
        'failed to start embedding worker: shared runtime stdio transport is unavailable',
        { workerScript: opts.workerScript },
      ));
    }
    const args = [...opts.workerArgs, opts.workerScript];
    let proc = null;
    proc = sharedTransportFactory({
      command: opts.nodePath,
      args,
      spawnOptions: {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...opts.env },
        windowsHide: true,
      },
      maxLineBytes: WORKER_MAX_LINE_BYTES,
      stderrTailBytes: WORKER_STDERR_TAIL_BYTES,
      stderrMaxLines: WORKER_STDERR_MAX_LINES,
      onLine: (line) => {
        const trimmed = line.trim();
        if (trimmed) handleLine(proc, trimmed);
      },
      onProtocolError: (error) => {
        if (child !== proc) return;
        lastWorkerError = {
          code: ERROR_CODES.WORKER_PROTOCOL_ERROR,
          message: String(error?.message ?? 'worker protocol error'),
        };
      },
      onError: (error, meta) => {
        if (child !== proc) return;
        if (meta?.phase === 'spawn') {
          lastWorkerError = { code: ERROR_CODES.WORKER_START_FAILED, message: String(error?.message ?? error) };
        }
      },
      onExit: (info) => {
        if (child !== proc) return;
        if (info.spawnFailed) {
          lastStderrLines = [];
          child = null;
          childPid = null;
          initPromise = null;
          modelLoaded = false;
          if (!lastWorkerError) {
            lastWorkerError = {
              code: ERROR_CODES.WORKER_START_FAILED,
              message: String(info.error?.message ?? info.error ?? 'failed to start embedding worker'),
            };
          }
          rejectAllPending(buildPendingError(
            ERROR_CODES.WORKER_START_FAILED,
            `failed to start embedding worker: ${lastWorkerError.message}`,
            { workerScript: opts.workerScript },
          ));
          return;
        }
        handleExit(proc, info.code ?? null, info.signal ?? null);
      },
    });
    child = proc;
    childPid = proc.pid ?? null;
    spawnCount += 1;
    expectedExit = false;
    lastWorkerError = null;
    lastStderrLines = [];

    return (async () => {
      const started = await proc.whenSpawned();
      if (!started.ok) {
        if (child === proc) {
          child = null;
          childPid = null;
        }
        try { await proc.dispose({ timeoutMs: 200, force: true }); } catch { /* ignore */ }
        throw new EmbeddingError(
          ERROR_CODES.WORKER_START_FAILED,
          `failed to start embedding worker: ${String(started.error?.message ?? started.error ?? 'spawn failed')}`,
          { workerScript: opts.workerScript },
        );
      }
      childPid = proc.pid ?? childPid;
      try {
        writeRaw(proc, { type: 'config', config: buildWorkerConfig() });
      } catch (error) {
        if (child === proc) {
          child = null;
          childPid = null;
        }
        proc.dispose({ timeoutMs: 200, force: true }).catch(() => {});
        throw error;
      }
      return proc;
    })();
  }

  function ensureChild() {
    if (disposed) {
      return Promise.reject(new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed'));
    }
    if (!opts.autoRestart && blockedAfterCrash) {
      return Promise.reject(new EmbeddingError(ERROR_CODES.WORKER_CRASHED, 'embedding worker crashed and autoRestart is disabled'));
    }
    if (child && child.alive) return Promise.resolve(child);
    if (spawnPromise) return spawnPromise;
    spawnPromise = spawnChild().then(
      (proc) => {
        spawnPromise = null;
        return proc;
      },
      (error) => {
        spawnPromise = null;
        throw error;
      },
    );
    return spawnPromise;
  }

  async function rpc(method, params, { timeoutMs = opts.requestTimeoutMs, signal, control = false } = {}) {
    if (disposed) {
      throw new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed');
    }
    if (signal?.aborted) {
      throw new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled');
    }
    let counted = false;
    const release = () => {
      if (counted) {
        counted = false;
        inflightCount -= 1;
      }
    };
    if (!control) {
      if (inflightCount >= opts.maxQueue) {
        throw new EmbeddingError(
          ERROR_CODES.QUEUE_FULL,
          `client queue is full (maxQueue=${opts.maxQueue})`,
          { maxQueue: opts.maxQueue },
        );
      }
      inflightCount += 1;
      counted = true;
    }
    try {
      const proc = await ensureChild();
      if (disposed) {
        throw new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed');
      }
      if (signal?.aborted) {
        throw new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled');
      }
      return await new Promise((resolve, reject) => {
        const id = nextId;
        nextId += 1;
        let settled = false;
        let timer = null;
        const entry = {
          id,
          method,
          control,
          sentAt: Date.now(),
          succeed(value) {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(value);
          },
          fail(error) {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
          },
        };
        const onAbort = () => {
          if (settled) return;
          try {
            writeRaw(proc, { type: 'cancel', id });
          } catch {
            // worker may already be gone
          }
          entry.fail(new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled', { id }));
        };
        const cleanup = () => {
          pending.delete(id);
          release();
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            try {
              writeRaw(proc, { type: 'cancel', id });
            } catch {
              // ignore
            }
            entry.fail(new EmbeddingError(ERROR_CODES.TIMEOUT, `request timed out after ${timeoutMs}ms`, {
              method,
              id,
              timeoutMs,
            }));
          }, timeoutMs);
        }
        pending.set(id, entry);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        try {
          writeRaw(proc, { type: 'request', id, method, params });
        } catch (error) {
          entry.fail(error instanceof EmbeddingError
            ? error
            : new EmbeddingError(ERROR_CODES.WORKER_CRASHED, `failed to write to worker: ${String(error?.message ?? error)}`));
        }
      });
    } catch (error) {
      release();
      throw error;
    }
  }

  async function initialize() {
    if (disposed) {
      throw new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed');
    }
    if (initPromise) return initPromise;
    const promise = rpc('initialize', {}, { timeoutMs: opts.initTimeoutMs, control: true }).then((result) => {
      if (Number.isInteger(result?.model?.dimensions)) expectedDimensions = result.model.dimensions;
      modelLoaded = true;
      lastWorkerStatus = { ...result, loaded: true };
      return { ...result, pid: childPid };
    });
    initPromise = promise;
    promise.catch(() => {
      if (initPromise === promise) initPromise = null;
    });
    return promise;
  }

  async function embedQuery(text, callOptions = {}) {
    validateInputText(text, 'text', opts.maxInputChars);
    const result = await rpc('embedQuery', { text }, {
      timeoutMs: callOptions.timeoutMs ?? opts.requestTimeoutMs,
      signal: callOptions.signal,
    });
    if (Number.isInteger(result?.dimensions)) expectedDimensions = result.dimensions;
    modelLoaded = true;
    lastWorkerStatus = { state: 'ready', loaded: true, memory: result?.memory, encodeMs: result?.encodeMs };
    return convertVector(result?.vector, expectedDimensions, callOptions.vectorType ?? opts.vectorType);
  }

  async function embedDocuments(texts, callOptions = {}) {
    if (!Array.isArray(texts)) {
      throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'texts must be an array of strings');
    }
    if (texts.length === 0) {
      throw new EmbeddingError(ERROR_CODES.EMPTY_INPUT, 'texts must contain at least one text');
    }
    for (let i = 0; i < texts.length; i += 1) {
      validateInputText(texts[i], `texts[${i}]`, opts.maxInputChars);
    }
    const params = { texts };
    if (Number.isInteger(callOptions.batchSize) && callOptions.batchSize > 0) {
      params.batchSize = callOptions.batchSize;
    }
    const result = await rpc('embedDocuments', params, {
      timeoutMs: callOptions.timeoutMs ?? opts.requestTimeoutMs,
      signal: callOptions.signal,
    });
    if (!Array.isArray(result?.vectors) || result.vectors.length !== texts.length) {
      throw new EmbeddingError(
        ERROR_CODES.MODEL_OUTPUT_INVALID,
        `worker returned ${result?.vectors?.length ?? 0} vectors for ${texts.length} texts`,
      );
    }
    const dims = Number.isInteger(result.dimensions) ? result.dimensions : expectedDimensions;
    if (dims) expectedDimensions = dims;
    modelLoaded = true;
    lastWorkerStatus = { state: 'ready', loaded: true, memory: result?.memory, totalMs: result?.totalMs };
    const vectorType = callOptions.vectorType ?? opts.vectorType;
    return result.vectors.map((vector) => convertVector(vector, dims, vectorType));
  }

  async function workerStatus() {
    const result = await rpc('status', {}, {
      timeoutMs: Math.min(2000, Math.max(100, opts.requestTimeoutMs)),
      control: true,
    });
    lastWorkerStatus = result;
    modelLoaded = Boolean(result?.loaded);
    return result;
  }

  async function unload() {
    const result = await rpc('unload', {}, {
      timeoutMs: opts.requestTimeoutMs,
      control: true,
    });
    modelLoaded = false;
    if (result?.status) lastWorkerStatus = result.status;
    return result;
  }

  function snapshot() {
    return {
      disposed,
      workerAlive: Boolean(child && child.alive),
      pid: childPid,
      pending: inflightCount,
      pendingRpc: pending.size,
      spawnCount,
      modelLoaded: modelLoaded && Boolean(child && child.alive),
      lastEvent,
      lastExit,
      lastCrash,
      lastWorkerError,
      lastWorkerStatus,
      stderrTail: recentStderrLines(child),
    };
  }

  function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      const proc = child;
      const pid = proc?.pid ?? null;
      initPromise = null;
      modelLoaded = false;
      rejectAllPending(new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed'));
      if (!proc) {
        return {
          ok: true,
          pid,
          alreadyExited: true,
          graceful: true,
          killed: false,
          exitCode: lastExit?.code ?? null,
          signal: lastExit?.signal ?? null,
          remainingChild: false,
        };
      }
      try {
        writeRaw(proc, { type: 'request', id: 0, method: 'shutdown', params: {} });
      } catch {
        // worker already gone
      }
      let exited = await proc.waitForExit(opts.gracefulShutdownTimeoutMs);
      let killed = false;
      let graceful = true;
      if (!exited) {
        graceful = false;
        killed = true;
        const first = await proc.stop({ timeoutMs: 1000, force: true });
        exited = Boolean(first?.exited);
        if (!exited) {
          const second = await proc.stop({ timeoutMs: 500, force: true });
          exited = Boolean(second?.exited);
        }
      }
      const exitInfo = proc.exitInfo || null;
      const stillAlive = Boolean(proc.alive);
      if (child === proc) {
        child = null;
        childPid = null;
      }
      try { await proc.dispose({ timeoutMs: 200, force: true }); } catch { /* ignore */ }
      return {
        ok: true,
        pid,
        alreadyExited: false,
        graceful,
        killed,
        exitCode: exitInfo?.code ?? lastExit?.code ?? null,
        signal: exitInfo?.signal ?? lastExit?.signal ?? null,
        remainingChild: !exited || stillAlive,
      };
    })();
    return disposePromise;
  }

  return {
    initialize,
    embedQuery,
    embedDocuments,
    workerStatus,
    unload,
    status: workerStatus,
    snapshot,
    dispose,
    disposeState: () => ({ disposed, disposePromise }),
    options: opts,
    toErrorPayload,
  };
}
