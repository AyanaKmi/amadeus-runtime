// 通用时间锚点抽取（extract）：把「块文本里的时刻」解析成绝对 UTC 瞬时。
//
// 为什么是声明式，而不是每个站点一个解析器：
//   - 引擎只做三件事：正则匹配 → 命名分组取值 → 按时区换算；
//   - 正则与时区写在订阅定义里（会话中由模型现场写、由建前预检证明能抽中），
//     新增站点只改配置、不改代码；
//   - 纯函数、无 IO、不读 Date.now()：`now` 由调用方传入，测试可完全固定。
//
// 分组约定（正则里用命名分组，只认这些名字，写错会被 schema 直接拒绝）：
//   (?<y>) 年 (可选)   (?<mo>) 月   (?<mon>) 英文月名 (与 mo 二选一)   (?<d>) 日
//   (?<h>) 时 (可选)   (?<mi>) 分 (可选)   (?<s>) 秒 (可选)
//   (?<tz>) 时区名 (可选)：UTC/GMT/CET/CEST/SGT/JST/EST/PDT… 或 Asia/Shanghai 这类 IANA 名
//
// 明确不做（避免"看起来通用、实际到处不响"）：
//   - 相对时间（"明天""今晚 8 点"）：那是聊天里的一句话，不是源里的稳定字段；
//   - 非英文月份（中文"十一月"、其他语言）：需要语言模型先归一；当前要求正则直接给出数字或英文月名。

import { createHash } from 'node:crypto';

export const MAX_PATTERNS = 10;
export const MAX_DEADLINES = 50;
export const MAX_BLOCK_CHARS = 8000;
export const MAX_TITLE_CHARS = 80;

const TIME_GROUPS = new Set(['y', 'mo', 'mon', 'd', 'h', 'mi', 's', 'tz']);
const DEFAULT_ZONE = 'Asia/Shanghai';

/** 常见时区缩写 → 固定偏移（分钟）。缩写语义固定，不随夏令时变化。 */
const OFFSET_ABBR = Object.freeze({
  utc: 0, gmt: 0, z: 0,
  cet: 60, cest: 120, bst: 60, eet: 120, eest: 180, msk: 180,
  sgt: 480, hkt: 480, cst: 480, jst: 540, kst: 540,
  ist: 330, pkt: 300,
  est: -300, edt: -240, cst_us: -360, pst: -480, pdt: -420, brt: -180, art: -180
});

const formatters = new Map();

function formatterFor(zoneName) {
  let formatter = formatters.get(zoneName);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zoneName, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    formatters.set(zoneName, formatter);
  }
  return formatter;
}

/** IANA 时区名是否可用（Intl 实际接受）。 */
export function isKnownTimeZone(name) {
  const text = String(name ?? '').trim();
  if (!text) return false;
  try { formatterFor(text); return true; } catch { return false; }
}

/**
 * 解析时区写法：'Asia/Shanghai' / 'UTC+8' / 'CET' / 'SGT'。
 * 返回 { kind:'iana'|'offset', name?|minutes, label } 或 null（不认识的写法）。
 */
export function resolveZone(input, fallback = DEFAULT_ZONE) {
  const raw = String(input ?? '').trim();
  const zone = raw ? parseZone(raw) : null;
  if (zone) return zone;
  if (!raw) return parseZone(fallback) ?? { kind: 'offset', minutes: 0, label: 'UTC' };
  return null;
}

function parseZone(text) {
  const fixed = /^(?:utc|gmt)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(text);
  if (fixed) {
    const sign = fixed[1] === '-' ? -1 : 1;
    const minutes = sign * (Number(fixed[2]) * 60 + Number(fixed[3] ?? 0));
    if (Math.abs(minutes) > 14 * 60) return null;
    return { kind: 'offset', minutes, label: minutes === 0 ? 'UTC' : `UTC${minutes > 0 ? '+' : '-'}${Math.abs(minutes) / 60}` };
  }
  const abbr = OFFSET_ABBR[text.toLowerCase()];
  if (abbr !== undefined) {
    return { kind: 'offset', minutes: abbr, label: text.toUpperCase() === 'Z' ? 'UTC' : text.toUpperCase() };
  }
  if (isKnownTimeZone(text)) return { kind: 'iana', name: text, label: text };
  return null;
}

/** 某个瞬时的「该时区墙钟」各部分。 */
function wallParts(instantMs, zone) {
  if (zone.kind === 'offset') {
    const shifted = new Date(instantMs + zone.minutes * 60000);
    return {
      y: shifted.getUTCFullYear(), mo: shifted.getUTCMonth() + 1, d: shifted.getUTCDate(),
      h: shifted.getUTCHours(), mi: shifted.getUTCMinutes(), s: shifted.getUTCSeconds()
    };
  }
  const parts = formatterFor(zone.name).formatToParts(new Date(instantMs));
  const pick = type => Number(parts.find(part => part.type === type)?.value ?? NaN);
  return { y: pick('year'), mo: pick('month'), d: pick('day'), h: pick('hour'), mi: pick('minute'), s: pick('second') };
}

function zoneOffsetMinutes(instantMs, zone) {
  if (zone.kind === 'offset') return zone.minutes;
  const wall = wallParts(instantMs, zone);
  const asUtc = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s);
  return (asUtc - instantMs) / 60000;
}

/**
 * 墙钟时间（该时区的年月日时分秒）→ UTC 毫秒。
 * IANA 时区按「先猜、再用真实偏移修正一次」求解，夏令时切换当天也能落到正确一侧。
 * 不存在的墙钟（春季跳过的 02:30）按修正后的那一侧返回，不抛错——提醒早/晚一小时
 * 好过整天不响。
 */
export function wallToInstant({ y, mo, d, h = 0, mi = 0, s = 0 }, zone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  if (zone.kind === 'offset') return guess - zone.minutes * 60000;
  const first = zoneOffsetMinutes(guess, zone);
  let instant = guess - first * 60000;
  const second = zoneOffsetMinutes(instant, zone);
  if (second !== first) instant = guess - second * 60000;
  return instant;
}

/** 该时区在某一年的年份（用于"没写年份"时就近推断）。 */
function yearInZone(instantMs, zone) {
  return wallParts(instantMs, zone).y;
}

/** 把瞬时格式化成该时区的「YYYY-MM-DD HH:MM」，给人看。 */
export function formatInZone(instantMs, zone) {
  const wall = wallParts(instantMs, zone);
  const pad = value => String(value).padStart(2, '0');
  return `${wall.y}-${pad(wall.mo)}-${pad(wall.d)} ${pad(wall.h)}:${pad(wall.mi)}`;
}

/** 校验一条 pattern 定义；返回归一化后的 { regex, tz } 或抛 INVALID_PATTERN。 */
export function normalizePattern(pattern, index = 0) {
  const label = `extract.patterns[${index}]`;
  const raw = typeof pattern === 'string' ? { regex: pattern } : pattern;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw patternError('INVALID_VALUE', `${label} 必须是字符串或 { regex, tz }`, label);
  }
  for (const key of Object.keys(raw)) {
    if (!['regex', 'tz'].includes(key)) throw patternError('UNKNOWN_FIELD', `${label} 只接受 regex / tz`, `${label}.${key}`);
  }
  const regex = String(raw.regex ?? '').trim();
  if (!regex) throw patternError('MISSING_FIELD', `${label}.regex 不能为空`, `${label}.regex`);
  if (regex.length > 400) throw patternError('INVALID_VALUE', `${label}.regex 超过 400 字符`, `${label}.regex`);
  let parsed;
  try { parsed = new RegExp(regex); } catch (error) {
    throw patternError('INVALID_VALUE', `${label}.regex 不是合法正则：${error?.message ?? error}`, `${label}.regex`);
  }
  const groups = [...regex.matchAll(/\(\?<([A-Za-z_][A-Za-z0-9_]*)>/g)].map(match => match[1]);
  const unknown = groups.filter(name => !TIME_GROUPS.has(name));
  if (unknown.length) {
    throw patternError('INVALID_VALUE', `${label}.regex 有未知命名分组：${unknown.join(', ')}`, `${label}.regex`,
      { hint: `只认 ${[...TIME_GROUPS].join(' / ')}` });
  }
  const missDay = !groups.includes('d');
  const missMonth = !groups.includes('mo') && !groups.includes('mon');
  if (missDay || missMonth) {
    const missing = [missMonth ? 'mo(或 mon)' : '', missDay ? 'd' : ''].filter(Boolean);
    throw patternError('INVALID_VALUE', `${label}.regex 缺少命名分组：${missing.join(', ')}`, `${label}.regex`,
      { hint: '至少要有 (?<mo>) 月（或 (?<mon>) 英文月名）和 (?<d>) 日' });
  }
  if (raw.tz !== undefined && raw.tz !== null && raw.tz !== '') {
    const zone = parseZone(String(raw.tz));
    if (!zone) throw patternError('INVALID_VALUE', `${label}.tz 不是合法时区：${raw.tz}`, `${label}.tz`);
    return { regex, tz: zone.kind === 'offset' ? raw.tz : zone.name };
  }
  return { regex };
}

function patternError(code, message, field, extra = {}) {
  return Object.assign(new Error(message), { code, status: 400, field, ...extra });
}

function toInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

const MONTH_NAMES = Object.freeze({
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
});

function monthOf(value) {
  const text = String(value ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!text) return null;
  return MONTH_NAMES[text] ?? null;
}

/** 从一次正则命中里读出墙钟时间；读不出/越界返回 null。 */
function readWall(match) {
  const groups = match.groups ?? {};
  const mo = toInt(groups.mo) ?? monthOf(groups.mon);
  const d = toInt(groups.d);
  if (mo === null || d === null) return null;
  const h = toInt(groups.h) ?? 0;
  const mi = toInt(groups.mi) ?? 0;
  const s = toInt(groups.s) ?? 0;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return null;
  let y = toInt(groups.y);
  if (y !== null) {
    if (y < 100) y += 2000;
    if (y < 1970 || y > 2200) return null;
  }
  return { y, mo, d, h, mi, s };
}

function hashId(source) {
  return createHash('sha1').update(source).digest('hex').slice(0, 16);
}

function isIndexAnchor(anchorPath) {
  return /\/\d+$/.test(String(anchorPath ?? ''));
}

/**
 * 抽取一个订阅的全部期限。
 *
 * @param blocks   适配器产出的块：[{ anchorPath, text, title, role? }]
 * @param extract  归一化后的 extract 配置：{ timezone, patterns:[{regex,tz}], idFrom }
 * @param now      基准时刻（用于补年份）
 * @returns [{ deadlineId, title, startAt, startLocal, timezone, matched, text }]
 */
export function extractDeadlines(blocks, extract = {}, { now = new Date() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now) || Date.now();
  const zoneFallback = resolveZone(extract.timezone) ?? parseZone(DEFAULT_ZONE);
  const patterns = [];
  for (const [index, pattern] of (extract.patterns ?? []).entries()) {
    let normalized;
    try { normalized = pattern.regex !== undefined ? normalizePattern(pattern, index) : null; } catch { continue; }
    if (!normalized) continue;
    let regex;
    try { regex = new RegExp(normalized.regex, 'g'); } catch { continue; }
    patterns.push({ zone: normalized.tz ? resolveZone(normalized.tz) : null, regex });
  }
  if (!patterns.length) return [];

  const deadlines = [];
  const seen = new Set();
  for (const block of blocks ?? []) {
    if (block?.role === 'index') continue;
    const text = String(block?.text ?? '');
    if (!text || text.length > MAX_BLOCK_CHARS) continue;

    const hits = [];
    for (const [patternIndex, pattern] of patterns.entries()) {
      pattern.regex.lastIndex = 0;
      let match;
      while ((match = pattern.regex.exec(text)) !== null) {
        if (!match[0]) { pattern.regex.lastIndex += 1; continue; }
        const wall = readWall(match);
        if (!wall) continue;
        const zone = pattern.zone
          ?? (match.groups?.tz ? resolveZone(match.groups.tz) : null)
          ?? zoneFallback;
        const instant = resolveInstant(wall, zone, nowMs);
        if (instant === null) continue;
        hits.push({ index: match.index, length: match[0].length, instant, zone, matched: match[0], patternIndex });
      }
    }
    if (!hits.length) continue;

    // 位置冲突时保留更长的那条（"2026-11-24T04:00Z" 胜过 "11-24"），
    // 同一起始位置的重复命中只留一条。
    hits.sort((a, b) => a.index - b.index || b.length - a.length || a.instant - b.instant);
    const nonOverlapping = [];
    for (const hit of hits) {
      if (nonOverlapping.some(prev => hit.index < prev.index + prev.length && prev.index < hit.index + hit.length)) continue;
      nonOverlapping.push(hit);
    }

    // 同一区块里指向同一分钟的多条命中只算一条：一个页面常同时给出"人读的日期"和机器时间戳，
    // 两条都算会让同一场比赛提醒两遍。按 patterns 顺序取最靠前的那条（用户最想展示的写法）。
    const byInstant = new Map();
    for (const hit of nonOverlapping) {
      const key = String(Math.round(hit.instant / 60000));
      const existing = byInstant.get(key);
      if (!existing || hit.patternIndex < existing.patternIndex) byInstant.set(key, hit);
    }
    const kept = [...byInstant.values()].sort((a, b) => a.index - b.index);
    // 标题与身份都用"去掉本块所有日期片段"的正文：一个块里常同时有人读日期和机器时间戳，
    // 只去掉命中那一条会让标题里残留另一条的时间串；而且去掉全部日期后，改期不会改身份。
    const strippedAll = stripRanges(text, nonOverlapping).replace(/\s+/g, ' ').trim();

    for (const [occurrence, hit] of kept.entries()) {
      const title = (strippedAll || String(block?.title ?? '')).slice(0, MAX_TITLE_CHARS);
      const idSource = deadlineIdSource(extract.idFrom, block?.anchorPath, strippedAll);
      const deadlineId = hashId(`${idSource}#${occurrence}`);
      if (seen.has(deadlineId)) continue;
      seen.add(deadlineId);
      deadlines.push({
        deadlineId,
        title,
        startAt: new Date(hit.instant).toISOString(),
        startLocal: `${formatInZone(hit.instant, hit.zone)}（${hit.zone.label}）`,
        timezone: hit.zone.label,
        matched: hit.matched,
        text: strippedAll.slice(0, 400)
      });
      if (deadlines.length >= MAX_DEADLINES) return deadlines;
    }
  }
  return deadlines;
}

/** 把若干 [start, start+length) 片段替换成空格，其余顺序不变。 */
function stripRanges(text, hits) {
  if (!hits.length) return String(text ?? '');
  let out = '';
  let cursor = 0;
  for (const hit of [...hits].sort((a, b) => a.index - b.index)) {
    if (hit.index > cursor) out += text.slice(cursor, hit.index);
    out += ' ';
    cursor = Math.max(cursor, hit.index + hit.length);
  }
  return out + text.slice(cursor);
}

/** 期限的稳定身份来源。
 *
 *  - 'anchor'：用块的锚点（field-watch 的 item/<id> 天然稳定）；
 *  - 'text'：用去掉日期后的正文前缀（网页列表的下标锚点会随排序漂移，正文才稳定）；
 *  - 未指定（auto）：锚点像下标（html/xxx/3）就用正文，否则用锚点。
 * 日期本身不能进入身份：否则"改期"会被当成"删一条 + 加一条"，已发过的档位会重复提醒。
 */
function deadlineIdSource(idFrom, anchorPath, stripped) {
  const anchor = String(anchorPath ?? '');
  if (idFrom === 'anchor') return anchor || stripped.slice(0, 120);
  if (idFrom === 'text') return stripped.slice(0, 120);
  return anchor && !isIndexAnchor(anchor) ? anchor : stripped.slice(0, 120);
}

/** 墙钟 → 瞬时；缺年份时就近推断（超过 180 天前的一律算下一年）。 */
function resolveInstant(wall, zone, nowMs) {
  const probe = (y) => {
    const utcProbe = new Date(Date.UTC(y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s));
    // 2 月 31 日这类不存在的日期直接丢弃，不静默归一化成 3 月 3 日
    if (utcProbe.getUTCMonth() !== wall.mo - 1 || utcProbe.getUTCDate() !== wall.d) return null;
    return wallToInstant({ ...wall, y }, zone);
  };
  if (wall.y !== null) return probe(wall.y);
  const year = yearInZone(nowMs, zone);
  const thisYear = probe(year);
  if (thisYear === null) return null;
  if (thisYear >= nowMs - 180 * 86400000) return thisYear;
  return probe(year + 1);
}

/** trigger.leadMinutes → 有序的触发档位（分钟，0 = 到点）。 */
export function triggerStages(trigger = {}) {
  const leads = Array.isArray(trigger.leadMinutes) ? trigger.leadMinutes : [1440, 60, 15];
  const stages = new Set(leads.filter(value => Number.isInteger(value) && value >= 0 && value <= 525600));
  if (trigger.atStart !== false) stages.add(0);
  return [...stages].sort((a, b) => b - a).map(minutes => ({ minutes, label: stageLabel(minutes) }));
}

/** 档位文案：0=到点，1440=1 天前。 */
export function stageLabel(minutes) {
  const value = Number(minutes) || 0;
  if (value <= 0) return '到点';
  if (value % 1440 === 0) return `${value / 1440} 天前`;
  if (value % 60 === 0) return `${value / 60} 小时前`;
  return `${value} 分钟前`;
}
