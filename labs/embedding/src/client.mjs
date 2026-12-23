import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EmbeddingError, ERROR_CODES, fromErrorPayload, toErrorPayload } from './errors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const CLIENT_DEFAULTS = Object.freeze({
  workerScript: path.join(HERE, 'worker.mjs'),
  nodePath: process.execPath,
  workerArgs: [],
  env: {},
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
  passagePrefix: 'passage: ',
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

export function createEmbeddingWorker(options = {}) {
  const opts = { ...CLIENT_DEFAULTS, ...options };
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
  let stderrTail = [];
  let expectedDimensions = null;
  const pending = new Map();

  function buildWorkerConfig() {
    return {
      dtype: opts.dtype,
      modelId: opts.modelId,
      modelDir: opts.modelDir,
      modelCacheDir: opts.modelCacheDir,
      runtimeDir: opts.runtimeDir,
      maxTokens: opts.maxTokens,
      threadCount: opts.threadCount,
      batchSize: opts.batchSize,
      maxQueue: opts.maxQueue,
      maxInputChars: opts.maxInputChars,
      idleUnloadMs: opts.idleUnloadMs,
      idleUnloadAction: opts.idleUnloadAction,
      queryPrefix: opts.queryPrefix,
      passagePrefix: opts.passagePrefix,
      ...opts.workerConfig,
    };
  }

  function writeRaw(proc, message) {
    if (!proc || proc.exitCode !== null || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
      throw new EmbeddingError(ERROR_CODES.WORKER_CRASHED, 'worker stdin is not writable');
    }
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function buildPendingError(baseCode, message, details) {
    if (disposed) {
      return new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed', details);
    }
    return new EmbeddingError(baseCode, message, details);
  }

  function rejectAllPending(error) {
    for (const entry of [...pending.values()]) {
      entry.fail(error);
    }
  }

  function handleLine(proc, line) {
    if (child !== proc) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      lastWorkerError = { code: ERROR_CODES.WORKER_PROTOCOL_ERROR, message: 'worker wrote non-JSON output' };
      try {
        proc.kill();
      } catch {
        // ignore
      }
      return;
    }
    if (message?.type === 'event') {
      lastEvent = { event: message.event, data: message.data ?? null, at: Date.now() };
      if (message.event === 'idleExit') expectedExit = true;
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

  function handleExit(proc, code, signal) {
    if (child === proc) {
      child = null;
      childPid = null;
      initPromise = null;
    }
    const intentional = expectedExit || disposed;
    expectedExit = false;
    lastExit = { code, signal, expected: intentional, at: Date.now() };
    const hadPending = pending.size > 0;
    const crashed = !intentional && (hadPending || code !== 0);
    if (crashed) lastCrash = { code, signal, at: Date.now() };
    const error = buildPendingError(
      intentional ? ERROR_CODES.WORKER_UNAVAILABLE : ERROR_CODES.WORKER_CRASHED,
      intentional
        ? 'embedding worker exited'
        : `embedding worker crashed (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      { exitCode: code, signal, stderrTail: stderrTail.slice(-5) },
    );
    rejectAllPending(error);
  }

  function spawnChild() {
    const args = [...opts.workerArgs, opts.workerScript];
    const proc = spawn(opts.nodePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...opts.env },
      windowsHide: true,
    });
    child = proc;
    childPid = proc.pid ?? null;
    expectedExit = false;
    lastWorkerError = null;
    stderrTail = [];

    let spawnSettled = false;
    const spawned = new Promise((resolve, reject) => {
      proc.once('spawn', () => {
        if (spawnSettled) return;
        spawnSettled = true;
        childPid = proc.pid ?? null;
        try {
          writeRaw(proc, { type: 'config', config: buildWorkerConfig() });
        } catch (error) {
          reject(error);
          return;
        }
        resolve(proc);
      });
      proc.once('error', (error) => {
        if (spawnSettled) return;
        spawnSettled = true;
        if (child === proc) {
          child = null;
          childPid = null;
        }
        reject(new EmbeddingError(
          ERROR_CODES.WORKER_START_FAILED,
          `failed to start embedding worker: ${String(error?.message ?? error)}`,
          { workerScript: opts.workerScript },
        ));
      });
    });

    proc.on('error', (error) => {
      lastWorkerError = { code: ERROR_CODES.WORKER_START_FAILED, message: String(error?.message ?? error) };
    });

    let stdoutBuffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let index = stdoutBuffer.indexOf('\n');
      while (index >= 0) {
        const line = stdoutBuffer.slice(0, index).trim();
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        if (line) handleLine(proc, line);
        index = stdoutBuffer.indexOf('\n');
      }
    });

    let stderrBuffer = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderrBuffer += chunk;
      let index = stderrBuffer.indexOf('\n');
      while (index >= 0) {
        const line = stderrBuffer.slice(0, index).trimEnd();
        stderrBuffer = stderrBuffer.slice(index + 1);
        if (line) {
          stderrTail.push(line);
          if (stderrTail.length > 30) stderrTail.shift();
        }
        index = stderrBuffer.indexOf('\n');
      }
    });

    proc.stdin.on('error', () => {
      // EPIPE after crash is reported through the exit handler.
    });

    proc.on('exit', (code, signal) => handleExit(proc, code, signal));
    return spawned;
  }

  function ensureChild() {
    if (disposed) {
      return Promise.reject(new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed'));
    }
    if (child && child.exitCode === null && !child.killed) return Promise.resolve(child);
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
    if (!control) {
      let active = 0;
      for (const entry of pending.values()) if (!entry.control) active += 1;
      if (active >= opts.maxQueue) {
        throw new EmbeddingError(
          ERROR_CODES.QUEUE_FULL,
          `client queue is full (maxQueue=${opts.maxQueue})`,
          { maxQueue: opts.maxQueue },
        );
      }
    }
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
  }

  async function initialize() {
    if (disposed) {
      throw new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding worker has been disposed');
    }
    if (initPromise) return initPromise;
    const promise = rpc('initialize', {}, { timeoutMs: opts.initTimeoutMs, control: true }).then((result) => {
      if (Number.isInteger(result?.model?.dimensions)) expectedDimensions = result.model.dimensions;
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
    const vectorType = callOptions.vectorType ?? opts.vectorType;
    return result.vectors.map((vector) => convertVector(vector, dims, vectorType));
  }

  function localStatus() {
    return {
      state: disposePromise ? 'disposed' : 'idle',
      loaded: false,
      pid: childPid,
      childAlive: Boolean(child && child.exitCode === null),
      pendingRequests: pending.size,
      lastEvent,
      lastExit,
      lastCrash,
      lastWorkerError,
    };
  }

  async function status() {
    if (disposed) {
      return {
        ...localStatus(),
        state: 'disposed',
        disposed: true,
        pid: null,
        childAlive: false,
        lastEvent,
        lastExit,
        lastCrash,
        lastWorkerError,
      };
    }
    if (!child || child.exitCode !== null) {
      return {
        ...localStatus(),
        state: lastExit && !lastExit.expected ? 'crashed' : 'idle',
        pid: null,
        ...(lastEvent ? { lastEvent } : {}),
      };
    }
    try {
      const result = await rpc('status', {}, {
        timeoutMs: Math.min(2000, Math.max(100, opts.requestTimeoutMs)),
        control: true,
      });
      return {
        ...result,
        childAlive: true,
        lastEvent,
        lastExit,
        lastCrash,
        lastWorkerError,
      };
    } catch (error) {
      return {
        ...localStatus(),
        state: 'error',
        error: toErrorPayload(error),
        lastEvent,
        lastExit,
        lastCrash,
        lastWorkerError,
      };
    }
  }

  function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      const proc = child;
      const pid = proc?.pid ?? null;
      initPromise = null;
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
      let exitInfo = null;
      const exitPromise = new Promise((resolve) => {
        if (proc.exitCode !== null) {
          exitInfo = { code: proc.exitCode, signal: proc.signalCode };
          resolve(exitInfo);
          return;
        }
        proc.once('exit', (code, signal) => {
          exitInfo = { code, signal };
          resolve(exitInfo);
        });
      });
      try {
        writeRaw(proc, { type: 'request', id: 0, method: 'shutdown', params: {} });
      } catch {
        // worker already gone
      }
      const timeout = (ms) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ timeout: true }), ms);
        timer.unref?.();
      });
      let result = await Promise.race([exitPromise, timeout(opts.gracefulShutdownTimeoutMs)]);
      let killed = false;
      let graceful = true;
      if (result && result.timeout) {
        graceful = false;
        killed = true;
        try {
          proc.kill();
        } catch {
          // ignore
        }
        result = await Promise.race([exitPromise, timeout(1000)]);
        if (result && result.timeout) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          await Promise.race([exitPromise, timeout(500)]);
        }
      }
      while (child === proc) {
        child = null;
        childPid = null;
      }
      return {
        ok: true,
        pid,
        alreadyExited: false,
        graceful,
        killed,
        exitCode: exitInfo?.code ?? proc.exitCode ?? null,
        signal: exitInfo?.signal ?? proc.signalCode ?? null,
        remainingChild: Boolean(proc.exitCode === null && proc.signalCode === null),
      };
    })();
    return disposePromise;
  }

  return {
    initialize,
    embedQuery,
    embedDocuments,
    status,
    dispose,
    options: opts,
  };
}

export { EmbeddingError, ERROR_CODES } from './errors.mjs';
