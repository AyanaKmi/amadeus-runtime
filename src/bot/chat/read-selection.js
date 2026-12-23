// User-facing selection grammar for /不看.
//
// QQ users cannot see internal message ids, so the primary selectors are
// quote-based, relative time and relative counts. This module resolves those
// words into the same run-scope descriptor used by read-eligibility. It returns
// a human summary (counts / senders / time) for previews and /查看; it never
// returns message bodies.
import { localDayKeyOf } from './logical-days.js';
import { DEFAULT_TIME_ZONE, parseShieldWindow, wallTimeToEpoch } from '../../runtime/time-window.js';

const MAX_SELECTED = 256;
const MAX_RECENT_COUNT = 200;
const MAX_RECENT_MINUTES = 1440;
const JUST_NOW_MINUTES = 10;

const fail = (code, message) => ({ ok: false, code, message });

function timeZoneOf(value) {
  return String(value || DEFAULT_TIME_ZONE);
}

function dayParts(dayKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(dayKey || ''));
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function shiftDay(parts, delta) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + delta));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function dayStart(parts, timeZone) {
  return wallTimeToEpoch({ ...parts, hour: 0, minute: 0 }, timeZone);
}

function parseClock(text) {
  const match = /^(\d{1,2})\s*[:：]\s*(\d{2})$/u.exec(String(text || '').trim());
  if (!match) return null;
  const hour = Number(match[1]), minute = Number(match[2]);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

function senderName(row) {
  if (row?.self) return '我';
  return String(row?.senderName || row?.senderId || '未知');
}

function messageType(row) {
  if (row?.media?.some(item => item?.kind === 'image')) return 'image';
  if (row?.media?.some(item => item?.kind === 'file')) return 'file';
  if (/\[(合并转发|转发消息)/.test(String(row?.text ?? ''))) return 'forward';
  return 'text';
}

function summarize(rows, { label, from = null, to = null } = {}) {
  const counts = new Map();
  const types = { text: 0, image: 0, file: 0, forward: 0 };
  let min = from, max = to;
  for (const row of rows) {
    const name = senderName(row);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    types[messageType(row)] = (types[messageType(row)] ?? 0) + 1;
    const ts = Number(row?.ts);
    if (Number.isFinite(ts)) {
      if (min == null || ts < min) min = ts;
      if (max == null || ts > max) max = ts;
    }
  }
  const senders = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, 6)
    .map(([name, count]) => ({ name, count }));
  const typeText = Object.entries(types).filter(([, count]) => count > 0)
    .map(([key, count]) => `${({ text: '文字', image: '图片', file: '文件', forward: '转发' })[key]} ${count}`)
    .join('、');
  return { label, count: rows.length, senders, sendersTotal: counts.size, types, typeText,
    from: min == null ? null : Number(min), to: max == null ? null : Number(max) };
}

function rowsToSelection(rows, { label, broad }) {
  const unique = [...new Map(rows.filter(Boolean).map(row => [String(row.id ?? row.mid), row])).values()];
  if (!unique.length) return fail('NO_MATCH', '这个范围里没有可排除的消息。');
  if (unique.length > MAX_SELECTED) {
    return fail('TOO_LARGE', `一次最多排除 ${MAX_SELECTED} 条，请缩小时间范围或改用引用单条。`);
  }
  const excludedLocalIds = unique.map(row => Number(row.id)).filter(id => Number.isSafeInteger(id) && id > 0);
  const excludedMids = unique.map(row => row.mid).filter(mid => mid != null).map(String);
  return {
    ok: true,
    descriptor: { excludedLocalIds, excludedMids, ranges: [] },
    summary: summarize(unique, { label }),
    broad,
  };
}

function rangeSelection(rows, { label, from, to, broad = true }) {
  return {
    ok: true,
    descriptor: { excludedLocalIds: [], excludedMids: [], ranges: [{ from, to }] },
    summary: summarize(rows, { label, from, to }),
    broad,
  };
}

function rowsInRange(store, chatKey, from, to) {
  return store.recentBetween(chatKey, { since: from, until: Math.max(from, to - 1), limit: 2000, forModel: true }) ?? [];
}

function byTime(a, b) {
  return (Number(a?.ts) - Number(b?.ts)) || (Number(a?.id) - Number(b?.id));
}

function rowsForRecent(store, chatKey, count) {
  const rows = store.recent(chatKey, { limit: Math.max(count, 500), forModel: true }) ?? [];
  return [...rows].sort(byTime).slice(-count);
}

function latestHumanMessage(store, chatKey) {
  const rows = store.recent(chatKey, { limit: 50, forModel: true }) ?? [];
  return [...rows].sort(byTime).reverse().find(row => row && !row.self && !row.isPoke && !row.recalled) ?? null;
}

function formatClock({ hour, minute }) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * Resolve a /不看 argument into a run-scope descriptor plus a human summary.
 *
 * @returns {{ok:true, descriptor:object, summary:object, broad:boolean} | {ok:false, code:string, message:string}}
 */
export function resolveReadSelection({ text = '', quotedMid = null, chatKey, store, now = Date.now(), timeZone = DEFAULT_TIME_ZONE } = {}) {
  if (!store) return fail('UNAVAILABLE', '聊天存档不可用，暂时不能登记读取范围。');
  const zone = timeZoneOf(timeZone);
  const raw = String(text ?? '').trim();
  const quoted = quotedMid == null ? null : (store.findByMid?.(chatKey, String(quotedMid)) ?? null);
  const todayKey = localDayKeyOf(now, { timeZone: zone });
  const today = dayParts(todayKey);
  if (!today) return fail('UNAVAILABLE', '无法确定本地日期，暂时不能登记。');

  if (!raw) {
    if (quotedMid == null) return fail('NO_TARGET', '请引用一条消息，或写“刚才”“最近 30 分钟”“最近 5 条”“今天 18:00 到 23:00”。');
    if (!quoted) {
      return {
        ok: true, descriptor: { excludedLocalIds: [], excludedMids: [String(quotedMid)], ranges: [] },
        summary: { label: '你引用的这条消息', count: 1, senders: [], sendersTotal: 0, types: {}, typeText: '', from: null, to: null },
        broad: false,
      };
    }
    return rowsToSelection([quoted], { label: '你引用的这条消息', broad: false });
  }

  if (/^(?:上一条|刚才那条)$/u.test(raw)) {
    const row = latestHumanMessage(store, chatKey);
    if (!row) return fail('NO_MATCH', '没有找到可以排除的上一条消息。');
    return rowsToSelection([row], { label: '上一条消息', broad: false });
  }

  if (raw === '刚才') {
    const from = now - JUST_NOW_MINUTES * 60 * 1000, to = now + 1;
    const rows = rowsInRange(store, chatKey, from, to);
    if (!rows.length) return fail('NO_MATCH', `最近 ${JUST_NOW_MINUTES} 分钟没有可排除的消息。`);
    return rangeSelection(rows, { label: `刚才（最近 ${JUST_NOW_MINUTES} 分钟）`, from, to });
  }

  let match = /^最近\s*(\d{1,4})\s*分钟$/u.exec(raw);
  if (match) {
    const minutes = Number(match[1]);
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_RECENT_MINUTES) {
      return fail('INVALID_ARGUMENT', `分钟数需在 1–${MAX_RECENT_MINUTES} 之间。`);
    }
    const from = now - minutes * 60 * 1000, to = now + 1;
    const rows = rowsInRange(store, chatKey, from, to);
    if (!rows.length) return fail('NO_MATCH', `最近 ${minutes} 分钟没有可排除的消息。`);
    return rangeSelection(rows, { label: `最近 ${minutes} 分钟`, from, to });
  }

  match = /^最近\s*(\d{1,3})\s*条$/u.exec(raw);
  if (match) {
    const count = Number(match[1]);
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_RECENT_COUNT) {
      return fail('INVALID_ARGUMENT', `条数需在 1–${MAX_RECENT_COUNT} 之间。`);
    }
    const rows = rowsForRecent(store, chatKey, count);
    if (!rows.length) return fail('NO_MATCH', '没有可排除的最近消息。');
    return rowsToSelection(rows, { label: `最近 ${count} 条消息`, broad: true });
  }

  if (/^(今天|昨天|前天)$/u.test(raw)) {
    const offset = raw === '今天' ? 0 : raw === '昨天' ? -1 : -2;
    const startPart = shiftDay(today, offset);
    const from = dayStart(startPart, zone);
    const to = offset === 0 ? now + 1 : dayStart(shiftDay(today, offset + 1), zone);
    const rows = rowsInRange(store, chatKey, from, to);
    if (!rows.length) return fail('NO_MATCH', `${raw}没有可排除的消息。`);
    return rangeSelection(rows, { label: raw, from, to });
  }

  match = /^(\d{1,2}\s*[:：]\s*\d{2})\s*以后$/u.exec(raw);
  if (match) {
    const clock = parseClock(match[1]);
    if (!clock) return fail('INVALID_ARGUMENT', '时间格式不对，例如 18:00 以后。');
    const from = wallTimeToEpoch({ ...today, ...clock }, zone);
    const to = now + 1;
    if (from >= to) return fail('NO_MATCH', `${formatClock(clock)} 还没到，没有可排除的消息。`);
    const rows = rowsInRange(store, chatKey, from, to);
    if (!rows.length) return fail('NO_MATCH', `${formatClock(clock)} 以后没有可排除的消息。`);
    return rangeSelection(rows, { label: `${formatClock(clock)} 以后`, from, to });
  }

  match = /^(\d{1,2}\s*[:：]\s*\d{2})\s*之前$/u.exec(raw);
  if (match) {
    const clock = parseClock(match[1]);
    if (!clock) return fail('INVALID_ARGUMENT', '时间格式不对，例如 18:00 之前。');
    const from = dayStart(today, zone);
    const to = Math.min(wallTimeToEpoch({ ...today, ...clock }, zone), now + 1);
    if (to <= from) return fail('NO_MATCH', `${formatClock(clock)} 之前没有可排除的消息。`);
    const rows = rowsInRange(store, chatKey, from, to);
    if (!rows.length) return fail('NO_MATCH', `${formatClock(clock)} 之前没有可排除的消息。`);
    return rangeSelection(rows, { label: `${formatClock(clock)} 之前`, from, to });
  }

  const window = parseShieldWindow(raw, { now, timeZone: zone });
  if (window) {
    const rows = rowsInRange(store, chatKey, window.from, window.to);
    if (!rows.length) return fail('NO_MATCH', '这个时间段没有可排除的消息。');
    return rangeSelection(rows, { label: raw, from: window.from, to: window.to });
  }

  // “之前所有信息”不是删除，而是把本轮所有已存在消息放进一个时间范围；
  // 只保留系统设定、当前提问和工具能力。外部资料/人格设定不在此列。
  if (/^(?:之前所有信息|之前的所有信息|之前全部信息|之前所有消息|之前的所有消息|所有历史|全部历史|清空上下文|清空历史)$/u.test(raw.replace(/\s+/gu, ''))) {
    const rows = rowsInRange(store, chatKey, 0, now);
    if (!rows.length) return fail('NO_MATCH', '当前会话还没有可排除的历史消息。');
    const summary = summarize(rows, { label: '之前所有聊天消息' });
    summary.from = null;
    summary.to = null;
    summary.truncated = rows.length >= 2000;
    return {
      ok: true,
      descriptor: { excludedLocalIds: [], excludedMids: [], ranges: [{ from: 0, to: now }] },
      summary,
      broad: true,
    };
  }

  if (quoted && /^这条之后$/u.test(raw)) {
    const from = Number(quoted.ts);
    const to = now + 1;
    if (!Number.isFinite(from) || from >= to) return fail('NO_MATCH', '这条消息之后没有可排除的消息。');
    const rows = rowsInRange(store, chatKey, from, to);
    if (!rows.length) return fail('NO_MATCH', '这条消息之后没有可排除的消息。');
    return rangeSelection(rows, { label: '这条消息之后', from, to });
  }

  if (quoted && /^这条之前$/u.test(raw)) {
    const quotedDay = localDayKeyOf(Number(quoted.ts), { timeZone: zone });
    const start = dayParts(quotedDay);
    if (!start) return fail('NO_MATCH', '无法确定这条消息的日期。');
    const from = dayStart(start, zone);
    const to = Number(quoted.ts) + 1;
    const rows = rowsInRange(store, chatKey, from, to);
    if (!rows.length) return fail('NO_MATCH', '这条消息之前没有可排除的消息。');
    return rangeSelection(rows, { label: '这条消息之前', from, to });
  }

  match = /^这个人的(?:\s*(今天|昨天|前天|最近\s*(\d{1,4})\s*分钟|最近\s*(\d{1,3})\s*条))?$/u.exec(raw);
  if (match) {
    if (!quoted) return fail('NO_TARGET', '“这个人的”需要先引用这个人的一条消息。');
    const senderId = String(quoted.senderId ?? '');
    if (!senderId) return fail('NO_TARGET', '无法确认被引用消息的发送者。');
    const suffix = match[1] || '今天';
    let rows = [];
    let label = `这个人的${suffix}`;
    const minutes = match[2] ? Number(match[2]) : null;
    const count = match[3] ? Number(match[3]) : null;
    if (suffix === '今天' || suffix === '昨天' || suffix === '前天') {
      const offset = suffix === '今天' ? 0 : suffix === '昨天' ? -1 : -2;
      const from = dayStart(shiftDay(today, offset), zone);
      const to = offset === 0 ? now + 1 : dayStart(shiftDay(today, offset + 1), zone);
      rows = rowsInRange(store, chatKey, from, to).filter(row => String(row.senderId) === senderId);
    } else if (minutes != null) {
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_RECENT_MINUTES) {
        return fail('INVALID_ARGUMENT', `分钟数需在 1–${MAX_RECENT_MINUTES} 之间。`);
      }
      const from = now - minutes * 60 * 1000;
      rows = rowsInRange(store, chatKey, from, now + 1).filter(row => String(row.senderId) === senderId);
      label = `这个人的最近 ${minutes} 分钟`;
    } else if (count != null) {
      if (!Number.isSafeInteger(count) || count < 1 || count > MAX_RECENT_COUNT) {
        return fail('INVALID_ARGUMENT', `条数需在 1–${MAX_RECENT_COUNT} 之间。`);
      }
      rows = (store.recent(chatKey, { limit: 500, forModel: true }) ?? [])
        .filter(row => String(row.senderId) === senderId).sort(byTime).slice(-count);
      label = `这个人的最近 ${count} 条`;
    }
    if (!rows.length) return fail('NO_MATCH', `${label}没有可排除的消息。`);
    return rowsToSelection(rows, { label, broad: true });
  }

  let midCursor = 0;
  let midGroupCount = 0;
  while (midCursor < raw.length) {
    if (raw[midCursor] === '#') midCursor += 1;
    if (raw[midCursor] === '-') midCursor += 1;
    const digitStart = midCursor;
    while (midCursor < raw.length && raw.charCodeAt(midCursor) >= 48 && raw.charCodeAt(midCursor) <= 57) midCursor += 1;
    if (midCursor === digitStart) { midGroupCount = 0; break; }
    while (midCursor < raw.length && /\s/.test(raw[midCursor])) midCursor += 1;
    midGroupCount += 1;
  }
  if (midGroupCount > 0) {
    const rows = [];
    for (const token of raw.split(/\s+/).filter(Boolean)) {
      const mid = token.replace(/^#/u, '');
      const row = store.findByMid?.(chatKey, mid) ?? null;
      if (!row) return fail('NO_MATCH', `找不到消息 ${mid}；普通使用建议直接引用那条消息。`);
      rows.push(row);
    }
    return rowsToSelection(rows, { label: `${rows.length} 条指定消息`, broad: rows.length > 1 });
  }

  return fail('INVALID_ARGUMENT', '没听懂这个范围。可以直接引用一条消息，或写“刚才”“最近 30 分钟”“最近 5 条”“今天”“昨天”“18:00 到 23:00”“这条之后”“这个人的 今天”。');
}
