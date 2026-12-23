// Time-window parsing shared by the QQ command layer and the chat read model.
//
// Kept under src/runtime so the QQ transport can parse a user-facing window
// without importing product state (src/bot/chat). Pure functions only: callers
// pass `now` and an IANA time zone; the hidden interval is [from, to).

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
export const MAX_RANGE_MS = 7 * 24 * 60 * 60 * 1000;

function invalid(message, code = 'INVALID_TIME_WINDOW') {
  return Object.assign(new Error(message), { code });
}

export function normalizeTimezone(value, fallback = DEFAULT_TIME_ZONE) {
  const zone = String(value || fallback || DEFAULT_TIME_ZONE);
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(0);
    return zone;
  } catch {
    throw invalid(`unknown time zone: ${zone}`);
  }
}

function zonedParts(ts, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(ts));
  const pick = type => Number(parts.find(part => part.type === type)?.value ?? NaN);
  return { year: pick('year'), month: pick('month'), day: pick('day'), hour: pick('hour'), minute: pick('minute'), second: pick('second') };
}

function zoneOffsetMs(ts, timeZone) {
  const parts = zonedParts(ts, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - ts;
}

/** Convert a wall-clock time in `timeZone` to an epoch millisecond value. */
export function wallTimeToEpoch({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone = DEFAULT_TIME_ZONE) {
  const zone = normalizeTimezone(timeZone);
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  let ts = guess - zoneOffsetMs(guess, zone);
  ts = guess - zoneOffsetMs(ts, zone);
  return ts;
}

function shiftCalendarDay(date, delta) {
  const next = new Date(Date.UTC(date.year, date.month - 1, date.day + delta));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function dateFromToken(token) {
  const value = String(token || '').trim();
  if (value === '今天') return { offset: 0 };
  if (value === '昨天') return { offset: -1 };
  if (value === '前天') return { offset: -2 };
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) return null;
  return { year, month, day };
}

const WINDOW_RE = /^(?:(今天|昨天|前天|\d{4}-\d{2}-\d{2})\s*)?(\d{1,2})\s*[:：]\s*(\d{2})\s*(?:到|至|~|～|-|—)\s*(\d{1,2})\s*[:：]\s*(\d{2})$/u;

/**
 * Parse `昨天 18:00 到 23:00` (and close variants) into an epoch window.
 * The hidden interval is left-closed / right-open: [from, to). An end not after
 * the start crosses midnight into the next day.
 *
 * @returns {{from:number,to:number,timeZone:string}|null}
 */
export function parseShieldWindow(text, { now = Date.now(), timeZone = DEFAULT_TIME_ZONE } = {}) {
  const raw = String(text ?? '').trim();
  const match = WINDOW_RE.exec(raw);
  if (!match) return null;
  const zone = normalizeTimezone(timeZone);
  const hour1 = Number(match[2]), minute1 = Number(match[3]);
  const hour2 = Number(match[4]), minute2 = Number(match[5]);
  if (hour1 > 23 || hour2 > 23 || minute1 > 59 || minute2 > 59) return null;
  const today = zonedParts(Number(now), zone);
  const dateToken = match[1] ? dateFromToken(match[1]) : { offset: 0 };
  if (!dateToken) return null;
  const base = dateToken.offset != null ? shiftCalendarDay(today, dateToken.offset) : dateToken;
  const from = wallTimeToEpoch({ ...base, hour: hour1, minute: minute1 }, zone);
  let to = wallTimeToEpoch({ ...base, hour: hour2, minute: minute2 }, zone);
  if (to <= from) to = wallTimeToEpoch({ ...shiftCalendarDay(base, 1), hour: hour2, minute: minute2 }, zone);
  if (!(to > from) || to - from > MAX_RANGE_MS) return null;
  return Object.freeze({ from, to, timeZone: zone });
}
