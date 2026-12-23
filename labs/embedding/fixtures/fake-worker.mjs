#!/usr/bin/env node
// Deterministic fake embedding worker used ONLY for lifecycle tests (queue/cancel/timeout/crash/idle unload).
// It never claims to be the real ONNX model and is not used for semantic quality acceptance.
import readline from 'node:readline';

const defaults = {
  dimensions: 4,
  fakeLoadDelayMs: 0,
  fakeBatchDelayMs: 0,
  batchSize: 2,
  maxQueue: 32,
  maxInputChars: 100000,
  idleUnloadMs: 0,
  idleUnloadAction: 'dispose',
};
let config = { ...defaults };
let loaded = false;
let loadingPromise = null;
let loadCount = 0;
let unloadCount = 0;
let lastError = null;
let idleTimer = null;
let queue = [];
let pumping = false;
let currentJob = null;
let shuttingDown = false;
let stdinEnded = false;
const canceled = new Set();
const hangWaiters = new Map();

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const ok = (id, result) => write({ type: 'response', id, ok: true, result });
const fail = (id, code, message, details) => write({
  type: 'response',
  id,
  ok: false,
  error: details === undefined ? { code, message } : { code, message, details },
});
const emit = (event, data = {}) => write({ type: 'event', event, data });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeVector(text) {
  const dims = config.dimensions;
  if (text.includes('__NONFINITE__')) return Array.from({ length: dims }, (_, i) => (i === 0 ? Number.NaN : 1));
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const values = [];
  let sumSq = 0;
  for (let i = 0; i < dims; i += 1) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    const value = (h / 4294967296) * 2 - 1;
    values.push(value);
    sumSq += value * value;
  }
  const norm = Math.sqrt(sumSq) || 1;
  return values.map((v) => v / norm);
}

function clearIdle() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdle() {
  if (!loaded || queue.length || currentJob || shuttingDown || !config.idleUnloadMs) return;
  clearIdle();
  idleTimer = setTimeout(async () => {
    idleTimer = null;
    if (queue.length || currentJob || !loaded) return;
    loaded = false;
    unloadCount += 1;
    if (config.idleUnloadAction === 'exit') {
      emit('idleExit', { action: 'exit', memory: { rssMB: 0 } });
      process.exit(0);
    }
    emit('modelUnloaded', { action: 'dispose', memory: { rssMB: 0 } });
  }, config.idleUnloadMs);
  idleTimer.unref?.();
}

function ensureLoaded() {
  if (loaded) return Promise.resolve();
  if (loadingPromise) return loadingPromise;
  loadingPromise = sleep(config.fakeLoadDelayMs).then(() => {
    loaded = true;
    loadCount += 1;
    loadingPromise = null;
  });
  return loadingPromise;
}

function validateText(text, field) {
  if (typeof text !== 'string') throw Object.assign(new Error(`${field} must be a string`), { code: 'INVALID_INPUT' });
  if (text.trim().length === 0) throw Object.assign(new Error(`${field} must not be empty`), { code: 'EMPTY_INPUT' });
  if (text.length > config.maxInputChars) {
    throw Object.assign(new Error(`${field} too long`), { code: 'INPUT_TOO_LONG' });
  }
}

function checkCanceled(id) {
  if (canceled.has(id) || shuttingDown) {
    throw Object.assign(new Error('request was cancelled'), { code: 'CANCELLED' });
  }
}

async function handleJob(job) {
  const { id, method, params = {} } = job;
  if (canceled.has(id)) throw Object.assign(new Error('request was cancelled'), { code: 'CANCELLED' });
  switch (method) {
    case 'initialize': {
      await ensureLoaded();
      return {
        model: {
          modelId: 'fake/test-model',
          dimensions: config.dimensions,
          maxTokens: 512,
          pooling: 'mean',
          normalization: 'l2',
          queryPrefix: 'query: ',
          passagePrefix: 'passage: ',
          threadCount: config.threadCount ?? null,
        },
        timings: { totalLoadMs: config.fakeLoadDelayMs },
        memory: { rssMB: Math.round(process.memoryUsage().rss / 1048576) },
      };
    }
    case 'embedQuery': {
      validateText(params.text, 'text');
      if (params.text.includes('__CRASH__')) {
        process.exit(17);
      }
      if (params.text.includes('__HANG__')) {
        await new Promise((resolve, reject) => {
          hangWaiters.set(id, reject);
        });
      }
      await ensureLoaded();
      checkCanceled(id);
      const vector = fakeVector(`query: ${params.text}`);
      return { vector, dimensions: vector.length, encodeMs: 0, totalMs: 0 };
    }
    case 'embedDocuments': {
      const texts = params.texts;
      if (!Array.isArray(texts) || texts.length === 0) {
        throw Object.assign(new Error('texts must be a non-empty array'), { code: 'EMPTY_INPUT' });
      }
      texts.forEach((t, i) => validateText(t, `texts[${i}]`));
      await ensureLoaded();
      const batchSize = params.batchSize || config.batchSize;
      const vectors = [];
      for (let start = 0; start < texts.length; start += batchSize) {
        checkCanceled(id);
        if (config.fakeBatchDelayMs > 0) await sleep(config.fakeBatchDelayMs);
        checkCanceled(id);
        for (const text of texts.slice(start, start + batchSize)) {
          if (text.includes('__CRASH__')) process.exit(17);
          vectors.push(fakeVector(`passage: ${text}`));
        }
      }
      return {
        vectors,
        count: vectors.length,
        dimensions: config.dimensions,
        batches: [],
        batchSize,
        totalMs: 0,
      };
    }
    case 'unload': {
      loaded = false;
      unloadCount += 1;
      return { unloaded: true, status: statusInfo() };
    }
    default:
      throw Object.assign(new Error(`unknown method: ${String(method)}`), { code: 'UNKNOWN_METHOD' });
  }
}

function errorPayload(error) {
  return { code: error?.code || 'INTERNAL', message: String(error?.message ?? error) };
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length && !shuttingDown) {
      const job = queue.shift();
      if (canceled.has(job.id)) {
        canceled.delete(job.id);
        fail(job.id, 'CANCELLED', 'request was cancelled');
        continue;
      }
      currentJob = job;
      try {
        const result = await handleJob(job);
        if (!canceled.has(job.id)) ok(job.id, result);
        else fail(job.id, 'CANCELLED', 'request was cancelled');
      } catch (error) {
        fail(job.id, error?.code || 'INTERNAL', String(error?.message ?? error), error?.details);
      } finally {
        canceled.delete(job.id);
        hangWaiters.delete(job.id);
        currentJob = null;
      }
    }
  } finally {
    pumping = false;
  }
  if (shuttingDown || stdinEnded) {
    process.exit(0);
  }
  if (!queue.length) scheduleIdle();
}

function statusInfo() {
  return {
    state: loaded ? 'ready' : loadingPromise ? 'loading' : lastError ? 'error' : 'idle',
    loaded,
    pid: process.pid,
    model: loaded
      ? {
        modelId: 'fake/test-model',
        dimensions: config.dimensions,
        maxTokens: 512,
        pooling: 'mean',
        normalization: 'l2',
        queryPrefix: 'query: ',
        passagePrefix: 'passage: ',
        threadCount: config.threadCount ?? null,
      }
      : null,
    config: { ...config },
    memory: { rssMB: Math.round(process.memoryUsage().rss / 1048576) },
    loadCount,
    unloadCount,
    queueDepth: queue.length,
    inFlight: currentJob ? currentJob.method : null,
    lastError,
  };
}

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    fail(null, 'INVALID_JSON', 'invalid JSON request line');
    return;
  }
  if (message.type === 'config') {
    config = { ...config, ...(message.config || {}) };
    return;
  }
  if (message.type === 'cancel') {
    const target = message.id;
    canceled.add(target);
    const waiter = hangWaiters.get(target);
    if (waiter) {
      hangWaiters.delete(target);
      waiter(Object.assign(new Error('request was cancelled'), { code: 'CANCELLED' }));
    }
    const index = queue.findIndex((job) => job.id === target);
    if (index >= 0) {
      const [job] = queue.splice(index, 1);
      fail(job.id, 'CANCELLED', 'request was cancelled');
      canceled.delete(job.id);
    }
    return;
  }
  const id = message.id ?? null;
  const method = message.method;
  if (method === 'status') {
    ok(id, statusInfo());
    return;
  }
  if (method === 'shutdown') {
    shuttingDown = true;
    clearIdle();
    ok(id, { shutting_down: true, memory: { rssMB: Math.round(process.memoryUsage().rss / 1048576) } });
    for (const job of queue.splice(0)) {
      const waiter = hangWaiters.get(job.id);
      if (waiter) {
        hangWaiters.delete(job.id);
        waiter(Object.assign(new Error('worker is shutting down'), { code: 'CANCELLED' }));
      }
      fail(job.id, 'CANCELLED', 'worker is shutting down');
    }
    for (const [jobId, waiter] of [...hangWaiters.entries()]) {
      hangWaiters.delete(jobId);
      waiter(Object.assign(new Error('worker is shutting down'), { code: 'CANCELLED' }));
    }
    if (!pumping) process.exit(0);
    return;
  }
  if (method === 'initialize' || method === 'embedQuery' || method === 'embedDocuments') clearIdle();
  if (queue.length >= config.maxQueue) {
    fail(id, 'QUEUE_FULL', `worker queue is full (maxQueue=${config.maxQueue})`, { maxQueue: config.maxQueue });
    return;
  }
  queue.push({ id, method, params: message.params ?? {} });
  pump().catch((error) => {
    process.stderr.write(`fake worker fatal: ${error?.stack ?? error}\n`);
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', handleLine);
rl.on('close', () => {
  stdinEnded = true;
  clearIdle();
  if (!pumping && !currentJob) process.exit(0);
});
