// 排程策略：只回答"下一次什么时候检查"，不读写数据库、不发起抓取。
//
// 为什么独立成模块：调度器（何时唤起检查）与 service（一次检查结束后写回 next_check_at）
// 必须用同一套公式。两边各写一份时，表现为同一订阅被反复覆盖成不同时刻——
// 轮询变快、失败退避被抹掉，且事后无法从数据里复现是哪边写的。
// 这里只放纯函数：输入订阅行与时间，输出 ISO 时刻；抖动参数由调用方统一传入。

import { zonedClock } from './time-plan.js';

export const MAX_INTERVAL = 6 * 3600;
export const MIN_INTERVAL = 10;
// 间隔抖动 0.85–1.15：避免整点精确请求（设计 §6.2）。
export const DEFAULT_JITTER = 0.15;

export function jittered(baseSec, jitter = DEFAULT_JITTER) {
  const span = 1 - Math.min(Math.max(jitter, 0), 0.5);
  const factor = span + Math.random() * (2 * (1 - span));
  return Math.max(MIN_INTERVAL, Math.round(baseSec * factor));
}

export function baselineInterval(subscription, from) {
  // 时段窗口优先：直播这类源在"可能开播"的时段用短间隔，其余时间用长间隔。
  // 窗口按订阅时区计算，支持跨午夜（from > to）。
  const windows = Array.isArray(subscription.config?.schedule?.windows) ? subscription.config.schedule.windows : [];
  if (windows.length) {
    // N3：观察窗口按订阅自己的时区算；时区非法时退回宿主本地（schema 已在创建时拒绝非法时区）。
    const timezone = subscription.config?.schedule?.timezone ?? 'Asia/Shanghai';
    const clock = new Date(from);
    const zoned = zonedClock(clock, timezone);
    const minutes = zoned
      ? zoned.minutesOfDay
      : clock.getHours() * 60 + clock.getMinutes();
    for (const window of windows) {
      const [fromHour, fromMinute] = String(window.from ?? '').split(':').map(Number);
      const [toHour, toMinute] = String(window.to ?? '').split(':').map(Number);
      if (![fromHour, fromMinute, toHour, toMinute].every(Number.isFinite)) continue;
      const start = fromHour * 60 + fromMinute;
      const end = toHour * 60 + toMinute;
      const inside = start <= end ? (minutes >= start && minutes < end) : (minutes >= start || minutes < end);
      if (inside) {
        const seconds = Number(window.intervalSec);
        if (Number.isFinite(seconds) && seconds > 0) return Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, seconds));
      }
    }
  }
  const intervals = (subscription.config?.sources ?? [])
    .map(source => Number(source.intervalSec) || Number(subscription.config?.schedule?.intervalSec) || 900);
  return intervals.length ? Math.min(...intervals) : Number(subscription.config?.schedule?.intervalSec) || 900;
}

export function intervalFor(subscription, from = Date.now()) {
  const base = Math.max(MIN_INTERVAL, baselineInterval(subscription, from));
  const failures = Math.min(6, Math.max(0, Number(subscription.consecutiveFailures) || 0));
  return Math.min(MAX_INTERVAL, base * 2 ** failures);
}

export function nextAt(subscription, from = Date.now(), jitter = DEFAULT_JITTER) {
  const delay = jittered(intervalFor(subscription, from), jitter);
  const effectiveDelay = subscription.consecutiveFailures > 0 ? Math.min(MAX_INTERVAL, delay) : delay;
  return new Date(from + effectiveDelay * 1000).toISOString();
}
