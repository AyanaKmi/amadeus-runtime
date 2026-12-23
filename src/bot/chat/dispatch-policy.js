// 消息调度策略（S7）：把"防抖/排空/并发上限"从散落的常量收敛成可配置策略。
//
// 默认 `strategy='fixed'`，行为与旧版逐值一致（wakeDelayMs/drainDelayMs/
// maxConcurrentRuns 原样使用）。`adaptive` 是**未默认启用**的实验档：
//   · 同一会话短时间连发（合并窗口内 ≥2 条）时把 wake 防抖压到 60%，减少"看着在等"；
//   · 单条消息保持原窗口，不假设"越短越好"；
//   · 下限 300ms，避免把连发烧成多次模型调用；
//   · 并发满时只排队等待，不做无界重试。
// 这些常数来自既有契约（1s 防抖/1.2s 排空/2 并发），改动前应先用 S2 Trace 的
// firstSendMs、Queue 时长与合并率做 A/B，再决定是否把 adaptive 设为默认。
//
// 配置优先级（唯一解析口径）：显式 dispatch 字段 > 旧顶层字段 > 系统默认。
// null / undefined / 空串 / 非数值 / 布尔 / 负数视为"没配"，继续向下一层取值；
// 0 对 wakeDelayMs / drainDelayMs 是有效值（立即执行），对 maxConcurrentRuns
// 无效（并发至少 1），同样继续向下一层取值。系统默认与 runtime/config.js
// DEFAULT_CONFIG 的顶层旧字段保持一致（由单元测试对账）。
//
// 消息生命周期（可用于对账，均在 Trace 中已存在）：
//   Ingress（到达/入存档）→ Queue（排上号到开始执行，mode=debounce|capacity）
//   → Wake（触发方式）→ Context → LLM/Tool → Send（part/first）→ Total（status）
export const DISPATCH_SYSTEM_DEFAULTS = Object.freeze({
  wakeDelayMs: 1000,
  drainDelayMs: 1200,
  maxConcurrentRuns: 2
});

export const DISPATCH_DEFAULTS = Object.freeze({
  strategy: 'fixed',
  wakeDelayMs: null,      // null = 沿用旧配置字段，再回落到系统默认
  drainDelayMs: null,
  maxConcurrentRuns: null,
  adaptiveMinWakeMs: 300,
  adaptiveMergeFactor: 0.6
});

function finiteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'object') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** 延迟毫秒：>=0 有效（上限 60s），其余返回 null 表示回退下一层。 */
function parseDelayMs(value) {
  const n = finiteNumber(value);
  if (n === null || n < 0) return null;
  return Math.min(60000, n);
}

/** 并发上限：>=1 有效（上限 32），0 / 负数 / 非法返回 null 回退下一层。 */
function parseCapacity(value) {
  const n = finiteNumber(value);
  if (n === null || n < 1) return null;
  return Math.min(32, n);
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 解析一次调度配置（纯函数，只读传入对象一次）。
 * 返回的 wakeDelayMs / drainDelayMs / maxConcurrentRuns 已经是最终生效值，
 * 调用方不再手工拼 legacy / 默认值。
 */
export function resolveDispatch(raw = {}, legacy = {}) {
  const explicit = isObject(raw) ? raw : {};
  const legacyCfg = isObject(legacy) ? legacy : {};
  const cfg = { ...DISPATCH_DEFAULTS, ...explicit };
  const strategy = cfg.strategy === 'adaptive' ? 'adaptive' : 'fixed';
  const resolveMs = (key) => parseDelayMs(explicit[key])
    ?? parseDelayMs(legacyCfg[key])
    ?? DISPATCH_SYSTEM_DEFAULTS[key];
  const adaptiveMinWakeMs = finiteNumber(cfg.adaptiveMinWakeMs);
  const mergeFactor = Number(cfg.adaptiveMergeFactor);
  return {
    strategy,
    wakeDelayMs: resolveMs('wakeDelayMs'),
    drainDelayMs: resolveMs('drainDelayMs'),
    maxConcurrentRuns: parseCapacity(explicit.maxConcurrentRuns)
      ?? parseCapacity(legacyCfg.maxConcurrentRuns)
      ?? DISPATCH_SYSTEM_DEFAULTS.maxConcurrentRuns,
    adaptiveMinWakeMs: adaptiveMinWakeMs === null
      ? DISPATCH_DEFAULTS.adaptiveMinWakeMs
      : Math.min(10000, Math.max(0, adaptiveMinWakeMs)),
    adaptiveMergeFactor: Number.isFinite(mergeFactor) && mergeFactor > 0
      ? Math.min(1, Math.max(0.1, mergeFactor))
      : DISPATCH_DEFAULTS.adaptiveMergeFactor
  };
}

/** 从完整 runtime 配置对象解析调度策略（getConfig() 只读一次）。 */
export function resolveDispatchPolicy(cfg = {}) {
  return resolveDispatch(cfg?.dispatch, cfg);
}

/** 实际使用的防抖/排空/并发：显式配置优先，其次 legacy 参数，最后系统默认。 */
export function dispatchTiming(dispatch, legacy = {}) {
  const explicit = isObject(dispatch) ? dispatch : {};
  const legacyCfg = isObject(legacy) ? legacy : {};
  const embeddedLegacy = isObject(explicit.legacy) ? explicit.legacy : {};
  const pickDelay = (key) => parseDelayMs(explicit[key])
    ?? parseDelayMs(legacyCfg[key])
    ?? parseDelayMs(embeddedLegacy[key])
    ?? DISPATCH_SYSTEM_DEFAULTS[key];
  const pickCapacity = (key) => parseCapacity(explicit[key])
    ?? parseCapacity(legacyCfg[key])
    ?? parseCapacity(embeddedLegacy[key])
    ?? DISPATCH_SYSTEM_DEFAULTS[key];
  return {
    wakeDelayMs: pickDelay('wakeDelayMs'),
    drainDelayMs: pickDelay('drainDelayMs'),
    maxConcurrentRuns: pickCapacity('maxConcurrentRuns')
  };
}

/**
 * 本轮防抖窗口。fixed 原样返回；adaptive 只在"窗口内已有 ≥2 条待处理"时收缩，
 * 单条消息与旧版一致（不假设更短必然更好）。
 */
export function effectiveWakeDelay(dispatch, { pendingCount = 1, legacy = {} } = {}) {
  const timing = dispatchTiming(dispatch, legacy);
  if (!dispatch || dispatch.strategy !== 'adaptive') return timing.wakeDelayMs;
  const base = timing.wakeDelayMs;
  const count = Math.max(1, Number(pendingCount) || 1);
  if (count < 2) return base;
  const minWake = Number.isFinite(Number(dispatch.adaptiveMinWakeMs))
    ? Math.max(0, Number(dispatch.adaptiveMinWakeMs))
    : DISPATCH_DEFAULTS.adaptiveMinWakeMs;
  const factor = Number.isFinite(Number(dispatch.adaptiveMergeFactor))
    ? Math.min(1, Math.max(0.1, Number(dispatch.adaptiveMergeFactor)))
    : DISPATCH_DEFAULTS.adaptiveMergeFactor;
  return Math.max(minWake, Math.round(base * factor));
}

/**
 * 并发容量决策（纯函数）：满时给出等待原因，不做重试。
 * @returns {{ action: 'start'|'wait', reason: string, waitMs: number }}
 */
export function planRunSlot({ running = 0, capacity = 2, queuePosition = 0 } = {}) {
  const room = Math.max(0, (Number(capacity) || 1) - Math.max(0, Number(running) || 0));
  if (room > 0) return { action: 'start', reason: 'capacity-available', waitMs: 0 };
  return { action: 'wait', reason: 'capacity-full', waitMs: Math.max(50, Math.min(5000, 200 * (Math.max(0, Number(queuePosition) || 0) + 1))) };
}
