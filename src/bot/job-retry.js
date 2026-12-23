// 自动任务失败退避：同一个证据指纹连续失败时按 1h/4h/12h/24h 退避，
// 4 次后停止自动重试（直到证据变化）。取代"失败一次就永久扣住"。
export const FAILURE_RETRY_DELAYS_MS = Object.freeze([3600000, 4 * 3600000, 12 * 3600000, 24 * 3600000]);
export const MAX_AUTO_FAILURES = FAILURE_RETRY_DELAYS_MS.length;

/**
 * @param {number} attempts 已失败次数（同一证据指纹）
 * @param {number} lastAt 最近一次失败结束时间
 * @param {number} now
 * @returns {{attempts:number, held:boolean, retryAt:number}}
 */
export function retryDecision(attempts, lastAt, now) {
  const count = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0;
  if (!count) return { attempts: 0, held: false, retryAt: 0 };
  if (count >= MAX_AUTO_FAILURES) return { attempts: count, held: true, retryAt: Infinity };
  if (!Number.isFinite(lastAt)) return { attempts: count, held: false, retryAt: 0 };
  const retryAt = lastAt + FAILURE_RETRY_DELAYS_MS[Math.min(count - 1, FAILURE_RETRY_DELAYS_MS.length - 1)];
  return { attempts: count, held: now < retryAt, retryAt };
}

/** 从失败结束时间列表推导退避状态。 */
export function retryDecisionFromTimes(times, now) {
  const list = (Array.isArray(times) ? times : []).filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return { attempts: 0, held: false, retryAt: 0 };
  return retryDecision(list.length, list[list.length - 1], now);
}
