// 聊天日切：把消息按“静默间隔”切成对话段，段首条的本地日期就是 dayKey。
//
// 规则（与 docs/domains/bot/PERSONAL-CONTEXT.md 对齐）：
//   · 相邻消息间隔 > gapMinutes → 新段；
//   · 跨零点的连续对话仍归段首那天（23:50 → 00:30 归前一天）；
//   · 半夜静默 1~2 小时后再开口 → 新段，归当天；
//   · 同一自然日可以有多个段（上午一段、下午一段），查询时合并。
//
// 这是纯函数，不读配置、不碰存储；ChatStore / 工具 / 控制台共用同一份结果。

export const DEFAULT_DAY_GAP_MINUTES = 90;
export const DEFAULT_DAY_TIME_ZONE = 'Asia/Shanghai';

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 校验 YYYY-MM-DD；非法返回空串。 */
export function normalizeDayKey(value) {
  const key = String(value ?? '').trim();
  return DAY_KEY_RE.test(key) ? key : '';
}

/**
 * 某个时间戳在指定时区的自然日（YYYY-MM-DD）。
 * 显式使用 IANA 时区，避免部署机不在东八区时“日切漂移”。
 */
export function localDayKeyOf(ts, { timeZone = DEFAULT_DAY_TIME_ZONE } = {}) {
  const date = new Date(Number(ts));
  if (!Number.isFinite(date.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date);
    const pick = (type) => parts.find((part) => part.type === type)?.value ?? '';
    const year = pick('year'), month = pick('month'), day = pick('day');
    return year && month && day ? `${year}-${month}-${day}` : '';
  } catch {
    // 时区名无效时退回 UTC，保证函数仍可用（配置错误会由调用方暴露）。
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
}

function sortMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && Number.isFinite(Number(m.ts)))
    .slice()
    .sort((a, b) => (Number(a.ts) - Number(b.ts)) || ((Number(a.id) || 0) - (Number(b.id) || 0)));
}

/**
 * 把消息切成“逻辑日段落”。
 * @returns {Array<{dayKey:string,startTs:number,endTs:number,messages:object[]}>}
 */
export function segmentLogicalDays(messages, {
  gapMinutes = DEFAULT_DAY_GAP_MINUTES,
  timeZone = DEFAULT_DAY_TIME_ZONE
} = {}) {
  const gapMs = Math.max(0, Number(gapMinutes) || 0) * 60 * 1000;
  const segments = [];
  let current = null;
  for (const message of sortMessages(messages)) {
    const ts = Number(message.ts);
    if (!current || (gapMs > 0 && ts - current.endTs > gapMs)) {
      current = { dayKey: localDayKeyOf(ts, { timeZone }), startTs: ts, endTs: ts, messages: [] };
      segments.push(current);
    }
    current.endTs = Math.max(current.endTs, ts);
    current.messages.push(message);
  }
  return segments;
}

/** 日索引：按 dayKey 合并同一天的多个对话段，带参与者与消息范围。 */
export function summarizeLogicalDays(messages, {
  gapMinutes = DEFAULT_DAY_GAP_MINUTES,
  timeZone = DEFAULT_DAY_TIME_ZONE
} = {}) {
  const byDay = new Map();
  for (const segment of segmentLogicalDays(messages, { gapMinutes, timeZone })) {
    const existing = byDay.get(segment.dayKey);
    if (!existing) {
      byDay.set(segment.dayKey, { segment, messages: [...segment.messages] });
    } else {
      existing.messages.push(...segment.messages);
      existing.segment.startTs = Math.min(existing.segment.startTs, segment.startTs);
      existing.segment.endTs = Math.max(existing.segment.endTs, segment.endTs);
    }
  }
  return [...byDay.entries()].map(([dayKey, { segment, messages: dayMessages }]) => {
    const participants = [];
    const seen = new Set();
    for (const message of dayMessages) {
      if (message.self || !message.senderId) continue;
      const userId = String(message.senderId);
      if (seen.has(userId)) continue;
      seen.add(userId);
      participants.push({ userId, name: String(message.senderName || userId) });
      if (participants.length >= 20) break;
    }
    const first = dayMessages[0];
    const last = dayMessages[dayMessages.length - 1];
    return {
      dayKey,
      startTs: segment.startTs,
      endTs: segment.endTs,
      count: dayMessages.length,
      firstId: first?.id ?? null,
      lastId: last?.id ?? null,
      participants
    };
  });
}

/** 取某个逻辑日的全部消息（同一天多个段会合并，保持时间升序）。 */
export function messagesForLogicalDay(messages, dayKey, {
  gapMinutes = DEFAULT_DAY_GAP_MINUTES,
  timeZone = DEFAULT_DAY_TIME_ZONE
} = {}) {
  const key = normalizeDayKey(dayKey);
  if (!key) return [];
  return segmentLogicalDays(messages, { gapMinutes, timeZone })
    .filter((segment) => segment.dayKey === key)
    .flatMap((segment) => segment.messages);
}

/** 日期或毫秒时间参数：`YYYY-MM-DD` 按当天 00:00 解析；endOfDay=true 时取 23:59:59.999。 */
export function parseToolTime(value, { endOfDay = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d{10,}$/.test(raw)) return Number(raw);
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const parsed = Date.parse(dateOnly ? `${raw}T00:00:00+08:00` : raw);
  if (!Number.isFinite(parsed)) return null;
  return dateOnly && endOfDay ? parsed + 24 * 60 * 60 * 1000 - 1 : parsed;
}

/** 按固定北京时间格式化时间，与 localDayKeyOf 及工具描述的“自然日（北京时间）”同口径。 */
export function formatHistoryTime(value, options = {}) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const timestamp = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false, timeZone: DEFAULT_DAY_TIME_ZONE, ...options }) : null;
}

/** 取时间区间内的消息（since/until 为毫秒；缺省表示不限）。 */
export function messagesBetween(messages, { since = null, until = null } = {}) {
  const from = Number(since);
  const to = Number(until);
  return sortMessages(messages).filter((message) => {
    const ts = Number(message.ts);
    if (Number.isFinite(from) && from > 0 && ts < from) return false;
    if (Number.isFinite(to) && to > 0 && ts > to) return false;
    return true;
  });
}
