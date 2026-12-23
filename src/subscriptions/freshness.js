// 订阅资料的时间口径：只做展示与过滤，不改变抓取、去重或事件判定。
//
// 目标：让工具返回“这条从哪来、多新”，而不是把 detectedAt / takenAt / publishedAt
// 混成一个时间。所有函数都是纯函数，便于离线测试。

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 解析 since 参数：ISO 时间、YYYY-MM-DD，或 7d / 24h / 90m 相对时间。 */
export function parseSince(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return { ok: true, ms: null, raw: '' };
  const raw = String(value).trim();
  const relative = /^(\d{1,3})\s*([mhd])$/i.exec(raw);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    const ms = amount * (unit === 'd' ? DAY : unit === 'h' ? HOUR : MINUTE);
    return { ok: true, ms: Number(now) - ms, raw };
  }
  const dayOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dayOnly) {
    const date = new Date(Number(dayOnly[1]), Number(dayOnly[2]) - 1, Number(dayOnly[3]));
    if (Number.isFinite(date.getTime())) return { ok: true, ms: date.getTime(), raw };
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return { ok: true, ms: parsed, raw };
  return { ok: false, ms: null, raw };
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前。 */
export function ageLabel(value, now = Date.now()) {
  const ms = Date.parse(String(value ?? ''));
  if (!Number.isFinite(ms)) return '';
  const delta = Math.max(0, Number(now) - ms);
  if (delta < MINUTE) return '刚刚';
  if (delta < HOUR) return `${Math.round(delta / MINUTE)} 分钟前`;
  if (delta < DAY) return `${Math.round(delta / HOUR)} 小时前`;
  return `${Math.round(delta / DAY)} 天前`;
}

/** 一组时间里最新的一条；所有值都不可解析时返回 null。 */
export function latestTimestamp(values = []) {
  let best = null;
  for (const value of values) {
    const ms = Date.parse(String(value ?? ''));
    if (!Number.isFinite(ms)) continue;
    if (best === null || ms > best) best = ms;
  }
  return best === null ? null : new Date(best).toISOString();
}
