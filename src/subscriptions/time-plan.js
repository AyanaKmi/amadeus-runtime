// N3：订阅时间计划（观察窗口 / 通知窗口）的纯计算，无 IO。
//
// 背景：旧实现把"什么时候抓"（schedule.windows）和"什么时候发"（delivery 全局 quietHours）
// 混在两个地方，而且都按**宿主机本地时区**算。N3 把计划显式化：
//   - `schedule.timezone`：观察窗口用哪个时区；
//   - `notify.window {from,to,timezone}`：通知窗口（支持跨午夜）；
//   - `notify.maxAgeSec`：内容事件在窗口外等待的上限，超时落 stored + EXPIRED_WINDOW。
//
// 本模块只回答三个问题：现在几点（指定时区）、在不在窗口内、这条事件等了多久。
// 不做调度、不写库、不发送。

/** "HH:MM" → 当日分钟数；非法返回 null。 */
export function parseClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

let zoneCache = null;
function formatterFor(timezone) {
  if (!zoneCache) zoneCache = new Map();
  if (zoneCache.has(timezone)) return zoneCache.get(timezone);
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  });
  zoneCache.set(timezone, formatter);
  return formatter;
}

/**
 * 指定时区的墙上时间。
 * @returns {{year:number,month:number,day:number,hour:number,minute:number,minutesOfDay:number,dayKey:string}|null}
 * 时区非法返回 null（调用方按"无窗口"处理，不静默用宿主时区顶替）。
 */
export function zonedClock(date = new Date(), timezone = 'Asia/Shanghai') {
  try {
    const parts = Object.fromEntries(
      formatterFor(String(timezone)).formatToParts(date).map(part => [part.type, part.value])
    );
    const hour = Number(parts.hour === '24' ? '0' : parts.hour);
    const minute = Number(parts.minute);
    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    return {
      year, month, day, hour, minute,
      minutesOfDay: hour * 60 + minute,
      // 0=周日…6=周六；与 Date#getDay() 一致，周报判定用。
      weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
      dayKey: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    };
  } catch {
    return null;
  }
}

/**
 * 进程本地时区（IANA 名）。汇总投递的 `digestDue` 用的是**宿主本地小时**，
 * 所以"下一次汇总"也必须按同一时区算，不能用订阅的观察时区冒充。
 */
export function hostTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

/** 把某个绝对时刻格式化成指定时区的 `YYYY-MM-DD HH:mm`；时区非法返回 null。 */
export function formatZoned(date, timezone = hostTimeZone()) {
  const clock = zonedClock(date, timezone);
  if (!clock) return null;
  return `${clock.dayKey} ${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`;
}

/**
 * 指定时区的墙上时间 → 绝对时刻。
 * 用"猜一次、按偏差修正"的迭代（最多 4 轮），覆盖常规 DST 偏移；
 * 落在跳变空隙里的本地时刻不存在 → 返回 null，由调用方跳过这一天。
 */
export function zonedWallToInstant({ year, month, day, hour, minute, timezone = hostTimeZone() } = {}) {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute);
  if (!Number.isFinite(targetUtc)) return null;
  let guess = targetUtc;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = zonedClock(new Date(guess), timezone);
    if (!parts) return null;
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    const delta = targetUtc - asUtc;
    if (delta === 0) break;
    guess += delta;
  }
  const check = zonedClock(new Date(guess), timezone);
  const dayKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (!check || check.dayKey !== dayKey || check.hour !== hour || check.minute !== minute) return null;
  return new Date(guess);
}

/**
 * 下一次汇总的绝对时刻（P3 精确化）。
 * - `weekday` 为 null/undefined = 每天；0=周日…6=周六（与 `getDay()` 一致）。
 * - 只返回**严格晚于** `from` 的时刻；当天已过点则顺延。
 * - 与 `digestDue` 同一时区口径（宿主本地），不读订阅的 `schedule.timezone`。
 * @returns {{at:string, timezone:string, atLocal:string, weekday:number|null}|null}
 */
export function nextDigestAt({ atLocal = '09:00', weekday = null, from = new Date(), timezone = hostTimeZone() } = {}) {
  const target = parseClock(atLocal);
  if (target === null) return null;
  const hour = Math.floor(target / 60);
  const minute = target % 60;
  const base = zonedClock(from, timezone);
  if (!base) return null;
  const baseMidnightUtc = Date.UTC(base.year, base.month - 1, base.day);
  const wantsWeekday = weekday === null || weekday === undefined ? null : Number(weekday);
  for (let offset = 0; offset <= 8; offset += 1) {
    const day = new Date(baseMidnightUtc + offset * 86400000);
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    if (wantsWeekday !== null && day.getUTCDay() !== wantsWeekday) continue;
    const instant = zonedWallToInstant({ year, month, day: date, hour, minute, timezone });
    if (!instant || instant.getTime() <= from.getTime()) continue;
    return { at: instant.toISOString(), timezone, atLocal, weekday: wantsWeekday };
  }
  return null;
}

/**
 * 在不在窗口内。window 为 null/非法 → 视为"无窗口"（永远在内）。
 * 跨午夜：from > to 时，[from,24:00) ∪ [0,to)。
 */
export function inWindow({ window = null, now = new Date() } = {}) {
  if (!window) return { inside: true, reason: 'no-window' };
  const from = parseClock(window.from);
  const to = parseClock(window.to);
  if (from === null || to === null) return { inside: true, reason: 'invalid-window' };
  const clock = zonedClock(now, window.timezone ?? 'Asia/Shanghai');
  if (!clock) return { inside: true, reason: 'invalid-timezone' };
  const minutes = clock.minutesOfDay;
  const inside = from === to ? true : from < to
    ? (minutes >= from && minutes < to)
    : (minutes >= from || minutes < to);
  return { inside, reason: inside ? 'inside' : 'outside', minutes, from, to, clock };
}

/** 事件的年龄（秒）；解析不了返回 null。 */
export function ageSeconds(event, now = new Date()) {
  const detected = Date.parse(String(event?.detectedAt ?? ''));
  if (!Number.isFinite(detected)) return null;
  return Math.max(0, Math.round((now.getTime() - detected) / 1000));
}

/** 订阅的有效通知窗口与最大等待；未配置时返回 null（不限制）。 */
export function notifyPlanOf(config = {}) {
  const raw = config?.notify ?? {};
  const window = raw.window && typeof raw.window === 'object'
    ? {
        from: String(raw.window.from ?? '08:00'),
        to: String(raw.window.to ?? '22:00'),
        timezone: String(raw.window.timezone ?? config?.schedule?.timezone ?? 'Asia/Shanghai')
      }
    : null;
  const maxAgeSec = Number.isInteger(raw.maxAgeSec) && raw.maxAgeSec >= 0 ? raw.maxAgeSec : null;
  return { window, maxAgeSec };
}
