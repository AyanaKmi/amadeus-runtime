// Runtime Trace Port — 公共契约。
// 来源类型：公开适配实现（复用 src/observability/trace.js 的 STAGES/llmTokens 与
// src/observability/trace-store.js 的 TraceStore/sanitizeRunRecord）。
//
// 为什么不用 trace.js 的模块级 configureTraceConfig/configureTrace：
//   它们与 logger 单例一样是进程全局状态；两个 Runtime 实例会互相覆盖采样率/sink/目录。
//   这里把 TraceStore 按实例持有，span 元数据按 trace.js 的白名单口径在本模块重新
//   校验（同一安全边界：只收固定枚举/整数/布尔/短 slug），不写提示词、参数、结果、密钥。
//
// 写失败策略（fail-open / fail-closed）：
//   · failOpen: true（默认）：记录 logger warn（固定 code/phase）并返回 null，不打断主流程；
//   · failOpen: false：抛出 TracePortError('TRACE_WRITE_FAILED')，由调用方决定失败面；
//   · TraceStore.append 的异步写失败在 close() 时以 writeFailures 暴露，同等策略处理。
//   · 非采样/禁用时返回 no-op run 句柄，finish() 返回 null，不写盘。
import { STAGES, llmTokens } from '../observability/trace.js';
import { TraceStore, sanitizeRunRecord } from '../observability/trace-store.js';

export class TracePortError extends Error {
  constructor(code = 'TRACE_WRITE_FAILED', phase = null) {
    super(phase ? `${code}:${phase}` : code);
    this.name = 'TracePortError';
    this.code = code;
    this.phase = phase;
  }

  toJSON() {
    return { name: this.name, code: this.code, phase: this.phase };
  }
}

const INT = 'int', BOOL = 'bool', SLUG = 'slug', ENUM = 'enum';
const SLUG_RE = /^[\w./:-]{1,64}$/;
const MAX_INT = 1000000000;

// 与 src/observability/trace.js 的 STAGE_META 对齐的子集/同口径白名单。
const META_SPEC = Object.freeze({
  Ingress: { kind: [ENUM, ['message', 'poke', 'other']], unread: [INT] },
  Queue: { mode: [ENUM, ['debounce', 'capacity']], requeues: [INT] },
  Wake: { mode: [ENUM, ['trigger', 'incoming', 'drain', 'retry', 'resume', 'proactive']] },
  Session: {},
  Context: {
    executionRunId: [SLUG], assemblyId: [SLUG],
    sys: [INT], user: [INT], history: [INT], layers: [INT], tools: [INT],
    tier: [INT], historyLimit: [INT], histDrop: [INT], over: [BOOL]
  },
  LLM: {
    executionRunId: [SLUG], assemblyId: [SLUG], requestId: [SLUG],
    call: [INT], round: [INT], in: [INT], cached: [INT], out: [INT], reasoning: [INT],
    first: [ENUM, ['unobservable']], ok: [BOOL], model: [SLUG],
    provider: [SLUG], invocationId: [SLUG], errorCode: [SLUG], cancelReason: [SLUG]
  },
  Tool: {
    tool: [SLUG], call: [INT], callId: [SLUG], round: [INT], ok: [BOOL], blocked: [BOOL],
    par: [BOOL], dedup: [BOOL], exec: [INT], origin: [ENUM, ['native', 'inline']], load: [BOOL],
    kind: [SLUG], outcome: [SLUG], reason: [SLUG]
  },
  Send: { part: [INT], first: [BOOL], ok: [BOOL] },
  Total: { status: [SLUG], calls: [INT], tools: [INT], sends: [INT], in: [INT], cached: [INT], out: [INT] },
  Extension: { extensionId: [SLUG] }
});

const STATUS_ALIASES = Object.freeze({
  ok: 'ok', success: 'ok', succeeded: 'ok',
  error: 'error', failed: 'error', failure: 'error',
  cancelled: 'cancelled', canceled: 'cancelled', aborted: 'cancelled'
});

/** 把常见终态名称归一到 trace 可以落盘的状态 slug。 */
export function normalizeRunStatus(status) {
  const text = String(status ?? '');
  const key = text.toLowerCase();
  if (Object.hasOwn(STATUS_ALIASES, key)) return STATUS_ALIASES[key];
  return /^[\w./:-]{1,32}$/.test(text) ? text : 'unknown';
}

function slug(value) {
  return typeof value === 'string' && SLUG_RE.test(value) ? value : undefined;
}

function sanitizeMeta(stage, meta) {
  const spec = META_SPEC[stage];
  if (!spec || !meta || typeof meta !== 'object') return null;
  let out = null;
  for (const key of Object.keys(spec)) {
    const descriptor = Object.getOwnPropertyDescriptor(meta, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) continue;
    const value = descriptor.value;
    const [type, allowed] = spec[key];
    let ok = false;
    if (type === INT) ok = Number.isSafeInteger(value) && value >= 0 && value <= MAX_INT;
    else if (type === BOOL) ok = typeof value === 'boolean';
    else if (type === SLUG) ok = typeof value === 'string' && SLUG_RE.test(value);
    else if (type === ENUM) ok = typeof value === 'string' && allowed.includes(value);
    if (!ok) continue;
    (out ||= {})[key] = value;
  }
  return out;
}

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function sampled(runId, rate) {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  return fnv1a(String(runId)) / 0x100000000 < rate;
}

function noopTraceRun() {
  const noop = () => {};
  let finished = false;
  return Object.freeze({
    enabled: false,
    sampled: false,
    get finished() { return finished; },
    span() { return noop; },
    record() {},
    modelCall() {},
    toolCall() {},
    finish() { finished = true; return null; }
  });
}

/**
 * 创建实例级 Trace Port。
 * @param {{
 *   directory?: string|null,
 *   enabled?: boolean,
 *   sampleRate?: number,
 *   maxSpans?: number,
 *   failOpen?: boolean,
 *   logger?: { warn?: Function }|null,
 *   store?: object|null,
 *   now?: () => number,
 *   retentionDays?: number,
 *   maxBytes?: number,
 *   maxRunsPerDay?: number,
 *   maxLineBytes?: number
 * }} [options]
 */
export function createTracePort(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TracePortError('TRACE_INVALID_ARGUMENT', 'options');
  }
  const enabled = options.enabled !== false;
  const failOpen = options.failOpen !== false;
  const sampleRateRaw = options.sampleRate === undefined ? 1 : Number(options.sampleRate);
  if (!Number.isFinite(sampleRateRaw) || sampleRateRaw < 0 || sampleRateRaw > 1) {
    throw new TracePortError('TRACE_INVALID_ARGUMENT', 'sampleRate');
  }
  const sampleRate = sampleRateRaw;
  const maxSpansRaw = options.maxSpans === undefined ? 128 : Number(options.maxSpans);
  const maxSpans = Number.isFinite(maxSpansRaw) ? Math.min(512, Math.max(8, Math.round(maxSpansRaw))) : 128;
  const now = options.now === undefined ? () => Date.now() : options.now;
  if (typeof now !== 'function') throw new TracePortError('TRACE_INVALID_ARGUMENT', 'now');
  const tick = () => {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  };
  const logger = options.logger && typeof options.logger.warn === 'function' ? options.logger : null;

  let store = options.store || null;
  if (store) {
    if (typeof store.append !== 'function') throw new TracePortError('TRACE_INVALID_ARGUMENT', 'store');
  } else if (enabled) {
    if (typeof options.directory !== 'string' || !options.directory.trim()) {
      throw new TracePortError('TRACE_DIRECTORY_REQUIRED', 'directory');
    }
    store = new TraceStore({
      directory: options.directory,
      now,
      getLimits: () => ({
        retentionDays: options.retentionDays,
        maxBytes: options.maxBytes,
        maxRunsPerDay: options.maxRunsPerDay,
        maxLineBytes: options.maxLineBytes
      })
    });
  }
  let reportedFailures = Number(store?.writeFailures) || 0;
  let closePromise = null;

  function failWrite(phase) {
    const error = new TracePortError('TRACE_WRITE_FAILED', phase);
    try { logger?.warn('trace', { code: error.code, phase }); } catch { /* 日志失败不影响策略 */ }
    if (!failOpen) throw error;
    return null;
  }

  function begin(request = {}) {
    const runId = request.runId;
    if (typeof runId !== 'string' || !SLUG_RE.test(runId)) {
      throw new TracePortError('TRACE_INVALID_RUN_ID', null);
    }
    const sessionId = request.sessionId === undefined || request.sessionId === null ? null : request.sessionId;
    if (sessionId !== null && !slug(sessionId)) throw new TracePortError('TRACE_INVALID_SESSION_ID', null);
    const executionRunId = request.executionRunId === undefined || request.executionRunId === null ? null : request.executionRunId;
    if (executionRunId !== null && !slug(executionRunId)) throw new TracePortError('TRACE_INVALID_RUN_ID', null);
    if (!enabled || !sampled(runId, sampleRate)) return noopTraceRun();

    const startedAt = Number.isFinite(request.startedAt) ? request.startedAt : tick();
    const defaultModel = typeof request.model === 'string' ? request.model : '';
    const state = { spans: [], dropped: 0, finished: false };

    function addSpan(stage, start, duration, meta, error) {
      if (state.finished) return;
      if (!STAGES.includes(stage)) throw new TracePortError('TRACE_INVALID_STAGE', null);
      const clean = sanitizeMeta(stage, meta) || {};
      if (error) clean.error = 'operation-failed';
      const span = {
        stage,
        at: Math.max(0, Math.round(Number(start) || 0)),
        ms: Math.max(0, Math.round(Number(duration) || 0)),
        ...clean
      };
      if (state.spans.length >= maxSpans) {
        state.dropped += 1;
        if (stage === 'Total') state.spans[maxSpans - 1] = span;
        return;
      }
      state.spans.push(span);
    }

    const run = {
      enabled: true,
      sampled: true,
      get finished() { return state.finished; },

      /** 计时 span：返回结束函数；兼容 trace.js 的 end(error, extraMeta) 用法。 */
      span(stage, meta = {}) {
        if (state.finished) return () => {};
        if (!STAGES.includes(stage)) throw new TracePortError('TRACE_INVALID_STAGE', null);
        const start = tick();
        let ended = false;
        return (error = null, extra = null) => {
          if (ended) return;
          ended = true;
          const merged = extra && typeof extra === 'object' ? { ...meta, ...extra } : meta;
          addSpan(stage, start, tick() - start, merged, error);
        };
      },

      /** 零时长事件 span（等价于等价 event 标记）。 */
      record(stage, meta = {}) {
        addSpan(stage, tick(), 0, meta, null);
      },

      /** 一次模型调用：只写 LLM 白名单元数据与 token 计数。 */
      modelCall(meta = {}) {
        const tokens = llmTokens(meta.usage);
        const spanMeta = {
          call: meta.call,
          round: meta.round,
          model: meta.model === undefined ? defaultModel : meta.model,
          ok: meta.error ? false : meta.ok !== false,
          in: tokens.in,
          cached: tokens.cached,
          out: tokens.out,
          reasoning: tokens.reasoning,
          provider: meta.provider,
          invocationId: meta.invocationId,
          errorCode: meta.errorCode,
          cancelReason: meta.cancelReason
        };
        if (meta.executionRunId !== undefined) spanMeta.executionRunId = meta.executionRunId;
        if (meta.assemblyId !== undefined) spanMeta.assemblyId = meta.assemblyId;
        if (meta.requestId !== undefined) spanMeta.requestId = meta.requestId;
        const durationMs = Number.isFinite(meta.durationMs) ? Math.max(0, meta.durationMs) : 0;
        addSpan('LLM', tick() - durationMs, durationMs, spanMeta, meta.error || null);
      },

      /** 一次工具调用：只写 Tool 白名单元数据。 */
      toolCall(meta = {}) {
      const spanMeta = {
        tool: meta.tool,
        call: meta.call,
        callId: meta.callId,
        round: meta.round,
          ok: meta.error ? false : meta.ok !== false,
          blocked: meta.blocked === true,
          par: meta.par,
          dedup: meta.dedup,
          exec: meta.exec,
          origin: meta.origin === undefined ? 'native' : meta.origin,
          load: meta.load,
          kind: meta.kind,
          outcome: meta.outcome,
          reason: meta.reason
        };
        const durationMs = Number.isFinite(meta.durationMs) ? Math.max(0, meta.durationMs) : 0;
        addSpan('Tool', tick() - durationMs, durationMs, spanMeta, meta.error || null);
      },

      /** 终态关闭：写 Total 并追加 run 记录；重复调用返回 null。 */
      finish(status = 'ok') {
        if (state.finished) return null;
        const endedAt = Math.max(startedAt, tick());
        const normalizedStatus = normalizeRunStatus(status);
        let calls = 0, tools = 0, toolLoads = 0, sends = 0;
        let totalIn = 0, totalCached = 0, totalOut = 0, totalReasoning = 0;
        for (const span of state.spans) {
          if (span.stage === 'LLM') {
            calls += 1;
            totalIn += span.in || 0;
            totalCached += span.cached || 0;
            totalOut += span.out || 0;
            totalReasoning += span.reasoning || 0;
          } else if (span.stage === 'Tool') {
            tools += 1;
            if (span.load === true || span.tool === 'tool_load') toolLoads += 1;
          } else if (span.stage === 'Send') {
            sends += 1;
          }
        }
        addSpan('Total', startedAt, endedAt - startedAt, {
          status: normalizedStatus,
          calls, tools, sends, in: totalIn, cached: totalCached, out: totalOut
        }, null);
        state.finished = true;

        const record = {
          v: 2,
          type: 'run',
          runId,
          ...(sessionId ? { sessionId } : {}),
          ...(executionRunId ? { executionRunId } : {}),
          startedAt,
          endedAt,
          durationMs: Math.max(0, endedAt - startedAt),
          status: normalizedStatus,
          model: slug(defaultModel) || '',
          firstToken: 'unobservable',
          usage: { in: totalIn, cached: totalCached, out: totalOut, reasoning: totalReasoning, calls },
          counts: {
            calls, tools, toolLoads, sends,
            spans: state.spans.length,
            dropped: state.dropped
          },
          spans: state.spans.map(span => ({ ...span }))
        };
        const clean = sanitizeRunRecord(record);
        if (!clean) return failWrite('record-rejected');
        try {
          const accepted = store.append(clean);
          if (accepted === false) return failWrite('append-rejected');
        } catch {
          return failWrite('append-threw');
        }
        return clean;
      }
    };
    return Object.freeze(run);
  }

  const port = {
    get enabled() { return enabled; },
    get directory() { return store?.directory ?? null; },
    get failOpen() { return failOpen; },
    begin,
    async readRuns(query = {}) {
      if (!store) return [];
      if (typeof store.readRuns !== 'function') {
        throw new TracePortError('TRACE_QUERY_UNSUPPORTED', null);
      }
      return store.readRuns(query);
    },
    async readRun(runId) {
      if (typeof runId !== 'string' || !SLUG_RE.test(runId)) return null;
      const runs = await port.readRuns({ runId, limit: 1 });
      return runs[0] || null;
    },
    async stats() {
      if (!store) return { writeFailures: 0, pending: 0, skipped: 0 };
      try {
        return typeof store.stats === 'function'
          ? await store.stats()
          : { writeFailures: Number(store.writeFailures) || 0, pending: 0, skipped: 0 };
      } catch {
        return { ok: false, code: 'TRACE_QUERY_FAILED' };
      }
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        if (!store) return { ok: true, pending: 0, skipped: 0, writeFailures: 0 };
        let stats;
        try {
          stats = typeof store.close === 'function'
            ? await store.close()
            : { pending: 0, skipped: 0, writeFailures: Number(store.writeFailures) || 0 };
        } catch {
          return failWrite('close') ?? { ok: false, code: 'TRACE_WRITE_FAILED', phase: 'close' };
        }
        const current = Number(stats?.writeFailures ?? store.writeFailures) || 0;
        const failed = current > reportedFailures;
        reportedFailures = Math.max(reportedFailures, current);
        if (failed) {
          failWrite('close');
          return { ok: false, code: 'TRACE_WRITE_FAILED', phase: 'close', ...(stats || {}) };
        }
        return { ok: true, ...(stats || {}) };
      })();
      return closePromise;
    }
  };
  return Object.freeze(port);
}
