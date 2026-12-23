// Controlled stdio JSONL client for the optional Python document worker.
// No port, no shell, lazy spawn: disabled config never creates a process.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStdioJsonlTransport } from '../../runtime/stdio-transport.js';
import { DOCUMENT_FORMATS as SHARED_DOCUMENT_FORMATS } from '../../../shared/file-eligibility.js';

export const DOCUMENT_WORKER_PROTOCOL = 'amadeus-document-worker-1';
export const DOCUMENT_FORMATS = SHARED_DOCUMENT_FORMATS;

const DEFAULT_WORKER_SRC = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '../../../integrations/document-worker/src');
const DEFAULT_SETTINGS = Object.freeze({
  enabled: false, pythonPath: null, startupTimeoutMs: 15000, timeoutMs: 30000, idleTimeoutMs: 300000
});
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 8192;
const MAX_QUEUE = 16;
const DEFAULT_RESTART_COOLDOWN_MS = 150;
const SHUTDOWN_TIMEOUT_MS = 2000;
const KILL_WAIT_MS = 1000;

// Worker-reported codes from the shared protocol, plus Node-side transport codes.
const KNOWN_ERROR_CODES = new Set([
  'UNAVAILABLE', 'DEPENDENCY_MISSING', 'UNSUPPORTED_FORMAT', 'INVALID_INPUT', 'FILE_CORRUPT',
  'EMPTY_CONTENT', 'NO_TEXT_LAYER', 'EXTENSION_MISMATCH', 'TOO_LARGE', 'OUTPUT_LIMIT',
  'TIMEOUT', 'INTERNAL_ERROR', 'UNKNOWN_METHOD', 'INVALID_JSON',
  'WORKER_EXITED', 'WORKER_TIMEOUT', 'WORKER_START_FAILED', 'WORKER_START_TIMEOUT',
  'WORKER_CLOSED', 'INVALID_WORKER_OUTPUT', 'WORKER_BUSY', 'CANCELLED'
]);

export class DocumentWorkerError extends Error {
  constructor(code, message = undefined) {
    const safeCode = KNOWN_ERROR_CODES.has(code) ? code : 'INTERNAL_ERROR';
    super(message || safeCode);
    this.name = 'DocumentWorkerError';
    this.code = safeCode;
  }
}

const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const clampInt = (value, fallback, min, max) =>
  Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;

export function documentWorkerSettings(cfg) {
  const raw = cfg?.sharedFileIntake?.documentWorker;
  const settings = plainObject(raw) ? raw : {};
  const configured = typeof settings.pythonPath === 'string' ? settings.pythonPath.trim() : '';
  const fromEnv = typeof process.env.AMADEUS_DOCUMENT_PYTHON === 'string'
    ? process.env.AMADEUS_DOCUMENT_PYTHON.trim() : '';
  const pythonPath = configured || fromEnv || 'python';
  return {
    enabled: settings.enabled === true,
    pythonPath,
    startupTimeoutMs: clampInt(settings.startupTimeoutMs, DEFAULT_SETTINGS.startupTimeoutMs, 100, 120000),
    timeoutMs: clampInt(settings.timeoutMs, DEFAULT_SETTINGS.timeoutMs, 100, 300000),
    idleTimeoutMs: clampInt(settings.idleTimeoutMs, DEFAULT_SETTINGS.idleTimeoutMs, 100, 3600000)
  };
}

function validateCommand(command) {
  if (typeof command !== 'string' || !command || command.length > 1024 || /[\x00-\x1f]/.test(command)) {
    throw new DocumentWorkerError('WORKER_START_FAILED', 'invalid python interpreter configuration');
  }
}

function validatedErrorPayload(error) {
  if (!plainObject(error) || typeof error.code !== 'string' || !error.code) {
    return new DocumentWorkerError('INVALID_WORKER_OUTPUT', 'invalid worker error frame');
  }
  return new DocumentWorkerError(KNOWN_ERROR_CODES.has(error.code) ? error.code : 'INTERNAL_ERROR');
}

function validateConvertResult(result, expectedFormat) {
  if (!plainObject(result)) return [null, 'convert result must be an object'];
  if (result.format !== expectedFormat) return [null, 'convert result format mismatch'];
  if (typeof result.text !== 'string') return [null, 'convert result text must be a string'];
  if (typeof result.truncated !== 'boolean') return [null, 'convert result truncated must be boolean'];
  if (result.warnings !== undefined && (!Array.isArray(result.warnings)
    || result.warnings.some(item => typeof item !== 'string'))) {
    return [null, 'convert result warnings must be a string array'];
  }
  if (result.metadata !== undefined && !plainObject(result.metadata)) {
    return [null, 'convert result metadata must be an object'];
  }
  if (result.chars !== undefined && (!Number.isSafeInteger(result.chars) || result.chars < 0)) {
    return [null, 'convert result chars must be a non-negative integer'];
  }
  return [{
    format: result.format,
    text: result.text,
    truncated: result.truncated,
    warnings: result.warnings ?? [],
    metadata: result.metadata ?? {},
    ...(result.chars !== undefined ? { chars: result.chars } : {})
  }, null];
}

const EXTRACT_SEGMENT_KINDS = new Set(['page', 'section', 'paragraph', 'table', 'row', 'slide']);
const COLUMN_LETTERS = /^[A-Z]{1,3}$/;

export function validateExtractResult(result, expectedFormat) {
  if (!plainObject(result)) return [null, 'extract result must be an object'];
  if (result.format !== expectedFormat) return [null, 'extract result format mismatch'];
  if (typeof result.parserVersion !== 'string' || !result.parserVersion || result.parserVersion.length > 64) {
    return [null, 'extract result parserVersion must be a short string'];
  }
  if (typeof result.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(result.contentSha256)) {
    return [null, 'extract result contentSha256 must be a hex sha256'];
  }
  if (!Array.isArray(result.segments)) return [null, 'extract result segments must be an array'];
  const segments = [];
  for (let index = 0; index < result.segments.length; index++) {
    const raw = result.segments[index];
    if (!plainObject(raw)) return [null, 'extract segment must be an object'];
    if (!Number.isSafeInteger(raw.index) || raw.index !== index) return [null, 'extract segment index mismatch'];
    if (typeof raw.kind !== 'string' || !EXTRACT_SEGMENT_KINDS.has(raw.kind)) {
      return [null, 'extract segment kind is invalid'];
    }
    if (!plainObject(raw.locator)) return [null, 'extract segment locator must be an object'];
    if (typeof raw.text !== 'string') return [null, 'extract segment text must be a string'];
    if (!Number.isSafeInteger(raw.chars) || raw.chars < 0) return [null, 'extract segment chars must be a non-negative integer'];
    let headingPath;
    if (raw.headingPath !== undefined) {
      if (!Array.isArray(raw.headingPath) || raw.headingPath.length > 64
        || raw.headingPath.some(item => typeof item !== 'string')) {
        return [null, 'extract segment headingPath must be a string array'];
      }
      headingPath = raw.headingPath.slice();
    }
    let cells;
    if (raw.cells !== undefined) {
      if (!Array.isArray(raw.cells) || raw.cells.length > 200000) return [null, 'extract segment cells must be an array'];
      cells = [];
      for (const cell of raw.cells) {
        if (!plainObject(cell) || typeof cell.col !== 'string' || !COLUMN_LETTERS.test(cell.col)
          || typeof cell.value !== 'string') {
          return [null, 'extract segment cell is invalid'];
        }
        cells.push({ col: cell.col, value: cell.value });
      }
    }
    if (raw.meta !== undefined && !plainObject(raw.meta)) return [null, 'extract segment meta must be an object'];
    segments.push({
      index: raw.index,
      kind: raw.kind,
      locator: raw.locator,
      text: raw.text,
      chars: raw.chars,
      ...(headingPath !== undefined ? { headingPath } : {}),
      ...(cells !== undefined ? { cells } : {}),
      ...(raw.meta !== undefined ? { meta: raw.meta } : {})
    });
  }
  if (!plainObject(result.structure)) return [null, 'extract result structure must be an object'];
  if (!Array.isArray(result.warnings) || result.warnings.some(item => typeof item !== 'string')) {
    return [null, 'extract result warnings must be a string array'];
  }
  if (!plainObject(result.metadata)) return [null, 'extract result metadata must be an object'];
  if (!Number.isSafeInteger(result.chars) || result.chars < 0) {
    return [null, 'extract result chars must be a non-negative integer'];
  }
  if (typeof result.complete !== 'boolean') return [null, 'extract result complete must be boolean'];
  return [{
    format: result.format,
    parserVersion: result.parserVersion,
    contentSha256: result.contentSha256,
    segments,
    structure: result.structure,
    warnings: result.warnings.slice(),
    metadata: result.metadata,
    chars: result.chars,
    complete: result.complete
  }, null];
}

export class DocumentWorkerClient {
  constructor({
    getConfig,
    spawnImpl = null,
    workerSrc = DEFAULT_WORKER_SRC,
    env = process.env,
    now = Date.now,
    restartCooldownMs = DEFAULT_RESTART_COOLDOWN_MS
  } = {}) {
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.spawnImpl = spawnImpl;
    this.workerSrc = path.resolve(workerSrc);
    this.env = env;
    this.now = now;
    this.restartCooldownMs = clampInt(restartCooldownMs, DEFAULT_RESTART_COOLDOWN_MS, 0, 5000);
    this.closed = false;
    this.closePromise = null;
    this.worker = null;
    this.starting = null;
    this.stopping = null;
    this.queue = [];
    this.running = null;
    this.pumping = false;
    this.pumpingPromise = null;
    this.seq = 0;
    this.spawnCount = 0;
    this.lastFailureAt = -Infinity;
    this.idleTimer = null;
  }

  get pid() { return this.worker?.child?.pid ?? null; }
  get started() { return this.worker?.ready === true; }
  stderrTail(maxChars = MAX_STDERR_BYTES) {
    const transport = this.worker?.child;
    if (!transport) return '';
    const text = transport.stderrTail(MAX_STDERR_BYTES);
    return maxChars > 0 ? text.slice(-maxChars) : text;
  }

  settings() { return documentWorkerSettings(this.getConfig()); }

  nextRequestId(method) {
    this.seq += 1;
    return `doc-${this.seq}-${method}`;
  }

  convert(params = {}, options = {}) {
    if (!plainObject(params)) return Promise.reject(new DocumentWorkerError('INVALID_INPUT'));
    const { inputPath, format, maxChars, fileName } = params;
    if (typeof inputPath !== 'string' || !path.isAbsolute(inputPath) || inputPath.includes('\0')
      || !DOCUMENT_FORMATS.includes(format)
      || !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > 20000
      || (fileName !== undefined && (typeof fileName !== 'string' || !fileName || fileName.length > 200
        || fileName.includes('\0')))) {
      return Promise.reject(new DocumentWorkerError('INVALID_INPUT'));
    }
    const clean = { inputPath, format, maxChars };
    if (fileName !== undefined) clean.fileName = fileName;
    return this.request('convert', clean, options);
  }

  extract(params = {}, options = {}) {
    if (!plainObject(params)) return Promise.reject(new DocumentWorkerError('INVALID_INPUT'));
    if (Object.keys(params).some(key => !['inputPath', 'format', 'fileName'].includes(key))) {
      return Promise.reject(new DocumentWorkerError('INVALID_INPUT'));
    }
    const { inputPath, format, fileName } = params;
    if (typeof inputPath !== 'string' || !path.isAbsolute(inputPath) || inputPath.includes('\0')
      || !DOCUMENT_FORMATS.includes(format)
      || (fileName !== undefined && (typeof fileName !== 'string' || !fileName || fileName.length > 200
        || fileName.includes('\0')))) {
      return Promise.reject(new DocumentWorkerError('INVALID_INPUT'));
    }
    const clean = { inputPath, format };
    if (fileName !== undefined) clean.fileName = fileName;
    return this.request('extract', clean, options);
  }

  health(options = {}) { return this.request('health', {}, options); }
  capabilities(options = {}) { return this.request('capabilities', {}, options); }

  request(method, params = {}, { signal = null, timeoutMs = undefined } = {}) {
    if (this.closed) return Promise.reject(new DocumentWorkerError('WORKER_CLOSED'));
    if (!['health', 'capabilities', 'convert', 'extract'].includes(method)) {
      return Promise.reject(new DocumentWorkerError('UNKNOWN_METHOD'));
    }
    if (!plainObject(params)) return Promise.reject(new DocumentWorkerError('INVALID_INPUT'));
    const settings = this.settings();
    if (!settings.enabled) return Promise.reject(new DocumentWorkerError('UNAVAILABLE'));
    if (this.queue.length + (this.running ? 1 : 0) >= MAX_QUEUE) {
      return Promise.reject(new DocumentWorkerError('WORKER_BUSY'));
    }
    const effectiveTimeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 1
      ? timeoutMs : settings.timeoutMs;
    return new Promise((resolve, reject) => {
      const job = {
        id: this.nextRequestId(method), method, params, timeoutMs: effectiveTimeout, signal,
        settled: false, sent: false, resolve, reject, onAbort: null
      };
      if (signal?.aborted) {
        job.settled = true;
        reject(new DocumentWorkerError('CANCELLED'));
        return;
      }
      if (signal) {
        job.onAbort = () => this.#onJobAbort(job);
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      this.#clearIdle();
      this.queue.push(job);
      this.#startPump();
    });
  }

  #settle(job, error, result) {
    if (!job || job.settled) return;
    job.settled = true;
    if (job.onAbort && job.signal) {
      try { job.signal.removeEventListener('abort', job.onAbort); } catch { /* ignore */ }
      job.onAbort = null;
    }
    if (error) job.reject(error);
    else job.resolve(result);
  }

  #onJobAbort(job) {
    if (!job || job.settled) return;
    const cancelled = new DocumentWorkerError('CANCELLED');
    if (!job.sent) {
      // Queued or still waiting for startup: cancel just this job, never touch the worker.
      this.#settle(job, cancelled);
      return;
    }
    const w = this.worker;
    if (w && w.request?.job === job) {
      // Active conversion: terminate the worker; queued requests may restart it.
      this.#failWorker(w, cancelled, { failQueue: false, cooldown: true });
    } else {
      this.#settle(job, cancelled);
    }
  }

  #startPump() {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    this.pumpingPromise = (async () => {
      try {
        while (!this.closed) {
          if (this.stopping) { await this.stopping; continue; }
          const job = this.queue.shift();
          if (!job) break;
          if (job.settled) continue;
          this.running = job;
          try {
            await this.#waitCooldown(job);
            if (job.settled) continue;
            const worker = await this.#ensureWorker();
            if (job.settled) continue;
            const result = await this.#executeJob(worker, job);
            this.#settle(job, null, result);
          } catch (error) {
            const safe = error instanceof DocumentWorkerError
              ? error : new DocumentWorkerError('INTERNAL_ERROR');
            this.#settle(job, safe);
          } finally {
            this.running = null;
          }
        }
      } finally {
        this.pumping = false;
        this.pumpingPromise = null;
        if (!this.closed && this.queue.length && !this.stopping) this.#startPump();
        else if (!this.closed && this.worker?.ready && !this.running && !this.queue.length) {
          this.#scheduleIdle();
        }
      }
    })();
  }

  async #waitCooldown(job) {
    const cooldown = this.restartCooldownMs;
    if (!(cooldown > 0)) return;
    const remaining = this.lastFailureAt + cooldown - this.now();
    if (remaining <= 0) return;
    await new Promise((resolve, reject) => {
      let done = false;
      const finish = (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        job.signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve();
      };
      const onAbort = () => finish(new DocumentWorkerError('CANCELLED'));
      const timer = setTimeout(() => finish(), Math.max(1, remaining));
      timer.unref?.();
      if (job.signal) {
        if (job.signal.aborted) return onAbort();
        job.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async #ensureWorker() {
    if (this.starting) return await this.starting;
    if (this.worker?.ready && !this.worker.settled) return this.worker;
    if (this.stopping) await this.stopping;
    if (this.starting) return await this.starting;
    if (this.worker?.ready && !this.worker.settled) return this.worker;
    const settings = this.settings();
    if (!settings.enabled) throw new DocumentWorkerError('UNAVAILABLE');
    const startPromise = this.#spawnWorker(settings);
    this.starting = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.starting === startPromise) this.starting = null;
    }
  }

  #buildEnv() {
    const pythonPath = [this.workerSrc, this.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
    return {
      ...this.env,
      PYTHONPATH: pythonPath,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1'
    };
  }

  #spawnWorker(settings) {
    return new Promise((resolve, reject) => {
      try {
        validateCommand(settings.pythonPath);
      } catch {
        this.lastFailureAt = this.now();
        reject(new DocumentWorkerError('WORKER_START_FAILED'));
        return;
      }
      this.spawnCount += 1;
      const w = {
        id: this.spawnCount,
        child: null,
        ready: false,
        readyInfo: null,
        exited: false,
        exitInfo: null,
        settled: false,
        expectedStop: false,
        request: null,
        startTimer: null,
        startResolve: resolve,
        startReject: reject
      };
      let transport;
      try {
        transport = createStdioJsonlTransport({
          command: settings.pythonPath,
          args: ['-m', 'amadeus_document_worker', 'worker'],
          spawnOptions: {
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: this.#buildEnv(),
            cwd: undefined
          },
          ...(this.spawnImpl ? { spawnImpl: this.spawnImpl } : {}),
          maxLineBytes: MAX_LINE_CHARS,
          stderrTailBytes: MAX_STDERR_BYTES,
          stderrMaxLines: 30,
          onLine: (line) => {
            if (w.settled || w.expectedStop) return;
            this.#onLine(w, line);
          },
          onProtocolError: () => {
            if (w.settled || w.expectedStop) return;
            this.#protocolFailure(w, 'worker stdout exceeded transport bounds');
          },
          onError: (_error, meta) => {
            if (w.settled) return;
            if (meta?.phase === 'stdin') {
              this.#failWorker(w, new DocumentWorkerError('WORKER_EXITED'), { failQueue: true });
            } else if (meta?.phase === 'spawn') {
              w.exited = true;
              this.#failWorker(w, new DocumentWorkerError('WORKER_START_FAILED'), { failQueue: true });
            }
          },
          onExit: (info) => {
            w.exited = true;
            w.exitInfo = { code: info.code ?? null, signal: info.signal ?? null };
            if (!w.settled && !w.expectedStop) {
              this.#failWorker(w, (info.spawnFailed || !w.ready)
                ? new DocumentWorkerError('WORKER_START_FAILED')
                : new DocumentWorkerError('WORKER_EXITED'), { failQueue: true });
            } else if (w.request && !w.expectedStop) {
              this.#failWorker(w, new DocumentWorkerError('WORKER_EXITED'), { failQueue: true });
            }
          },
        });
      } catch {
        this.lastFailureAt = this.now();
        reject(new DocumentWorkerError('WORKER_START_FAILED'));
        return;
      }
      w.child = transport;
      this.worker = w;

      w.startTimer = setTimeout(() => {
        if (w.ready || w.settled) return;
        this.#failWorker(w, new DocumentWorkerError('WORKER_START_TIMEOUT'), { failQueue: true });
      }, settings.startupTimeoutMs);
      w.startTimer.unref?.();

      if (!transport.child?.stdout || !transport.child?.stderr || !transport.child?.stdin) {
        this.#failWorker(w, new DocumentWorkerError('WORKER_START_FAILED'), { failQueue: true });
      }
    });
  }

  #onLine(w, line) {
    let frame;
    try { frame = JSON.parse(line); } catch {
      this.#protocolFailure(w, 'worker stdout emitted non-JSON output');
      return;
    }
    if (!plainObject(frame)) {
      this.#protocolFailure(w, 'worker stdout frame must be an object');
      return;
    }
    if (!w.ready) {
      if (frame.event === 'ready' && frame.protocol === DOCUMENT_WORKER_PROTOCOL
        && plainObject(frame.capabilities) && Number.isSafeInteger(frame.pid) && frame.pid >= 0) {
        w.ready = true;
        w.readyInfo = Object.freeze({
          protocol: frame.protocol,
          capabilities: frame.capabilities,
          pid: frame.pid
        });
        if (w.startTimer) { clearTimeout(w.startTimer); w.startTimer = null; }
        this.lastFailureAt = -Infinity;
        w.startResolve(w);
        return;
      }
      if (frame.event === 'error' && frame.ok === false && frame.error) {
        const failure = validatedErrorPayload(frame.error);
        this.#failWorker(w, failure, { failQueue: true, cooldown: true });
        return;
      }
      if (frame.event === 'error' && frame.ok === false) {
        this.#failWorker(w, new DocumentWorkerError('WORKER_START_FAILED'), { failQueue: true, cooldown: true });
        return;
      }
      this.#protocolFailure(w, 'invalid worker startup frame');
      return;
    }
    if (typeof frame.id !== 'string' || !frame.id) {
      this.#protocolFailure(w, 'worker response lacks request id');
      return;
    }
    const active = w.request;
    if (!active || frame.id !== active.id) {
      this.#protocolFailure(w, 'worker response id does not match the active request');
      return;
    }
    if (frame.ok === true && Object.hasOwn(frame, 'result')) {
      let result = frame.result;
      if (active.method === 'convert') {
        const [validated, error] = validateConvertResult(result, active.params.format);
        if (error) { this.#protocolFailure(w, error); return; }
        result = validated;
      } else if (active.method === 'extract') {
        const [validated, error] = validateExtractResult(result, active.params.format);
        if (error) { this.#protocolFailure(w, error); return; }
        result = validated;
      } else if (!plainObject(result)) {
        this.#protocolFailure(w, 'worker result must be an object');
        return;
      }
      if (w.request) { clearTimeout(w.request.timer); w.request = null; }
      active.resolve(result);
      return;
    }
    if (frame.ok === false && plainObject(frame.error) && typeof frame.error.code === 'string'
      && frame.error.code && typeof frame.error.message === 'string') {
      if (w.request) { clearTimeout(w.request.timer); w.request = null; }
      active.reject(validatedErrorPayload(frame.error));
      return;
    }
    this.#protocolFailure(w, 'malformed worker response frame');
  }

  #protocolFailure(w, _reason) {
    this.#failWorker(w, new DocumentWorkerError('INVALID_WORKER_OUTPUT'), { failQueue: true });
  }

  #failWorker(w, error, { failQueue = true, cooldown = true } = {}) {
    if (w.settled) return;
    w.settled = true;
    if (w.startTimer) { clearTimeout(w.startTimer); w.startTimer = null; }
    if (this.worker === w) this.worker = null;
    if (cooldown) this.lastFailureAt = this.now();
    // Reject startup first so an awaiting #ensureWorker cannot resolve a dead worker.
    try { w.startReject(error); } catch { /* ignore */ }
    if (w.request) {
      const active = w.request;
      w.request = null;
      clearTimeout(active.timer);
      active.reject(error);
    }
    if (failQueue) {
      const pending = this.queue.splice(0);
      for (const job of pending) this.#settle(job, error);
    }
    this.#clearIdle();
    try { w.child?.closeStdin?.(); } catch { /* ignore */ }
    if (w.child) {
      // Failure cleanup cannot block the synchronous caller, but the transport
      // still awaits the real owned process exit and cleans listeners.
      w.child.dispose({ timeoutMs: 100, force: true }).catch(() => {});
    }
  }

  async #executeJob(w, job) {
    if (!w.ready || w.settled) throw new DocumentWorkerError('WORKER_EXITED');
    if (this.worker !== w) throw new DocumentWorkerError('WORKER_EXITED');
    if (job.settled) throw new DocumentWorkerError('CANCELLED');
    return await new Promise((resolve, reject) => {
      const active = {
        id: job.id,
        method: job.method,
        params: job.params,
        job,
        resolve,
        reject,
        timer: null
      };
      w.request = active;
      job.sent = true;
      active.timer = setTimeout(() => {
        if (w.request !== active || w.settled) return;
        this.#failWorker(w, new DocumentWorkerError('WORKER_TIMEOUT'), { failQueue: false, cooldown: true });
      }, job.timeoutMs);
      let line;
      try {
        line = `${JSON.stringify({ id: job.id, method: job.method, params: job.params })}\n`;
      } catch {
        w.request = null;
        clearTimeout(active.timer);
        job.sent = false;
        reject(new DocumentWorkerError('INVALID_INPUT'));
        return;
      }
      if (!w.child?.writable) {
        w.request = null;
        clearTimeout(active.timer);
        job.sent = false;
        reject(new DocumentWorkerError('WORKER_EXITED'));
        return;
      }
      try {
        w.child.writeLine(line).catch(() => {
          if (w.request !== active || w.settled) return;
          this.#failWorker(w, new DocumentWorkerError('WORKER_EXITED'), { failQueue: true });
        });
      } catch {
        w.request = null;
        clearTimeout(active.timer);
        job.sent = false;
        reject(new DocumentWorkerError('WORKER_EXITED'));
      }
    });
  }

  #clearIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  #scheduleIdle() {
    this.#clearIdle();
    if (this.closed || this.stopping || this.running || this.queue.length || !this.worker?.ready) return;
    const { idleTimeoutMs } = this.settings();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.#beginIdleStop();
    }, idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  #beginIdleStop() {
    if (this.closed || this.stopping || this.running || this.queue.length) return;
    const w = this.worker;
    if (!w) return;
    const stop = this.#gracefulStop(w).catch(() => {});
    const wrapped = stop.finally(() => {
      if (this.stopping === wrapped) this.stopping = null;
      if (!this.closed && this.queue.length) this.#startPump();
    });
    this.stopping = wrapped;
    return wrapped;
  }

  async #gracefulStop(w) {
    const transport = w.child;
    if (w.settled) {
      if (transport) {
        if (!w.exited) {
          await transport.stop({ timeoutMs: KILL_WAIT_MS, force: true }).catch(() => null);
        } else {
          await transport.waitForExit(KILL_WAIT_MS).catch(() => false);
        }
        try { await transport.dispose({ timeoutMs: 200, force: true }); } catch { /* ignore */ }
      }
      return;
    }
    const hadActive = Boolean(w.request);
    w.expectedStop = true;
    w.settled = true;
    if (w.startTimer) { clearTimeout(w.startTimer); w.startTimer = null; }
    if (this.worker === w) this.worker = null;
    try { w.startReject(new DocumentWorkerError('WORKER_CLOSED')); } catch { /* ignore */ }
    if (w.request) {
      const active = w.request;
      w.request = null;
      clearTimeout(active.timer);
      active.reject(new DocumentWorkerError('WORKER_CLOSED'));
    }
    if (!transport) return;
    if (hadActive) {
      const first = await transport.stop({ timeoutMs: KILL_WAIT_MS, force: false }).catch(() => null);
      if (!first?.exited && !w.exited) {
        await transport.stop({ timeoutMs: KILL_WAIT_MS, force: true }).catch(() => null);
      }
    } else if (!w.ready) {
      await transport.stop({ timeoutMs: KILL_WAIT_MS, force: true }).catch(() => null);
    } else {
      try {
        if (w.ready && !w.exited && transport.writable) {
          const id = this.nextRequestId('shutdown');
          transport.writeLineSync(JSON.stringify({ id, method: 'shutdown', params: {} }));
        }
        transport.closeStdin();
      } catch { /* ignore */ }
      const exited = await this.#waitExit(w, SHUTDOWN_TIMEOUT_MS);
      if (!exited && !w.exited) {
        await transport.stop({ timeoutMs: KILL_WAIT_MS, force: true }).catch(() => null);
        await this.#waitExit(w, KILL_WAIT_MS);
      }
    }
    try { transport.clearStderr(); } catch { /* ignore */ }
    try { await transport.dispose({ timeoutMs: 200, force: true }); } catch { /* ignore */ }
  }

  async #waitExit(w, timeoutMs) {
    if (w.exited) return true;
    if (!w.child) return true;
    try {
      return await w.child.waitForExit(Math.max(1, timeoutMs));
    } catch {
      return Boolean(w.exited);
    }
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.#clearIdle();
    const closeError = new DocumentWorkerError('WORKER_CLOSED');
    for (const job of this.queue.splice(0)) this.#settle(job, closeError);
    if (this.running && !this.running.sent) this.#settle(this.running, closeError);
    this.closePromise = (async () => {
      const w = this.worker;
      if (w) await this.#gracefulStop(w).catch(() => {});
      if (this.stopping) await this.stopping.catch(() => {});
      if (this.pumpingPromise) await this.pumpingPromise.catch(() => {});
      // A start promise could still be pending without a worker reference; settle it.
      if (this.starting) {
        try { await this.starting; } catch { /* ignore */ }
      }
    })();
    return this.closePromise;
  }
}

export function createDocumentWorkerClient(options = {}) {
  return new DocumentWorkerClient(options);
}
