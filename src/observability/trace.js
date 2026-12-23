// 聊天链路分段追踪（S2）：只在配置开启时记录**有界元数据**。
//
// 边界（与 BotRun 元数据版一致）：不落盘提示词正文、聊天正文、工具参数/结果、
// URL、原始错误、密钥或认证头。只记录阶段名、起止时间、长度、计数、token 用量、
// 工具 id、会话类型与会话摘要（HMAC 后的短标识）。
//
// 记录结构：一次运行（Session）= 一条 run 记录，内含按发生顺序排列的 spans。
//   spans: [{ stage, at, ms, ...阶段元数据 }]
// runId 保留 Session 查询键。executionRunId 对应 Bot Run 的执行 ID。
// Context / LLM span 可跨记录关联具体执行，LLM span 还关联装配和逻辑请求。
//
// 首 Token：当前 HTTP 客户端是非流式的（当前客户端为非流式），拿不到真实
// 首 Token 时刻，因此统一记为 firstToken='unobservable'，并由 finishTrace 原样
// 写入 run 记录；**不估算、不伪造**。
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { registerTraceSpanProvider } from './trace-bridge.js';

const traceConfig = {
  enabled: process.env.AMADEUS_TRACE_ENABLED === '1',
  maxSpans: 128,
  sampleRate: 1,
  dataDir: process.env.AMADEUS_DATA_DIR || path.resolve('data')
};

/** 配置 trace 开关/采样/落盘目录（纯配置端口，不依赖运行时配置模块）。 */
export function configureTraceConfig({ enabled, maxSpans, sampleRate, dataDir } = {}) {
  if (enabled !== undefined) traceConfig.enabled = enabled === true;
  if (maxSpans !== undefined) traceConfig.maxSpans = Math.min(512, Math.max(8, Number(maxSpans) || 128));
  if (sampleRate !== undefined) {
    // 配置解析口径：空串/空值视同未配置（默认 1），非有限数也回落到 1。
    const raw = sampleRate === null || sampleRate === '' ? 1 : Number(sampleRate);
    traceConfig.sampleRate = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1;
  }
  if (typeof dataDir === 'string' && dataDir) traceConfig.dataDir = dataDir;
  saltCache = null;
  return { ...traceConfig };
}

const current = new AsyncLocalStorage();
const ingress = new WeakMap();
const noop = () => {};

export const TRACE_VERSION = 2;
export const STAGES = Object.freeze(['Ingress', 'Queue', 'Wake', 'Session', 'Context', 'LLM', 'Tool', 'Send', 'Total', 'Extension']);

// 每个阶段允许的元数据白名单与类型。未列出的键一律丢弃（这是唯一的落盘口径）。
const INT = 'int', BOOL = 'bool', ENUM = 'enum', SLUG = 'slug';
const STAGE_META = Object.freeze({
  Ingress: { kind: [ENUM, ['message', 'poke', 'other']], unread: [INT] },
  Queue: { mode: [ENUM, ['debounce', 'capacity']], requeues: [INT] },
  Wake: { mode: [ENUM, ['trigger', 'incoming', 'drain', 'retry', 'resume', 'proactive']] },
  Session: {},
  Context: {
    executionRunId: [SLUG], assemblyId: [SLUG],
    sys: [INT], user: [INT], history: [INT], layers: [INT], tools: [INT],
    tier: [INT], historyLimit: [INT],
    // 身份归属（阶段 3.4）：只记状态、请求者账号与候选数，不记正文。
    reqStatus: [ENUM, ['resolved', 'ambiguous', 'unknown']], reqId: [SLUG], reqCand: [INT],
    // S4 预算分布（token 估算）：总量/系统/历史/记忆/按需与丢弃条数。
    budgetTok: [INT], sysTok: [INT], histTok: [INT], memTok: [INT], onTok: [INT], histDrop: [INT],
    strat: [ENUM, ['budget', 'count']], over: [BOOL]
  },
  LLM: {
    executionRunId: [SLUG], assemblyId: [SLUG], requestId: [SLUG],
    call: [INT], round: [INT], in: [INT], cached: [INT], out: [INT], reasoning: [INT],
    first: [ENUM, ['unobservable']], ok: [BOOL], model: [SLUG]
  },
  Tool: {
    tool: [SLUG], call: [INT], round: [INT], ok: [BOOL], blocked: [BOOL],
    // S6：并行/去重标记与纯执行耗时（ms）；总耗时仍由 span 的 ms 表示。
    par: [BOOL], dedup: [BOOL], exec: [INT],
    origin: [ENUM, ['native', 'inline']], load: [BOOL],
    // 读取类工具的结果归因：只收固定码（读取对象/结果/覆盖原因），不收参数、URL 或正文。
    kind: [SLUG], outcome: [SLUG], reason: [SLUG]
  },
  Send: { part: [INT], first: [BOOL], ok: [BOOL] },
  Total: { status: [SLUG], calls: [INT], tools: [INT], sends: [INT], in: [INT], cached: [INT], out: [INT] },
  Extension: { extensionId: [SLUG] }
});

const MAX_INT = 1000000000;

// Pure scalar reads on the trace hot path: live semantics without cloning the full snapshot.
function enabled() { return traceConfig.enabled === true; }
function maxSpans() { return traceConfig.maxSpans; }
function sampleRate() { return traceConfig.sampleRate; }

/** 采样决定只取决于 runId：同一轮无论调用多少次都一致，便于复现与对账。 */
export function isSampled(runId) {
  const rate = sampleRate();
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  return fnv1a(String(runId || '')) / 0x100000000 < rate;
}
function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function traceEnabled() { return enabled(); }
// 实际生效的采样率（未配置时为 1）。只用于标注观测范围，不能被用来外推总量。
export function traceSampleRate() { return enabled() ? sampleRate() : null; }

// ── 会话摘要：跨重启稳定、不可逆（盐取本机 installId，不落盘新密钥） ──
let saltCache = null;
function traceSalt() {
  if (saltCache) return saltCache;
  try {
    const telemetry = JSON.parse(fs.readFileSync(path.join(traceConfig.dataDir, 'telemetry.json'), 'utf8'));
    saltCache = String(telemetry.installId || 'local');
  } catch { saltCache = 'local'; }
  return saltCache;
}
export function chatDigest(chatKey) {
  return createHmac('sha256', traceSalt()).update(String(chatKey ?? '')).digest('hex').slice(0, 16);
}
export function chatKind(chatKey) {
  const kind = String(chatKey ?? '').split(':')[0];
  return kind === 'private' || kind === 'group' ? kind : 'other';
}

// ── 生命周期 ────────────────────────────────────────────────────────────────
export function initTrace(session) {
  if (!session || !enabled()) return null;
  if (!session.trace) {
    session.trace = {
      version: TRACE_VERSION,
      sampled: isSampled(String(session.id || '')),
      spans: [],
      dropped: 0,
      sends: 0,
      waitFrom: null,
      queueRequeues: 0,
      firstSendAt: null,
      finished: false
    };
  }
  return session.trace;
}

function sanitize(stage, meta) {
  const spec = STAGE_META[stage];
  if (!spec || !meta || typeof meta !== 'object') return null;
  let out = null;
  for (const key of Object.keys(spec)) {
    if (!Object.hasOwn(meta, key)) continue;
    const value = meta[key];
    const [type, allowed] = spec[key];
    let ok = false;
    if (type === INT) ok = Number.isSafeInteger(value) && value >= 0 && value <= MAX_INT;
    else if (type === BOOL) ok = typeof value === 'boolean';
    else if (type === ENUM) ok = typeof value === 'string' && allowed.includes(value);
    else if (type === SLUG) ok = typeof value === 'string' && /^[\w./:-]{1,64}$/.test(value);
    if (!ok) continue;
    (out ||= {})[key] = value;
  }
  return out;
}

export function recordSpan(session, stage, start, duration, meta = {}) {
  if (!session || !enabled() || !STAGES.includes(stage)) return;
  const state = session.trace || initTrace(session);
  if (!state || state.sampled === false) return;
  const cap = maxSpans();
  // 内存里保持既有形状（sessionId/start/duration），落盘时再映射成紧凑的 at/ms。
  const span = {
    sessionId: session.id,
    stage,
    start: Math.max(0, Math.round(Number(start) || Date.now())),
    duration: Math.max(0, Math.round(Number(duration) || 0))
  };
  const clean = sanitize(stage, meta);
  if (clean) Object.assign(span, clean);
  // 失败只留固定标记；错误原文、参数与结果都不进 trace。
  if (meta && meta.error) span.error = 'operation-failed';
  if (state.spans.length >= cap) {
    state.dropped++;
    // 长运行把缓冲占满后仍要留下 Total，否则查询侧会误以为运行没有结束。
    if (stage === 'Total') state.spans[cap - 1] = span;
    return;
  }
  state.spans.push(span);
}

/**
 * 开启一个阶段计时。返回值是收尾函数：end(error, extraMeta)。
 * error 只转成固定标记 operation-failed，不写错误原文。
 */
export function traceSpan(stage, meta = {}, session = current.getStore()) {
  if (!session || !enabled() || !STAGES.includes(stage)) return noop;
  const start = Date.now(), tick = performance.now();
  let ended = false;
  return (error = null, extra = null) => {
    if (ended) return;
    ended = true;
    const merged = extra && typeof extra === 'object' ? { ...meta, ...extra } : meta;
    recordSpan(session, stage, start, performance.now() - tick, { ...merged, ...(error ? { error: true } : {}) });
  };
}
registerTraceSpanProvider(traceSpan);

export function withTraceSession(session, fn) {
  return enabled() ? current.run(session, fn) : fn();
}

// ── 入口/合并/排队 ─────────────────────────────────────────────────────────
export function noteIngress(entry, start, duration, meta = {}) {
  if (!enabled()) return;
  ingress.set(entry, { start, duration, kind: meta.kind || 'message', unread: meta.unread });
}

export function ingressStartedAt(session, entry) {
  return ingress.get(entry)?.start ?? session?.trace?.spans?.findLast(span => span.stage === 'Ingress')?.start;
}

export function adoptIngress(session, entries) {
  if (!enabled()) return;
  const list = entries || [];
  // unread：本条消息并入时这一批未读的条数（Ingress 阶段本身还看不到会话级未读）。
  for (const entry of list) {
    const span = ingress.get(entry);
    if (!span) continue;
    recordSpan(session, 'Ingress', span.start, span.duration, { kind: span.kind, unread: list.length });
    ingress.delete(entry);
  }
}

/** 排队等待：从"会话排上号"到真正开始执行；mode 区分防抖窗口与并发限流。 */
export function noteQueueStart(session) {
  const state = session?.trace;
  if (!state || !enabled()) return;
  if (!state.waitFrom) state.waitFrom = Date.now();
}
export function noteQueueRequeue(session) {
  const state = session?.trace;
  if (state && enabled()) state.queueRequeues = (Number(state.queueRequeues) || 0) + 1;
}
export function flushQueue(session, extra = {}) {
  const state = session?.trace;
  if (!state || !state.waitFrom || !enabled()) return;
  const from = state.waitFrom;
  delete state.waitFrom;
  const requeues = Number(state.queueRequeues) || 0;
  recordSpan(session, 'Queue', from, Date.now() - from, { mode: requeues > 0 ? 'capacity' : 'debounce', requeues, ...extra });
}

// ── 上下文（Prompt 构建）长度：只取字符数，不取正文 ────────────────────────
export function contextMeta(session) {
  const layers = session?.promptAssembly;
  if (!layers) return null;
  const list = Array.isArray(layers.layers) ? layers.layers : [];
  const meta = {
    sys: Number(layers.system?.chars) || 0,
    user: Number(layers.user?.chars) || 0,
    layers: list.length
  };
  const toolCount = Array.isArray(layers.tools?.actual) ? layers.tools.actual.length : 0;
  if (toolCount) meta.tools = toolCount;
  if (Number.isSafeInteger(session.contextTier)) meta.tier = session.contextTier;
  if (Number.isSafeInteger(session.contextLimit)) meta.historyLimit = session.contextLimit;
  // S4：实际装配策略与预算分布（只记估算数字，不记内容）。
  const budget = session.contextBudget;
  if (budget && typeof budget === 'object') {
    if (budget.strategy === 'budget' || budget.strategy === 'count') meta.strat = budget.strategy;
    for (const [key, field] of [['totalTokens', 'budgetTok'], ['systemTokens', 'sysTok'], ['historyTokens', 'histTok'], ['memoryTokens', 'memTok'], ['onDemandTokens', 'onTok'], ['historyDropped', 'histDrop']]) {
      if (Number.isSafeInteger(budget[key])) meta[field] = budget[key];
    }
    if (budget.overBudget === true) meta.over = true;
    if (budget.anchor && typeof budget.anchor === 'object') {
      if (typeof budget.anchor.mode === 'string') meta.anchor = budget.anchor.mode;
      if (typeof budget.anchor.reasonCode === 'string') meta.anchorReason = budget.anchor.reasonCode;
      if (Number.isSafeInteger(budget.anchor.tokens)) meta.anchorTok = budget.anchor.tokens;
      if (Number.isSafeInteger(budget.anchor.extraTokens)) meta.extraTok = budget.anchor.extraTokens;
      if (Number.isSafeInteger(budget.anchor.droppedExtras)) meta.extraDrop = budget.anchor.droppedExtras;
      if (Number.isSafeInteger(budget.anchor.epoch)) meta.anchorEpoch = budget.anchor.epoch;
      if (budget.anchor.cold === true) meta.anchorCold = true;
    }
    if (budget.coverage && typeof budget.coverage === 'object') {
      meta.coverage = budget.coverage.injected === true ? 'injected' : 'skipped';
      if (typeof budget.coverage.reasonCode === 'string') meta.coverageReason = budget.coverage.reasonCode;
    }
  }
  return meta;
}

/** 已读历史字符数：从 userPrompt 中量取，不保存任何正文。 */
export function historyChars(userPrompt) {
  const text = String(userPrompt || '');
  const from = text.indexOf('【已读信息】');
  if (from < 0) return 0;
  const to = text.indexOf('【未读信息】', from);
  return Math.max(0, (to > from ? to : text.length) - from);
}

// ── LLM 用量 ───────────────────────────────────────────────────────────────
/** 与 llm.js addUsage 同口径：兼容三种 cached 字段，缺失时按 0 计并标记未知。 */
export function llmTokens(usage) {
  if (!usage || typeof usage !== 'object') return { known: false, in: 0, cached: 0, out: 0, reasoning: 0 };
  const cachedRaw = usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens
    ?? usage.cached_tokens;
  const known = Number.isSafeInteger(usage.prompt_tokens) || Number.isSafeInteger(usage.completion_tokens);
  return {
    known,
    in: Math.max(0, Number(usage.prompt_tokens) || 0),
    cached: Math.max(0, Number(cachedRaw) || 0),
    out: Math.max(0, Number(usage.completion_tokens) || 0),
    reasoning: Math.max(0, Number(usage.completion_tokens_details?.reasoning_tokens) || 0)
  };
}

// ── 发送 ───────────────────────────────────────────────────────────────────
/** 本次实际传输前的记账：part 从 1 开始，first 标记首条发送。 */
export function traceSend(session = current.getStore()) {
  if (!session || !enabled()) return noop;
  const state = ensureState(session);
  if (!state || state.sampled === false) return noop;
  const part = (Number(state.sends) || 0) + 1;
  state.sends = part;
  if (!state.firstSendAt) state.firstSendAt = Date.now();
  return traceSpan('Send', { part, first: part === 1 }, session);
}

function ensureState(session) {
  return session.trace || (session && enabled() ? initTrace(session) : null);
}

// ── 收尾：构建 run 记录并交给 sink ─────────────────────────────────────────
let sink = null;
export function configureTrace(next) {
  sink = next && typeof next.append === 'function' ? next : null;
  return sink;
}

/** 仅当当前 sink 仍属于 expected 时清空，避免旧实例停止误清新实例。 */
export function clearTrace(expected) {
  const normalized = expected && typeof expected.append === 'function' ? expected : null;
  if (expected !== undefined && sink !== normalized) return false;
  sink = null;
  return true;
}

export function buildRunRecord(session) {
  const state = session?.trace;
  if (!state || state.sampled === false) return null;
  const spans = Array.isArray(state.spans) ? state.spans : [];
  let llmCalls = 0, toolCalls = 0, toolLoads = 0, sendSpans = 0, firstSendSpan = null;
  for (const span of spans) {
    if (span.stage === 'LLM') llmCalls++;
    else if (span.stage === 'Tool') {
      toolCalls++;
      if (span.load === true || span.tool === 'tool_load') toolLoads++;
    } else if (span.stage === 'Send') {
      sendSpans++;
      if (!firstSendSpan) firstSendSpan = span;
    }
  }
  const usage = session.usage || {};
  const startedAt = Number(session.startedAt) || (spans.length ? spans[0].start : Date.now());
  const endedAt = Number(session.endedAt) || Date.now();
  const started = spans.length ? Math.min(startedAt, ...spans.map((s) => s.start)) : startedAt;
  // sends 以实际传输记账为准；没有走 traceSend 的调用方用 Send span 兜底。
  const sends = Math.max(Number(state.sends) || 0, sendSpans);
  const firstSendMs = state.firstSendAt
    ? Math.max(0, state.firstSendAt - started)
    : (firstSendSpan ? Math.max(0, firstSendSpan.start - started) : null);
  return {
    v: TRACE_VERSION,
    type: 'run',
    runId: String(session.id || ''),
    ...(session.runId ? { executionRunId: session.runId, sessionId: String(session.id || '') } : {}),
    chat: chatDigest(session.chatKey),
    kind: chatKind(session.chatKey),
    startedAt: started,
    endedAt: Math.max(started, endedAt),
    durationMs: Math.max(0, endedAt - started),
    status: String(session.status || 'unknown'),
    model: typeof session.model === 'string' ? session.model : '',
    tier: Number.isSafeInteger(session.contextTier) ? session.contextTier : null,
    historyLimit: Number.isSafeInteger(session.contextLimit) ? session.contextLimit : null,
    firstToken: 'unobservable',
    usage: {
      in: Math.max(0, Number(usage.promptTokens) || 0),
      cached: Math.max(0, Number(usage.cachedTokens) || 0),
      out: Math.max(0, Number(usage.completionTokens) || 0),
      reasoning: Math.max(0, Number(usage.extra?.reasoningTokens) || 0),
      calls: Math.max(0, Number(usage.calls) || 0)
    },
    counts: { calls: llmCalls, tools: toolCalls, toolLoads, sends, spans: spans.length, dropped: Number(state.dropped) || 0 },
    firstSendMs,
    // 落盘紧凑格式：每轮只存一份 runId，span 内去掉重复的 sessionId，start/duration 映射为 at/ms。
    spans: spans.map(({ sessionId, start, duration, ...meta }) => ({ at: start, ms: duration, ...meta }))
  };
}

export function finishTrace(session) {
  if (!session?.trace || !enabled()) return null;
  const state = session.trace;
  if (state.finished) return null;
  state.finished = true;
  const start = Math.min(
    Number(session.startedAt) || Date.now(),
    ...state.spans.map((s) => s.start)
  );
  recordSpan(session, 'Total', start, Date.now() - start, { status: String(session.status || 'unknown') });
  const record = buildRunRecord(session);
  if (record && sink) {
    try { sink.append(record); } catch { /* 诊断失败不影响聊天 */ }
  }
  return record;
}


