// TA-01 Phase 02 · Agent E · stdio JSONL Worker 客户端
// - UTF-8 行分隔 JSON；请求 id 与响应 id 关联（支持乱序/并发）。
// - 启动 ready/error 事件、模型缺失非零退出、异常退出、超时/关闭都有结构化错误，绝不挂起。
import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  LabError, PROTOCOL_VERSION, buildEmbedParams, buildSimilarityParams,
  checkEmbedResponse, checkSimilarityResponse, checkWorkerErrorFrame, checkWorkerHealth,
  checkWorkerReady, extractErrorPayload,
} from './protocol.mjs';

function asErrorPayload(error) {
  if (error && typeof error.toJSON === 'function') return error.toJSON();
  if (error && typeof error === 'object') return { ...error, message: String(error.message ?? error) };
  return { message: String(error) };
}

export class LabWorkerClient {
  constructor({
    command = 'python',
    args = [],
    cwd = undefined,
    env = process.env,
    readyTimeoutMs = 30000,
    requestTimeoutMs = 30000,
    shutdownTimeoutMs = 5000,
    maxStderrBytes = 8192,
  } = {}) {
    this.command = command;
    this.args = Array.isArray(args) ? [...args] : [];
    this.cwd = cwd;
    this.env = env;
    this.readyTimeoutMs = Number(readyTimeoutMs);
    this.requestTimeoutMs = Number(requestTimeoutMs);
    this.shutdownTimeoutMs = Number(shutdownTimeoutMs);
    this.maxStderrBytes = Number(maxStderrBytes);

    this.child = null;
    this.readyInfo = null;
    this.readyPromise = null;
    this._readyPending = false;
    this._resolveReady = null;
    this._rejectReady = null;
    this.started = false;
    this.closed = false;
    this.exited = false;
    this.exitInfo = null;
    this.exitWaiters = [];
    this.startError = null;
    this.stderrChunks = [];
    this.stderrBytes = 0;
    this.stdoutBuffer = '';
    this.pending = new Map();
    this.unmatchedFrames = [];
    this.seq = 0;
    this._readyTimer = null;
    this._killTimer = null;
  }

  get pid() { return this.child?.pid ?? null; }

  nextRequestId(method = 'req') {
    this.seq += 1;
    return `w-${this.seq}-${method}`;
  }

  start() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
      this._readyPending = true;
    });
    this.readyPromise.catch(() => {}); // 防止调用方尚未 await 时出现 unhandled rejection
    this.#spawn();
    return this.readyPromise;
  }

  #spawn() {
    let child;
    try {
      child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      const failure = new LabError('SPAWN_FAILED', `failed to spawn worker command ${this.command}: ${error?.message ?? error}`, {
        transport: 'worker', cause: error, details: { command: this.command, args: this.args },
      });
      this.startError = failure;
      this.exited = true;
      this.exitInfo = { code: null, signal: null, error: failure.message };
      this.#rejectStart(failure);
      this.#resolveExitWaiters();
      return;
    }
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', chunk => this.#onStdout(chunk));
    child.stderr.on('data', chunk => this.#captureStderr(chunk));
    child.stdin.on('error', error => {
      const failure = this.exited
        ? new LabError('WORKER_EXITED', `worker stdin is closed (exit code ${this.exitInfo?.code ?? 'unknown'})`, { transport: 'worker', details: { ...this.exitInfo, stderrTail: this.stderrTail() }, cause: error })
        : new LabError('WORKER_IO_ERROR', `failed to write to worker stdin: ${error?.message ?? error}`, { transport: 'worker', cause: error });
      this.#failAll(failure);
    });
    child.on('error', error => {
      const failure = new LabError('SPAWN_FAILED', `failed to start worker (${this.command}): ${error?.message ?? error}`, {
        transport: 'worker', cause: error, details: { command: this.command, args: this.args, stderrTail: this.stderrTail() },
      });
      this.startError = failure;
      if (!this.exited) {
        this.exited = true;
        this.exitInfo = { code: null, signal: null, error: failure.message };
        this.#resolveExitWaiters();
      }
      this.#rejectStart(failure);
      this.#failAll(failure);
    });
    child.on('close', (code, signal) => {
      const alreadyExited = this.exited;
      if (!alreadyExited) {
        this.exited = true;
        this.exitInfo = { code, signal, at: Date.now() };
      } else if (this.exitInfo && this.exitInfo.code === null && this.exitInfo.signal === null && !this.exitInfo.error) {
        this.exitInfo = { ...this.exitInfo, code, signal };
      }
      this.started = false;
      const failure = alreadyExited && this.startError
        ? this.startError
        : new LabError('WORKER_EXITED', `worker exited (code=${code}, signal=${signal ?? 'none'}) before completing pending requests`, {
          transport: 'worker',
          details: { code, signal, stderrTail: this.stderrTail() },
        });
      this.#rejectStart(failure);
      this.#failAll(failure);
      this.#resolveExitWaiters();
    });

    child.stdin.setDefaultEncoding('utf8');
    const readyTimer = setTimeout(() => {
      if (this.started) return;
      const failure = new LabError('WORKER_TIMEOUT', `worker did not emit ready event within ${this.readyTimeoutMs}ms`, {
        transport: 'worker', details: { stderrTail: this.stderrTail(), pid: this.pid },
      });
      this.startError = failure;
      this.#rejectStart(failure);
      this.#failAll(failure);
      this.terminate().catch(() => {});
    }, Math.max(1, this.readyTimeoutMs));
    this._readyTimer = readyTimer;
  }

  #captureStderr(chunk) {
    const text = String(chunk);
    this.stderrChunks.push(text);
    this.stderrBytes += Buffer.byteLength(text, 'utf8');
    while (this.stderrBytes > this.maxStderrBytes && this.stderrChunks.length > 1) {
      const removed = this.stderrChunks.shift();
      this.stderrBytes -= Buffer.byteLength(removed, 'utf8');
    }
  }

  stderrTail(maxChars = 1000) {
    const text = this.stderrChunks.join('');
    return maxChars > 0 ? text.slice(-maxChars) : text;
  }

  #rejectStart(error) {
    if (this._readyTimer) { clearTimeout(this._readyTimer); this._readyTimer = null; }
    if (!this._readyPending) return;
    this._readyPending = false;
    const reject = this._rejectReady;
    this._rejectReady = null;
    this._resolveReady = null;
    reject?.(error);
  }

  #resolveStart(info) {
    if (this._readyTimer) { clearTimeout(this._readyTimer); this._readyTimer = null; }
    if (!this._readyPending) return;
    this._readyPending = false;
    const resolve = this._resolveReady;
    this._resolveReady = null;
    this._rejectReady = null;
    resolve?.(info);
  }

  #scheduleKillIfAlive(delayMs) {
    if (this._killTimer) clearTimeout(this._killTimer);
    this._killTimer = setTimeout(() => {
      this._killTimer = null;
      if (!this.exited) {
        try { this.child?.kill(); } catch { /* ignore */ }
      }
    }, Math.max(50, delayMs));
    this._killTimer.unref?.();
  }

  #onStdout(chunk) {
    this.stdoutBuffer += String(chunk);
    // 有界保护：单行异常超大时直接按协议错误处理，避免无限缓冲。
    if (this.stdoutBuffer.length > 64 * 1024 * 1024) {
      this.#protocolFailure('worker stdout exceeded 64 MiB without a newline');
      return;
    }
    let newlineIndex;
    while ((newlineIndex = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line.trim()) continue;
      this.#onLine(line);
    }
  }

  #onLine(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      this.#protocolFailure(`worker stdout emitted non-JSON line: ${line.slice(0, 160)}`);
      return;
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      this.#protocolFailure('worker stdout frame must be a JSON object');
      return;
    }
    if (!this.started) {
      if (frame.event === 'ready') {
        const errors = checkWorkerReady(frame);
        if (errors.length) {
          const failure = new LabError('INVALID_WORKER_OUTPUT', `worker ready event violates ${PROTOCOL_VERSION}: ${errors.join('; ')}`, { transport: 'worker' });
          this.startError = failure;
          this.#rejectStart(failure);
          this.#protocolFailure(failure.message, failure);
          return;
        }
        this.started = true;
        this.readyInfo = { ...frame, protocol: PROTOCOL_VERSION };
        this.#resolveStart(this.readyInfo);
        return;
      }
      if (frame.event === 'error' || frame.ok === false || frame.error) {
        const frameErrors = checkWorkerErrorFrame({ ok: false, error: frame.error });
        const payload = frameErrors.length
          ? { code: 'WORKER_START_FAILED', message: line.slice(0, 300), details: null }
          : extractErrorPayload({ error: frame.error }, 'WORKER_START_FAILED', 'worker startup failed');
        const failure = new LabError(payload.code, payload.message, {
          transport: 'worker', details: { ...(payload.details ?? {}), stderrTail: this.stderrTail() },
        });
        this.startError = failure;
        this.#rejectStart(failure);
        this.#failAll(failure);
        // 启动失败事件后进程通常自行以非零退出；若迟迟不退则兜底回收，避免孤儿进程。
        this.#scheduleKillIfAlive(Math.min(this.shutdownTimeoutMs, 3000));
        return;
      }
      const failure = new LabError('INVALID_WORKER_OUTPUT', `unexpected worker frame before ready: ${line.slice(0, 160)}`, { transport: 'worker' });
      this.startError = failure;
      this.#rejectStart(failure);
      this.#protocolFailure(failure.message, failure);
      return;
    }
    // ready 之后：协议响应必须带 id（worker 对坏 JSON 会回 id:null 的错误帧）。
    if (!Object.hasOwn(frame, 'id')) {
      this.#protocolFailure(`worker output frame lacks id: ${line.slice(0, 160)}`);
      return;
    }
    const requestId = frame.id;
    const entry = this.pending.get(requestId);
    if (!entry) {
      this.unmatchedFrames.push(frame);
      if (this.unmatchedFrames.length > 32) this.unmatchedFrames.shift();
      return;
    }
    this.pending.delete(requestId);
    if (frame.ok === false || frame.error) {
      const payload = extractErrorPayload(frame, 'WORKER_ERROR', 'worker request failed');
      entry.reject(new LabError(payload.code, payload.message, {
        requestId, transport: 'worker', details: payload.details,
      }));
    } else {
      entry.resolve(frame);
    }
  }

  #protocolFailure(message, error = null) {
    const failure = error ?? new LabError('INVALID_WORKER_OUTPUT', message, {
      transport: 'worker', details: { stderrTail: this.stderrTail() },
    });
    this.startError = this.startError ?? failure;
    this.#rejectStart(failure);
    this.#failAll(failure);
    try { this.child?.kill(); } catch { /* ignore */ }
  }

  #failAll(error) {
    if (!this.pending.size) return;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) entry.reject(error);
  }

  #resolveExitWaiters() {
    const waiters = this.exitWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  #settleReject(requestId, error) {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    entry.reject(error);
  }

  async request(method, params = {}, { timeoutMs = this.requestTimeoutMs, id = undefined } = {}) {
    await this.start();
    if (this.closed) throw new LabError('WORKER_CLOSED', 'worker client is closed', { transport: 'worker' });
    if (this.exited) {
      throw new LabError('WORKER_EXITED', `worker is not running (exit code ${this.exitInfo?.code ?? 'unknown'})`, {
        transport: 'worker', details: { ...this.exitInfo, stderrTail: this.stderrTail() },
      });
    }
    const requestId = id ?? this.nextRequestId(method);
    if (this.pending.has(requestId)) throw new LabError('INVALID_INPUT', `duplicate worker request id: ${requestId}`, { requestId, transport: 'worker' });
    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(requestId)) return;
        this.pending.delete(requestId);
        reject(new LabError('TIMEOUT', `worker request ${requestId} (${method}) timed out after ${effectiveTimeout}ms`, {
          requestId, transport: 'worker',
        }));
      }, Math.max(1, effectiveTimeout));
      this.pending.set(requestId, {
        resolve: frame => { clearTimeout(timer); resolve(frame); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      const line = `${JSON.stringify({ id: requestId, method, ...params })}\n`;
      try {
        this.child.stdin.write(line, 'utf8', error => {
          if (!error) return;
          const failure = new LabError('WORKER_IO_ERROR', `failed to write worker request ${requestId}: ${error.message}`, {
            requestId, transport: 'worker', details: { ...this.exitInfo, stderrTail: this.stderrTail() }, cause: error,
          });
          this.#settleReject(requestId, failure);
        });
      } catch (error) {
        this.#settleReject(requestId, new LabError('WORKER_IO_ERROR', `failed to write worker request ${requestId}: ${error?.message ?? error}`, {
          requestId, transport: 'worker', details: { ...this.exitInfo, stderrTail: this.stderrTail() }, cause: error,
        }));
      }
    });
  }

  async health(options = {}) {
    const frame = await this.request('health', {}, options);
    const errors = checkWorkerHealth(frame, frame.id);
    if (errors.length) throw new LabError('INVALID_WORKER_OUTPUT', `worker health response violates ${PROTOCOL_VERSION}: ${errors.join('; ')}`, { requestId: frame.id, transport: 'worker' });
    return frame;
  }

  async embed(texts, { kind = 'raw', batchSize = 16, model = undefined, timeoutMs = this.requestTimeoutMs, id = undefined } = {}) {
    const params = buildEmbedParams({ texts, kind, batchSize, model });
    const requestId = id ?? this.nextRequestId('embed');
    const frame = await this.request('embed', params, { timeoutMs, id: requestId });
    const errors = checkEmbedResponse(frame, { expectedCount: params.texts.length, expectedId: requestId, expectedKind: params.kind, transport: 'worker' });
    if (errors.length) throw new LabError('INVALID_WORKER_OUTPUT', `worker embed response violates ${PROTOCOL_VERSION}: ${errors.join('; ')}`, { requestId, transport: 'worker' });
    return frame;
  }

  async similarity({ a, b, aVector, bVector, kind = 'raw', model = undefined, timeoutMs = this.requestTimeoutMs, id = undefined } = {}) {
    const params = buildSimilarityParams({ a, b, aVector, bVector, kind, model });
    const mode = (params.a !== undefined || params.b !== undefined) ? 'text' : 'vector';
    const requestId = id ?? this.nextRequestId('similarity');
    const frame = await this.request('similarity', params, { timeoutMs, id: requestId });
    const errors = checkSimilarityResponse(frame, {
      expectedId: requestId, expectedMode: mode,
      ...(mode === 'text' ? { expectedKind: params.kind } : {}),
      transport: 'worker',
    });
    if (errors.length) throw new LabError('INVALID_WORKER_OUTPUT', `worker similarity response violates ${PROTOCOL_VERSION}: ${errors.join('; ')}`, { requestId, transport: 'worker' });
    return frame;
  }

  #waitForExit(timeoutMs) {
    if (this.exited) return Promise.resolve(true);
    return new Promise(resolve => {
      let settled = false;
      const done = value => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      const timer = setTimeout(() => done(false), Math.max(1, timeoutMs));
      this.exitWaiters.push(() => done(true));
    });
  }

  async terminate({ graceMs = 200 } = {}) {
    if (!this.child || this.exited) {
      return { exited: true, alreadyExited: true, exitInfo: this.exitInfo, killed: false, pid: this.pid };
    }
    this.closed = true;
    const failure = new LabError('WORKER_CLOSED', 'worker terminated by client', { transport: 'worker' });
    this.#failAll(failure);
    this.#rejectStart(failure);
    if (this._killTimer) { clearTimeout(this._killTimer); this._killTimer = null; }
    try { this.child.stdin?.end?.(); } catch { /* ignore */ }
    let killed = true;
    try { this.child.kill(); } catch { killed = false; }
    await this.#waitForExit(graceMs);
    return { exited: this.exited, alreadyExited: false, exitInfo: this.exitInfo, killed, pid: this.pid };
  }

  async shutdown({ timeoutMs = this.shutdownTimeoutMs } = {}) {
    if (!this.child) return { ack: null, exited: true, alreadyStopped: true, exitInfo: null, killed: false, pid: null, stderrTail: '' };
    if (this.exited) {
      this.closed = true;
      return { ack: null, exited: true, alreadyStopped: true, exitInfo: this.exitInfo, killed: false, pid: this.pid, stderrTail: this.stderrTail() };
    }
    let ack = null;
    if (this.started && !this.closed) {
      try {
        ack = await this.request('shutdown', {}, { timeoutMs });
      } catch (error) {
        ack = { error: asErrorPayload(error) };
      }
    }
    this.closed = true;
    if (this._killTimer) { clearTimeout(this._killTimer); this._killTimer = null; }
    try { this.child.stdin?.end?.(); } catch { /* ignore */ }
    let exited = await this.#waitForExit(timeoutMs);
    let killed = false;
    if (!exited) {
      killed = true;
      try { this.child.kill(); } catch { /* ignore */ }
      exited = await this.#waitForExit(Math.min(Math.max(500, timeoutMs), 3000));
    }
    const failure = new LabError('WORKER_CLOSED', 'worker client is closed', { transport: 'worker' });
    this.#failAll(failure);
    return { ack, exited: this.exited && exited, exitInfo: this.exitInfo, killed, pid: this.pid, stderrTail: this.stderrTail() };
  }
}

export function buildLabWorkerOptions({
  python = process.env.LAB_PYTHON || 'python',
  labSrc = process.env.LAB_PYTHON_SRC,
  workspaceRoot = process.cwd(),
  cwd = undefined,
  modelPath = process.env.LAB_MODEL_PATH || undefined,
  tokenizerPath = process.env.LAB_TOKENIZER_PATH || undefined,
  modelDir = process.env.LAB_MODEL_DIR || undefined,
  extraArgs = [],
  env = process.env,
  readyTimeoutMs = 30000,
  requestTimeoutMs = 30000,
  shutdownTimeoutMs = 5000,
} = {}) {
  const resolvedSrc = path.resolve(labSrc || path.join(workspaceRoot, 'labs', 'python', 'src'));
  const args = ['-m', 'amadeus_lab', 'worker'];
  if (modelDir) args.push('--model-dir', path.resolve(modelDir));
  else {
    if (modelPath) args.push('--model', path.resolve(modelPath));
    if (tokenizerPath) args.push('--tokenizer', path.resolve(tokenizerPath));
  }
  args.push(...extraArgs);
  const pythonPath = [resolvedSrc, env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  return {
    command: python,
    args,
    cwd,
    env: { ...env, PYTHONPATH: pythonPath },
    readyTimeoutMs,
    requestTimeoutMs,
    shutdownTimeoutMs,
  };
}

export function createLabWorkerClient(options = {}) {
  return new LabWorkerClient(buildLabWorkerOptions(options));
}
