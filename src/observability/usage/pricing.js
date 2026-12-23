// Existing usage valuation; no provider/configuration imports.
/**
 * 峰谷分时计价（DeepSeek 自 2026-08-16 起实行，其他厂商暂无此机制）。
 *
 * 官方规则原文：
 *   高峰时段 = 北京时间周一至周五 09:00-12:00、14:00-18:00
 *   其余时间（含整个周末）为闲时
 *   闲时价 = 高峰价的一半
 *
 * 之所以要单独处理：如果全按闲时价估算，会明显低估实际支出；
 * 全按高峰价又会高估。正确做法是**按每笔调用发生的时间分别取价**。
 */

// 高峰时段（北京时间）。weekday: 1=周一 … 5=周五；0/6 为周末，全天闲时。
export const PEAK_WINDOWS = [
  { from: 9, to: 12 },
  { from: 14, to: 18 }
];

// 目标时区相对 UTC 的小时偏移（北京 = UTC+8）。做成常量便于未来扩展其他厂商时区。
const PEAK_TZ_OFFSET_HOURS = 8;

/**
 * 判断某个时刻是否处于高峰时段。
 * @param {number|Date} at 时间戳（毫秒）或 Date；不传则用当前时间
 * @returns {boolean}
 */
export function isPeakHour(at = Date.now()) {
  const d = at instanceof Date ? at : new Date(Number(at) || Date.now());
  // 换算到目标时区的"本地小时"
  const localHour = (d.getUTCHours() + PEAK_TZ_OFFSET_HOURS) % 24;
  const wd = d.getUTCDay();
  // 周六(6)、周日(0) 全天闲时
  if (wd === 0 || wd === 6) return false;
  return PEAK_WINDOWS.some((w) => localHour >= w.from && localHour < w.to);
}

/**
 * 按时刻取对应档位的价格。
 * 没有 peak 字段的模型（绝大多数）峰谷同价，直接返回基础价。
 * @returns {{in:number, out:number, cached:number, peak:boolean}}
 */
export function priceAt(price, at = Date.now()) {
  const peak = isPeakHour(at);
  if (peak && price?.peak) {
    return {
      in: Number(price.peak.in) || Number(price.in) || 0,
      out: Number(price.peak.out) || Number(price.out) || 0,
      cached: price.peak.cached == null
        ? (price.cached == null ? Number(price.peak.in) || 0 : Number(price.cached) || 0)
        : Number(price.peak.cached) || 0,
      peak: true
    };
  }
  return {
    in: Number(price?.in) || 0,
    out: Number(price?.out) || 0,
    cached: price?.cached == null ? Number(price?.in) || 0 : Number(price.cached) || 0,
    peak: false
  };
}

/**
 * 按 token 数与选定单价计算一次调用的成本（元）。
 * 调用方负责先归一化 fresh/cached/completion 与峰谷档位；运算顺序保持一致，
 * 保证与历史统计、estimateCost 的浮点结果逐位相同。
 * @param {number} freshTokens 未命中缓存的输入 token
 * @param {number} cachedTokens 命中缓存的输入 token
 * @param {number} completionTokens 输出 token
 * @param {{in:number,out:number,cached:number}} price 单价档位
 * @returns {number}
 */
export function tokenCost(freshTokens, cachedTokens, completionTokens, price) {
  return (freshTokens / 1_000_000) * price.in +
    (cachedTokens / 1_000_000) * price.cached +
    (completionTokens / 1_000_000) * price.out;
}

/**
 * 对一批用量按各自发生时间分别计价后汇总。
 * 用于历史统计：每个会话都有 startedAt，逐条判定峰谷才准。
 *
 * @param {Array<{promptTokens,completionTokens,cachedTokens,at}>} rows
 * @param {object} price 价格条目
 * @returns {{cost:number, peakCost:number, offPeakCost:number, peakTokens:number, offPeakTokens:number}}
 */
export function sumCostByTime(rows, price) {
  let cost = 0, peakCost = 0, offPeakCost = 0, peakTokens = 0, offPeakTokens = 0;
  for (const r of rows || []) {
    const p = priceAt(price, r.at);
    const prompt = Number(r.promptTokens) || 0;
    const completion = Number(r.completionTokens) || 0;
    const cached = Math.min(Number(r.cachedTokens) || 0, prompt);
    const fresh = Math.max(0, prompt - cached);
    const c = tokenCost(fresh, cached, completion, p);
    cost += c;
    // 峰谷归属按"调用发生在哪个时段"判定，而不是按模型是否分档。
    // 否则一个无峰谷模型（如 GLM）在高峰时段花的钱会被算进闲时，
    // 用户看到的"高峰花了多少"就失真了。
    if (isPeakHour(r.at)) {
      peakCost += c;
      peakTokens += prompt + completion;
    } else {
      offPeakCost += c;
      offPeakTokens += prompt + completion;
    }
  }
  return { cost, peakCost, offPeakCost, peakTokens, offPeakTokens };
}
