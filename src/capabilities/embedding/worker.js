#!/usr/bin/env node
// Production embedding worker: independent child process speaking stdio JSONL.
// Native ONNX / transformers runtime is imported lazily here only, never in the host process.
import { StringDecoder } from 'node:string_decoder';
import { resolveEmbeddingPaths } from './paths.js';
import { EmbeddingError, ERROR_CODES, toErrorPayload } from './errors.js';
import { encodeTexts, disposeModel, loadEmbeddingModel, round } from './model-runtime.js';

// Never let a dependency write logs onto the protocol stdout stream.
const writeStderr = (...args) => {
  try {
    process.stderr.write(`${args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ')}\n`);
  } catch {
    // ignore broken stderr
  }
};
console.log = writeStderr;
console.info = writeStderr;
console.warn = writeStderr;
console.debug = writeStderr;
console.error = writeStderr;

const DEFAULTS = {
  modelId: 'Xenova/multilingual-e5-small',
  appRoot: undefined,
  modelDir: undefined,
  modelCacheDir: undefined,
  runtimeDir: undefined,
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
};

let config = { ...DEFAULTS };
let paths = resolveEmbeddingPaths({});
let loaded = null; // { extractor, metadata, timings }
let loadingPromise = null;
let unloadPromise = null;
let loadingInBackground = false;
let loadCount = 0;
let unloadCount = 0;
let lastError = null;
let lastUnload = null;
let peakRss = process.memoryUsage().rss;

const MAX_REQUEST_LINE_BYTES = 4 * 1024 * 1024;
const queue = [];
const canceled = new Set();
let pumping = false;
let currentJob = null;
let storedShutdown = false;
let shuttingDown = false;
let shutdownDone = false;
let stdinEnded = false;
let idleTimer = null;
let idleSince = null;

function memorySnapshot() {
  const m = process.memoryUsage();
  peakRss = Math.max(peakRss, m.rss);
  return {
    rssMB: round(m.rss / 1048576),
    heapUsedMB: round(m.heapUsed / 1048576),
    externalMB: round(m.external / 1048576),
    peakRssMB: round(peakRss / 1048576),
  };
}

function updatePeak() {
  const m = process.memoryUsage();
  peakRss = Math.max(peakRss, m.rss);
}

function writeMessage(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch (error) {
    writeStderr('stdout write failed:', error?.message ?? error);
  }
}

function writeResponse(id, result) {
  writeMessage({ type: 'response', id, ok: true, result });
}

function writeError(id, error) {
  writeMessage({ type: 'response', id, ok: false, error: toErrorPayload(error) });
}

function emitEvent(event, data = {}) {
  writeMessage({ type: 'event', event, data });
}

function flushStdout() {
  return new Promise((resolve) => {
    if (process.stdout.destroyed || process.stdout.writableEnded) return resolve();
    const timer = setTimeout(resolve, 500);
    process.stdout.write('', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function applyConfig(next) {
  if (!next || typeof next !== 'object') return;
  const normalized = { ...next };
  if (normalized.documentPrefix === undefined && normalized.passagePrefix !== undefined) {
    normalized.documentPrefix = normalized.passagePrefix;
  }
  config = { ...config, ...normalized };
  if (!Number.isInteger(config.batchSize) || config.batchSize < 1 || config.batchSize > 256) {
    config.batchSize = DEFAULTS.batchSize;
  }
  if (!Number.isInteger(config.maxQueue) || config.maxQueue < 1) config.maxQueue = DEFAULTS.maxQueue;
  if (!Number.isInteger(config.maxInputChars) || config.maxInputChars < 1) {
    config.maxInputChars = DEFAULTS.maxInputChars;
  }
  if (!Number.isFinite(config.idleUnloadMs) || config.idleUnloadMs < 0) config.idleUnloadMs = 0;
  if (config.idleUnloadAction !== 'dispose' && config.idleUnloadAction !== 'exit') {
    config.idleUnloadAction = 'exit';
  }
  paths = resolveEmbeddingPaths({
    appRoot: config.appRoot,
    runtimeDir: config.runtimeDir,
    modelCacheDir: config.modelCacheDir,
    modelId: config.modelId,
    modelDir: config.modelDir,
  });
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  idleSince = null;
}

function scheduleIdleTimer() {
  if (shuttingDown || !loaded || queue.length > 0 || currentJob || config.idleUnloadMs <= 0) return;
  clearIdleTimer();
  idleSince = new Date().toISOString();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    onIdle().catch((error) => writeStderr('idle handler failed:', error?.message ?? error));
  }, config.idleUnloadMs);
  idleTimer.unref?.();
}

async function onIdle() {
  if (shuttingDown || queue.length > 0 || currentJob || !loaded) return;
  idleSince = null;
  if (config.idleUnloadAction === 'exit') {
    const unloaded = await unloadModel('idleExit');
    emitEvent('idleExit', { action: 'exit', unloaded, memory: memorySnapshot() });
    await finishShutdown('idleExit', { keepCode: 0 });
  } else {
    const unloaded = await unloadModel('idle');
    emitEvent('modelUnloaded', { action: 'dispose', unloaded, memory: memorySnapshot() });
  }
}

async function doUnload(reason) {
  if (loadingPromise) {
    try {
      await loadingPromise;
    } catch {
      // ignore load failure; nothing to dispose
    }
  }
  if (!loaded) return { unloaded: false, reason, memory: memorySnapshot() };
  updatePeak();
  const before = memorySnapshot();
  const started = performance.now();
  const target = loaded;
  loaded = null;
  const result = await disposeModel(target);
  unloadCount += 1;
  const after = memorySnapshot();
  lastUnload = {
    reason,
    method: result.method,
    disposed: result.disposed,
    ms: round(performance.now() - started),
    before,
    after,
    at: new Date().toISOString(),
  };
  return lastUnload;
}

function unloadModel(reason) {
  if (unloadPromise) {
    return unloadPromise.catch(() => {}).then(() => doUnload(reason));
  }
  unloadPromise = doUnload(reason).finally(() => {
    unloadPromise = null;
  });
  return unloadPromise;
}

function ensureLoaded() {
  if (unloadPromise) {
    return unloadPromise.catch(() => {}).then(() => ensureLoaded());
  }
  if (loaded) return Promise.resolve(loaded);
  if (loadingPromise) return loadingPromise;
  clearIdleTimer();
  lastError = null;
  loadingInBackground = true;
  const promise = (async () => {
    try {
      const result = await loadEmbeddingModel({
        appRoot: config.appRoot,
        runtimeDir: config.runtimeDir,
        modelCacheDir: config.modelCacheDir,
        modelId: config.modelId,
        modelDir: config.modelDir,
        dtype: config.dtype,
        maxTokens: config.maxTokens,
        threadCount: config.threadCount,
        queryPrefix: config.queryPrefix,
        documentPrefix: config.documentPrefix,
      });
      loaded = result;
      loadCount += 1;
      lastError = null;
      updatePeak();
      return loaded;
    } catch (error) {
      lastError = toErrorPayload(error);
      throw error;
    } finally {
      loadingInBackground = false;
      loadingPromise = null;
    }
  })();
  loadingPromise = promise;
  return promise;
}

function validateText(text, field = 'text') {
  if (typeof text !== 'string') {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, `${field} must be a string`);
  }
  if (text.trim().length === 0) {
    throw new EmbeddingError(ERROR_CODES.EMPTY_INPUT, `${field} must not be empty`);
  }
  if (text.length > config.maxInputChars) {
    throw new EmbeddingError(
      ERROR_CODES.INPUT_TOO_LONG,
      `${field} length ${text.length} exceeds maxInputChars ${config.maxInputChars}`,
      { maxInputChars: config.maxInputChars, length: text.length },
    );
  }
}

function checkCanceled(id) {
  if (canceled.has(id) || shuttingDown) {
    throw new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled');
  }
}

function statusInfo() {
  let state = loaded ? 'ready' : loadingInBackground || loadingPromise ? 'loading' : 'idle';
  if (!loaded && lastError) state = 'error';
  let idleTimerActive = false;
  if (idleTimer) idleTimerActive = true;
  return {
    state,
    loaded: Boolean(loaded),
    pid: process.pid,
    model: loaded?.metadata ?? null,
    lastError,
    config: {
      dtype: config.dtype,
      maxTokens: config.maxTokens ?? null,
      threadCount: config.threadCount,
      batchSize: config.batchSize,
      maxQueue: config.maxQueue,
      maxInputChars: config.maxInputChars,
      idleUnloadMs: config.idleUnloadMs,
      idleUnloadAction: config.idleUnloadAction,
      queryPrefix: config.queryPrefix,
      documentPrefix: config.documentPrefix,
    },
    memory: memorySnapshot(),
    loadTimings: loaded?.timings ?? null,
    loadCount,
    unloadCount,
    lastUnload,
    idleSince,
    idleTimerActive,
    queueDepth: queue.length,
    inFlight: currentJob ? currentJob.method : null,
  };
}

async function handleJob(job) {
  const { id, method, params = {} } = job;
  if (canceled.has(id)) throw new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled');
  switch (method) {
    case 'initialize': {
      const model = await ensureLoaded();
      checkCanceled(id);
      return { model: model.metadata, timings: model.timings, memory: memorySnapshot() };
    }
    case 'embedQuery': {
      validateText(params.text, 'text');
      const model = await ensureLoaded();
      checkCanceled(id);
      const started = performance.now();
      const encoded = await encodeTexts(
        model,
        [`${config.queryPrefix}${params.text}`],
        { expectedDimensions: model.metadata.dimensions },
      );
      checkCanceled(id);
      updatePeak();
      return {
        vector: Array.from(encoded.vectors[0]),
        dimensions: encoded.dimensions,
        encodeMs: encoded.ms,
        totalMs: round(performance.now() - started),
        memory: memorySnapshot(),
      };
    }
    case 'embedDocuments': {
      const texts = params.texts;
      if (!Array.isArray(texts) || texts.length === 0) {
        throw new EmbeddingError(ERROR_CODES.EMPTY_INPUT, 'texts must be a non-empty array');
      }
      for (let i = 0; i < texts.length; i += 1) validateText(texts[i], `texts[${i}]`);
      const model = await ensureLoaded();
      checkCanceled(id);
      const started = performance.now();
      const batchSize = Number.isInteger(params.batchSize) && params.batchSize > 0
        ? Math.min(params.batchSize, 256)
        : config.batchSize;
      const vectors = [];
      const batches = [];
      for (let start = 0; start < texts.length; start += batchSize) {
        checkCanceled(id);
        const chunk = texts.slice(start, start + batchSize).map((t) => `${config.documentPrefix}${t}`);
        const batchStarted = performance.now();
        const encoded = await encodeTexts(model, chunk, {
          expectedDimensions: model.metadata.dimensions,
        });
        batches.push({ start, count: chunk.length, encodeMs: encoded.ms });
        for (const vector of encoded.vectors) vectors.push(Array.from(vector));
        updatePeak();
        checkCanceled(id);
        if (start + batchSize < texts.length) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      return {
        vectors,
        count: vectors.length,
        dimensions: vectors[0]?.length ?? model.metadata.dimensions,
        batches,
        batchSize,
        totalMs: round(performance.now() - started),
        memory: memorySnapshot(),
      };
    }
    case 'unload': {
      const result = await unloadModel('manual');
      return { ...result, unloaded: Boolean(result?.disposed ?? loaded === null), status: statusInfo() };
    }
    default:
      throw new EmbeddingError(ERROR_CODES.UNKNOWN_METHOD, `unknown method: ${String(method)}`);
  }
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length > 0 && !shuttingDown) {
      const job = queue.shift();
      if (canceled.has(job.id)) {
        canceled.delete(job.id);
        writeError(job.id, new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled'));
        continue;
      }
      currentJob = job;
      try {
        const result = await handleJob(job);
        if (!canceled.has(job.id)) {
          writeResponse(job.id, result);
        } else {
          writeError(job.id, new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled'));
        }
      } catch (error) {
        if (!canceled.has(job.id)) {
          if (!(error instanceof EmbeddingError)) {
            writeStderr('job error:', error?.stack ?? error);
          }
          writeError(job.id, error);
        } else {
          writeError(job.id, new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled'));
        }
      } finally {
        canceled.delete(job.id);
        currentJob = null;
      }
    }
  } finally {
    pumping = false;
  }
  if (shuttingDown || stdinEnded) {
    await finishShutdown(stdinEnded && !shuttingDown ? 'stdinEof' : 'shutdown', { keepCode: 0 });
  } else if (queue.length === 0) {
    scheduleIdleTimer();
  }
}

function enqueueJob(job) {
  if (shuttingDown) {
    writeError(job.id, new EmbeddingError(ERROR_CODES.WORKER_UNAVAILABLE, 'worker is shutting down'));
    return;
  }
  if (job.method === 'embedQuery' || job.method === 'embedDocuments' || job.method === 'initialize') {
    clearIdleTimer();
  }
  if (queue.length >= config.maxQueue) {
    writeError(job.id, new EmbeddingError(ERROR_CODES.QUEUE_FULL, `worker queue is full (maxQueue=${config.maxQueue})`, {
      maxQueue: config.maxQueue,
    }));
    return;
  }
  queue.push(job);
  pump().catch(async (error) => {
    writeStderr('pump fatal:', error?.stack ?? error);
    pumping = false;
    await finishShutdown('pumpFatal', { keepCode: 1 });
  });
}

async function finishShutdown(reason = 'shutdown', { keepCode = 0 } = {}) {
  if (shutdownDone) return;
  shutdownDone = true;
  shuttingDown = true;
  clearIdleTimer();
  for (const job of queue.splice(0)) {
    writeError(job.id, new EmbeddingError(ERROR_CODES.CANCELLED, 'worker is shutting down'));
  }
  if (loaded || loadingPromise) {
    try {
      await unloadModel(reason);
    } catch (error) {
      writeStderr('unload during shutdown failed:', error?.message ?? error);
    }
  }
  await flushStdout();
  process.exitCode = keepCode;
  // process.exit ensures the idle timer / stdin handles cannot keep an idle worker alive.
  process.exit(keepCode);
}

function handleShutdown(id) {
  storedShutdown = true;
  shuttingDown = true;
  clearIdleTimer();
  writeResponse(id, { shutting_down: true, memory: memorySnapshot() });
  for (const job of queue.splice(0)) {
    writeError(job.id, new EmbeddingError(ERROR_CODES.CANCELLED, 'worker is shutting down'));
  }
  if (currentJob) canceled.add(currentJob.id);
  if (!pumping) {
    finishShutdown('shutdown', { keepCode: 0 }).catch(() => {});
  }
}

function handleMessage(rawLine) {
  const line = rawLine.trim();
  if (!line) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    writeError(null, new EmbeddingError(ERROR_CODES.INVALID_JSON, 'invalid JSON request line'));
    return;
  }
  if (!message || typeof message !== 'object') {
    writeError(null, new EmbeddingError(ERROR_CODES.INVALID_JSON, 'request must be a JSON object'));
    return;
  }
  if (message.type === 'config') {
    applyConfig(message.config);
    return;
  }
  if (message.type === 'cancel') {
    const target = message.id;
    const index = queue.findIndex((job) => job.id === target);
    if (index >= 0) {
      const [job] = queue.splice(index, 1);
      writeError(job.id, new EmbeddingError(ERROR_CODES.CANCELLED, 'request was cancelled'));
      canceled.delete(job.id);
      return;
    }
    // Only track cancellation for the currently running job; pump() removes
    // it in finally. A late cancel for an already-finished/unknown id must not
    // accumulate in the set forever.
    if (currentJob && currentJob.id === target) canceled.add(target);
    return;
  }
  const id = message.id ?? null;
  const method = message.method;
  if (typeof method !== 'string') {
    writeError(id, new EmbeddingError(ERROR_CODES.INVALID_JSON, 'missing method'));
    return;
  }
  if (method === 'status') {
    writeResponse(id, statusInfo());
    return;
  }
  if (method === 'shutdown') {
    handleShutdown(id);
    return;
  }
  enqueueJob({ id, method, params: message.params ?? {} });
}

const stdinDecoder = new StringDecoder('utf8');
let stdinBuffer = '';
let stdinDroppingLine = false;
let stdinCloseHandled = false;

function handleInputTooLong() {
  writeError(null, new EmbeddingError(ERROR_CODES.INPUT_TOO_LONG, 'request line exceeds max bytes'));
}

function feedStdinText(text) {
  if (!text) return;
  let start = 0;
  while (start <= text.length) {
    const newline = text.indexOf('\n', start);
    const piece = newline < 0 ? text.slice(start) : text.slice(start, newline);
    if (stdinDroppingLine) {
      if (newline < 0) return;
      stdinDroppingLine = false;
      start = newline + 1;
      if (start === text.length) return;
      continue;
    }
    if (Buffer.byteLength(stdinBuffer, 'utf8') + Buffer.byteLength(piece, 'utf8') > MAX_REQUEST_LINE_BYTES) {
      stdinBuffer = '';
      handleInputTooLong();
      if (newline < 0) {
        stdinDroppingLine = true;
        return;
      }
      start = newline + 1;
      if (start === text.length) return;
      continue;
    }
    if (newline < 0) {
      stdinBuffer += piece;
      return;
    }
    stdinBuffer += piece;
    const line = stdinBuffer;
    stdinBuffer = '';
    handleMessage(line);
    start = newline + 1;
    if (start === text.length) return;
  }
}

function onStdinEnd() {
  if (stdinCloseHandled) return;
  stdinCloseHandled = true;
  stdinEnded = true;
  if (!stdinDroppingLine && stdinBuffer) {
    const line = stdinBuffer;
    stdinBuffer = '';
    if (Buffer.byteLength(line, 'utf8') <= MAX_REQUEST_LINE_BYTES) handleMessage(line);
    else handleInputTooLong();
  }
  clearIdleTimer();
  if (!pumping && !currentJob && !shutdownDone) {
    finishShutdown('stdinEof', { keepCode: 0 }).catch(() => {});
  }
}

process.stdin.on('data', (chunk) => {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8');
  feedStdinText(stdinDecoder.write(buffer));
});
process.stdin.on('error', (error) => writeStderr('stdin error:', error?.message ?? error));
process.stdin.on('end', onStdinEnd);
process.stdin.on('close', onStdinEnd);
process.on('uncaughtException', (error) => {
  writeStderr('uncaughtException:', error?.stack ?? error);
  process.exitCode = 1;
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  writeStderr('unhandledRejection:', error?.stack ?? error);
});
