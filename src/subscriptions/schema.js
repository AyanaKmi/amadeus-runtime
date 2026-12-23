// 订阅定义校验 + 归一化（公开版独立实现）。
//
// 设计约束：
//   1. 与接口是同一套 schema —— 不存在"只有配置文件能改"或"只有接口能改"的字段；
//   2. 未知字段一律报 UNKNOWN_FIELD 并给出最近似字段，AI 可据此自行修复；
//   3. 归一化只做"补默认值 + 去掉 undefined"，不改变用户意图，不静默纠正错误。
//
// 错误统一为订阅错误对象：{ status, code, message, hint, field, suggestions, missing, available }。

import { MAX_PATTERNS, normalizePattern, resolveZone } from './extract.js';
import { legacyRules, normalizeProcessing, normalizeRules } from './processing.js';

export const SCHEMA_VERSION = 1;

export const KINDS = ['event', 'state', 'deadline', 'digest'];
export const TIERS = ['A', 'B', 'C', 'D', 'LIVE'];
export const SCHEDULE_MODES = ['scheduled', 'on-demand'];
export const ADAPTERS = ['steam-news-api', 'github-release', 'rss', 'web-html', 'live-status', 'field-watch', 'battlefield6-matches', 'bilibili-dynamic', 'mediawiki'];
export const EVENT_TYPES = [
  'CONTENT_CREATED', 'CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED', 'CONTENT_BLOCK_REMOVED',
  'STATE_FLIPPED', 'FIELD_CHANGED',
  'DEADLINE_ADDED', 'DEADLINE_DUE', 'DEADLINE_MOVED', 'DEADLINE_REMOVED'
];
export const DEADLINE_EVENT_TYPES = ['DEADLINE_ADDED', 'DEADLINE_DUE', 'DEADLINE_MOVED', 'DEADLINE_REMOVED'];

/**
 * 2026-12-09 退役：两个类型从未有任何生产路径，却出现在公开枚举里。
 * 读兼容保留（老事件照常展示），但新建/修改不再允许声明（`TYPE_RETIRED`）。
 */
export const RETIRED_EVENT_TYPES = Object.freeze(['FIELD_CHANGED', 'CONTENT_BLOCK_REMOVED']);
const RETIRED_TYPE_SET = new Set(RETIRED_EVENT_TYPES);
/** 对外“可声明”的类型（不含退役项）；`describeCapabilities` 用它。 */
export const CREATABLE_EVENT_TYPES = Object.freeze(EVENT_TYPES.filter(type => !RETIRED_TYPE_SET.has(type)));
/**
 * 类型读别名（2026-12-12，WP1b 收尾）：`CONTENT_CREATED` 是“有新内容”的旧称，
 * 生产路径只有 `CONTENT_BLOCK_ADDED`。声明/通知白名单按别名展开，
 * 但落库事件类型仍是 ADDED —— 不保留“能力表说可产出、实际不产出”的第三种状态。
 */
export const EVENT_TYPE_ALIASES = Object.freeze({ CONTENT_CREATED: 'CONTENT_BLOCK_ADDED' });
/** 把声明类型展开成实际会产出的类型（保留原值，追加别名目标，去重）。 */
export function expandEventTypes(types = []) {
  const out = [];
  for (const raw of Array.isArray(types) ? types : []) {
    for (const value of [String(raw ?? ''), EVENT_TYPE_ALIASES[String(raw ?? '')]]) {
      if (value && !out.includes(value)) out.push(value);
    }
  }
  return out;
}
export const DEADLINE_ID_FROM = ['auto', 'text', 'anchor'];
export const TRIGGER_ON_MOVED = ['notify', 'silent'];
export const TRIGGER_ON_REMOVED = ['cancel', 'ignore'];
export const DELIVER_CHANNELS = ['sqlite-events'];

// 事件状态：pending 待发；sending 已认领（租约内）；notified 已推送；
// suppressed 命中静默/阈值；delivered 消费方确认；failed 终态失败；
// unknown 结果不明（不自动重发，需人工确认）。
export const EVENT_STATUS = ['pending', 'sending', 'stored', 'notified', 'suppressed', 'delivered', 'failed', 'unknown'];

export const ERROR_CODES = [
  'UNKNOWN_FIELD', 'INVALID_VALUE', 'MISSING_FIELD', 'UNKNOWN_ADAPTER',
  'SCHEMA_VERSION_UNSUPPORTED', 'IDEMPOTENCY_CONFLICT', 'REVISION_CONFLICT',
  'NOT_FOUND', 'UNAUTHORIZED', 'RATE_LIMITED', 'CONFLICT'
];

// 档位的默认间隔（秒）。LIVE 只给结构化状态接口，web-html 不允许用 LIVE。
export const TIER_INTERVAL = { A: 60, B: 180, C: 900, D: 3600, LIVE: 20 };

const ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

function subError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, status: extra.status ?? 400, ...extra });
}

/** 最近似字段名（编辑距离，只用于 hint，不改变校验结论）。 */
function nearest(name, candidates) {
  let best = null;
  let bestScore = Infinity;
  for (const candidate of candidates) {
    const d = distance(String(name).toLowerCase(), candidate.toLowerCase());
    if (d < bestScore) { bestScore = d; best = candidate; }
  }
  return bestScore <= Math.max(2, Math.ceil(String(name).length / 3)) ? best : null;
}

function distance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return rows[a.length][b.length];
}

function checkObject(value, { allow = [], label = 'body' }) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw subError('INVALID_VALUE', `${label} 必须是对象`, { field: label });
  }
  for (const key of Object.keys(value)) {
    if (allow.includes(key)) continue;
    const suggestion = nearest(key, allow);
    throw subError('UNKNOWN_FIELD', `未知字段 '${key}'`, {
      field: key,
      hint: suggestion ? `是否想写 '${suggestion}'？完整字段见 GET /api/subscriptions/_meta/schema` : '完整字段见 GET /api/subscriptions/_meta/schema',
      suggestions: suggestion ? [suggestion] : []
    });
  }
}

function requireString(value, field, { max = 500, pattern = null, allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw subError('INVALID_VALUE', `${field} 必须是字符串`, { field });
  if (!allowEmpty && !value.trim()) throw subError('INVALID_VALUE', `${field} 不能为空`, { field });
  if (value.length > max) throw subError('INVALID_VALUE', `${field} 超过长度上限 ${max}`, { field });
  if (pattern && !pattern.test(value)) throw subError('INVALID_VALUE', `${field} 格式不合法`, { field, hint: String(pattern) });
  return value;
}

function requireInt(value, field, { min, max, fallback = undefined } = {}) {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw subError('MISSING_FIELD', `缺少必填字段 ${field}`, { field, missing: [field] });
  }
  if (!Number.isInteger(value)) throw subError('INVALID_VALUE', `${field} 必须是整数`, { field });
  if (min !== undefined && value < min) throw subError('INVALID_VALUE', `${field} 不能小于 ${min}`, { field, hint: `范围 ${min}..${max ?? '∞'}` });
  if (max !== undefined && value > max) throw subError('INVALID_VALUE', `${field} 不能大于 ${max}`, { field, hint: `范围 ${min ?? '-∞'}..${max}` });
  return value;
}

function requireEnum(value, field, allowed, fallback) {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw subError('MISSING_FIELD', `缺少必填字段 ${field}`, { field, missing: [field] });
  }
  if (!allowed.includes(value)) {
    throw subError('INVALID_VALUE', `${field} 取值不合法`, { field, hint: `允许：${allowed.join(' / ')}`, available: allowed });
  }
  return value;
}

function requireBool(value, field, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw subError('INVALID_VALUE', `${field} 必须是布尔值`, { field });
  return value;
}

function optionalStringArray(value, field, { max = 50 } = {}) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) {
    throw subError('INVALID_VALUE', `${field} 必须是字符串数组`, { field });
  }
  if (value.length > max) throw subError('INVALID_VALUE', `${field} 最多 ${max} 项`, { field });
  return value.map(v => requireString(v, `${field}[]`, { max: 200 }));
}

/** 校验并归一化一条订阅定义。返回新对象，不修改入参。
 *  @param options.networkProfiles  可用的网络配置名（来自 subscriptions.network.profiles）
 */
export function normalizeDefinition(input, { networkProfiles = [], legacyTypes = [] } = {}) {
  checkObject(input, {
    label: '订阅定义',
    allow: ['id', 'schemaVersion', 'name', 'description', 'kind', 'enabled', 'schedule',
      'sources', 'detect', 'policy', 'processing', 'notify', 'analyze', 'deliver', 'extract', 'trigger', 'deadline', 'state', 'filter']
  });
  if (input.schemaVersion !== SCHEMA_VERSION) {
    throw subError('SCHEMA_VERSION_UNSUPPORTED', `不支持的 schemaVersion：${input.schemaVersion}`, {
      field: 'schemaVersion', hint: `当前支持 ${SCHEMA_VERSION}`, available: [SCHEMA_VERSION]
    });
  }
  const id = requireString(input.id, 'id', { pattern: ID_RE });
  const name = requireString(input.name, 'name', { max: 80 });
  const description = input.description === undefined ? '' : requireString(input.description, 'description', { max: 500, allowEmpty: true });
  const kind = requireEnum(input.kind, 'kind', KINDS);

  // schedule
  const scheduleIn = input.schedule ?? {};
  checkObject(scheduleIn, { label: 'schedule', allow: ['tier', 'intervalSec', 'activeHours', 'windows', 'mode', 'timezone'] });
  // N3：观察窗口按哪个时区算（IANA）。缺省 Asia/Shanghai；非法时区在创建时就拒绝，避免运行期静默回退宿主时区。
  const scheduleTimezone = (() => {
    if (scheduleIn.timezone === undefined || scheduleIn.timezone === null) return 'Asia/Shanghai';
    const timezone = requireString(scheduleIn.timezone, 'schedule.timezone', { max: 64 });
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: timezone }).format(new Date());
    } catch {
      throw subError('INVALID_VALUE', `未知时区：${timezone}`, { field: 'schedule.timezone', hint: '例如 Asia/Shanghai / America/New_York' });
    }
    return timezone;
  })();
  const tier = requireEnum(scheduleIn.tier, 'schedule.tier', TIERS, 'C');
  const intervalSec = scheduleIn.intervalSec === undefined
    ? TIER_INTERVAL[tier]
    : requireInt(scheduleIn.intervalSec, 'schedule.intervalSec', { min: 10, max: 21600 });
  let activeHours = null;
  if (scheduleIn.activeHours !== undefined && scheduleIn.activeHours !== null) {
    if (!Array.isArray(scheduleIn.activeHours) || scheduleIn.activeHours.length !== 2) {
      throw subError('INVALID_VALUE', 'schedule.activeHours 必须是 [开始小时, 结束小时]', { field: 'schedule.activeHours' });
    }
    const [from, to] = scheduleIn.activeHours.map(v => requireInt(v, 'schedule.activeHours', { min: 0, max: 48 }));
    if (from === to) throw subError('INVALID_VALUE', 'schedule.activeHours 起止相同等于不检查', { field: 'schedule.activeHours' });
    activeHours = [from, to];
  }

  // 时段窗口：某几个小时用更短间隔（直播源"可能开播"的时段），支持跨午夜。
  const WINDOW_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
  let windows = null;
  if (scheduleIn.windows !== undefined && scheduleIn.windows !== null) {
    if (!Array.isArray(scheduleIn.windows) || scheduleIn.windows.length === 0 || scheduleIn.windows.length > 4) {
      throw subError('INVALID_VALUE', 'schedule.windows 必须是 1–4 个时段', { field: 'schedule.windows' });
    }
    windows = scheduleIn.windows.map((window, index) => {
      const label = `schedule.windows[${index}]`;
      if (!window || typeof window !== 'object' || Array.isArray(window)) {
        throw subError('INVALID_VALUE', `${label} 必须是 { from, to, intervalSec }`, { field: label });
      }
      const extra = Object.keys(window).filter(key => !['from', 'to', 'intervalSec'].includes(key));
      if (extra.length) throw subError('UNKNOWN_FIELD', `${label} 只接受 from / to / intervalSec`, { field: `${label}.${extra[0]}` });
      const from = requireString(window.from, `${label}.from`, { max: 5 });
      const to = requireString(window.to, `${label}.to`, { max: 5 });
      if (!WINDOW_TIME.test(from) || !WINDOW_TIME.test(to)) {
        throw subError('INVALID_VALUE', `${label} 的 from/to 必须是 HH:MM`, { field: `${label}.from` });
      }
      return { from, to, intervalSec: requireInt(window.intervalSec, `${label}.intervalSec`, { min: 10, max: 21600 }) };
    });
  }

  // sources
  if (!Array.isArray(input.sources) || input.sources.length === 0) {
    throw subError('MISSING_FIELD', '缺少 sources（至少 1 个）', { field: 'sources', missing: ['sources'] });
  }
  if (input.sources.length > 8) throw subError('INVALID_VALUE', 'sources 最多 8 个', { field: 'sources' });
  const sources = input.sources.map((source, index) => normalizeSource(source, index, tier, { networkProfiles }));
  if (sources.every(source => source.role === 'fallback')) {
    throw subError('INVALID_VALUE', 'sources 至少需要 1 个主源；备源只在主源全部失败时抓取', { field: 'sources' });
  }

  // 调度模式：scheduled=按间隔轮询（默认）；on-demand=不进调度，只由"查一下"触发刷新。
  // BF6 战报默认走 on-demand：{ "mode": "scheduled" } 可显式改回轮询。
  const mode = scheduleIn.mode === undefined
    ? (sources.some(source => source.adapter === 'battlefield6-matches') ? 'on-demand' : 'scheduled')
    : requireEnum(scheduleIn.mode, 'schedule.mode', SCHEDULE_MODES);

  // detect
  const detectIn = input.detect;
  const retiredHits = [];
  if (!detectIn) throw subError('MISSING_FIELD', '缺少 detect', { field: 'detect', missing: ['detect'] });
  checkObject(detectIn, {
    label: 'detect',
    allow: ['types', 'dedupe', 'mergeWindowSec', 'stateConfirmCount', 'stateMinDurationSec', 'minAddedBlocks', 'minModifiedBlocks']
  });
  if (!Array.isArray(detectIn.types) || detectIn.types.length === 0) {
    throw subError('MISSING_FIELD', 'detect.types 至少 1 项', { field: 'detect.types', missing: ['detect.types'] });
  }
  const legacyTypeSet = new Set((Array.isArray(legacyTypes) ? legacyTypes : []).map(String));
  for (const type of detectIn.types) {
    if (!EVENT_TYPES.includes(type)) {
      throw subError('INVALID_VALUE', `未知事件类型 '${type}'`, { field: 'detect.types', hint: `允许：${EVENT_TYPES.join(' / ')}`, available: EVENT_TYPES });
    }
    if (RETIRED_TYPE_SET.has(type) && !legacyTypeSet.has(type)) {
      retiredHits.push({ type, field: 'detect.types' });
    }
  }
  if (detectIn.types.includes('STATE_FLIPPED') && kind !== 'event') {
    throw subError('INVALID_VALUE', 'STATE_FLIPPED 只能用于 kind=event', { field: 'kind', hint: '开播/在线状态属于事件型订阅' });
  }
  if (detectIn.types.some(t => t.startsWith('DEADLINE_')) && kind !== 'deadline') {
    throw subError('INVALID_VALUE', 'DEADLINE_* 只能用于 kind=deadline', { field: 'kind' });
  }
  if (detectIn.types.includes('FIELD_CHANGED') && kind !== 'state') {
    throw subError('INVALID_VALUE', 'FIELD_CHANGED 只能用于 kind=state', { field: 'kind' });
  }
  const detect = {
    types: [...detectIn.types],
    dedupe: requireBool(detectIn.dedupe, 'detect.dedupe', true),
    mergeWindowSec: requireInt(detectIn.mergeWindowSec, 'detect.mergeWindowSec', { min: 0, max: 3600, fallback: 90 }),
    stateConfirmCount: requireInt(detectIn.stateConfirmCount, 'detect.stateConfirmCount', { min: 1, max: 5, fallback: 2 }),
    stateMinDurationSec: requireInt(detectIn.stateMinDurationSec, 'detect.stateMinDurationSec', { min: 0, max: 86400, fallback: 180 }),
    minAddedBlocks: requireInt(detectIn.minAddedBlocks, 'detect.minAddedBlocks', { min: 0, max: 1000, fallback: 1 }),
    minModifiedBlocks: requireInt(detectIn.minModifiedBlocks, 'detect.minModifiedBlocks', { min: 0, max: 1000, fallback: 1 })
  };

  // policy
  const policyIn = input.policy ?? {};
  checkObject(policyIn, { label: 'policy', allow: ['rules', 'minScore', 'keywords', 'minPriority', 'maxPerDay', 'quietHours', 'modelScreen'] });
  // 规则只有 block / downrank / boost 三种。旧 keywords/minPriority 只作为迁移输入：
  // 有 rules 时以 rules 为准，旧字段不再参与判定。
  const rules = normalizeRules(policyIn.rules !== undefined ? policyIn.rules : legacyRules(policyIn));
  const minScore = policyIn.minScore !== undefined
    ? requireInt(policyIn.minScore, 'policy.minScore', { min: 0, max: 100, fallback: 0 })
    : requireInt(policyIn.minPriority, 'policy.minPriority', { min: 0, max: 100, fallback: 0 });
  const policy = {
    rules,
    minScore,
    // 兼容投影：只读派生值，运行时仍以 rules 为准。保留是为了旧工具/旧测试不立刻断。
    keywords: {
      include: rules.filter(rule => rule.type === 'boost').map(rule => rule.pattern),
      exclude: rules.filter(rule => rule.type === 'block').map(rule => rule.pattern),
      weight: rules.find(rule => rule.type === 'boost')?.weight ?? 20
    },
    minPriority: minScore,
    maxPerDay: requireInt(policyIn.maxPerDay, 'policy.maxPerDay', { min: 0, max: 500, fallback: 20 }),
    // S1 Phase 3：模型权限。inherit=跟随全局 subscriptions.analysis.enabled；
    // none=不调用；enrich=只增强摘要；gate=仅 CONTENT 且可否决（有界等待）。
    // 2026-12-10 起 processing 是权威开关；modelScreen 只保留读取兼容。
    modelScreen: (() => {
      const raw = policyIn.modelScreen;
      if (raw === undefined || raw === null) return 'inherit';
      if (!['inherit', 'none', 'enrich', 'gate'].includes(String(raw))) {
        throw subError('INVALID_VALUE', 'policy.modelScreen 只能是 inherit / none / enrich / gate', { field: 'policy.modelScreen' });
      }
      return String(raw);
    })(),
    quietHours: (policyIn.quietHours === undefined || policyIn.quietHours === null)
      ? null
      : (() => {
        if (!Array.isArray(policyIn.quietHours) || policyIn.quietHours.length !== 2) {
          throw subError('INVALID_VALUE', 'policy.quietHours 必须是 [开始小时, 结束小时]', { field: 'policy.quietHours' });
        }
        return policyIn.quietHours.map(v => requireInt(v, 'policy.quietHours', { min: 0, max: 24 }));
      })()
  };

  // 信息处理层：规则审查 / AI 审查 / AI 总结。缺项默认开启；结构性事件在运行时旁路。
  // 旧 modelScreen=none 是显式 opt-out，归一化时保留为 AI 两段关闭。
  const processing = input.processing === undefined && policy.modelScreen === 'none'
    ? { rules: true, aiReview: false, aiSummary: false }
    : normalizeProcessing(input.processing);

  // analyze：onChangeOnly 是固定语义，不接受 false（否则就是"常驻调模型"）
  const analyzeIn = input.analyze ?? {};
  checkObject(analyzeIn, { label: 'analyze', allow: ['enabled', 'provider', 'model', 'prompt', 'language', 'onChangeOnly', 'maxInputChars'] });
  if (analyzeIn.onChangeOnly === false) {
    throw subError('INVALID_VALUE', 'analyze.onChangeOnly 固定为 true', {
      field: 'analyze.onChangeOnly',
      hint: '分析层只对真实变更调用；常驻模型调用不在本系统设计内'
    });
  }
  const analyze = {
    enabled: requireBool(analyzeIn.enabled, 'analyze.enabled', false),
    provider: analyzeIn.provider === undefined ? '' : requireString(analyzeIn.provider, 'analyze.provider', { max: 100, allowEmpty: true }),
    model: analyzeIn.model === undefined ? '' : requireString(analyzeIn.model, 'analyze.model', { max: 120, allowEmpty: true }),
    prompt: requireEnum(analyzeIn.prompt, 'analyze.prompt', ['compare-and-summarize', 'diff-only', 'none'], 'compare-and-summarize'),
    language: analyzeIn.language === undefined ? 'zh-CN' : requireString(analyzeIn.language, 'analyze.language', { max: 20 }),
    onChangeOnly: true,
    maxInputChars: requireInt(analyzeIn.maxInputChars, 'analyze.maxInputChars', { min: 500, max: 60000, fallback: 8000 })
  };

  // deliver
  const deliverIn = input.deliver;
  if (!deliverIn) throw subError('MISSING_FIELD', '缺少 deliver', { field: 'deliver', missing: ['deliver'] });
  checkObject(deliverIn, { label: 'deliver', allow: ['channel', 'priority', 'group', 'twoStage', 'mention'] });
  const deliver = {
    channel: requireEnum(deliverIn.channel, 'deliver.channel', DELIVER_CHANNELS, 'sqlite-events'),
    priority: requireInt(deliverIn.priority, 'deliver.priority', { min: 0, max: 100, fallback: 50 }),
    group: deliverIn.group === undefined ? '' : requireString(deliverIn.group, 'deliver.group', { max: 40, allowEmpty: true }),
    twoStage: requireBool(deliverIn.twoStage, 'deliver.twoStage', true),
    // 群通知是否 @ 订阅发起人：只对"到点/开播"这类时效事件生效，默认不 @。
    mention: requireEnum(deliverIn.mention, 'deliver.mention', ['none', 'creator'], 'none')
  };

  // deadline / state 的专属块
  //
  // extract 是「怎么从内容里读出时刻」的声明，trigger 是「什么时候发」的声明。
  // 两者都不含站点知识：新增一个站点只需要换正则和时区，不需要改代码。
  let extract = null;
  let trigger = null;
  if (kind === 'deadline') {
    const eIn = input.extract;
    if (!eIn) {
      throw subError('MISSING_FIELD', 'kind=deadline 需要 extract（怎么从内容里抽出时刻）', {
        field: 'extract', missing: ['extract'],
        hint: '至少给 patterns：正则可以命中整块文本，用命名分组取出数字，例如 "(?<mo>\\\\d{1,2})月(?<d>\\\\d{1,2})日\\\\s*(?<h>\\\\d{1,2}):(?<mi>\\\\d{2})"'
      });
    }
    checkObject(eIn, { label: 'extract', allow: ['timezone', 'patterns', 'idFrom'] });
    if (!Array.isArray(eIn.patterns) || eIn.patterns.length === 0) {
      throw subError('MISSING_FIELD', 'extract.patterns 至少 1 条', { field: 'extract.patterns', missing: ['extract.patterns'] });
    }
    if (eIn.patterns.length > MAX_PATTERNS) {
      throw subError('INVALID_VALUE', `extract.patterns 最多 ${MAX_PATTERNS} 条`, { field: 'extract.patterns' });
    }
    const patterns = eIn.patterns.map((pattern, index) => normalizePattern(pattern, index));
    const timezone = eIn.timezone === undefined
      ? 'Asia/Shanghai'
      : requireString(eIn.timezone, 'extract.timezone', { max: 60 });
    if (!resolveZone(timezone)) {
      throw subError('INVALID_VALUE', `extract.timezone 不是合法时区：${timezone}`, {
        field: 'extract.timezone', hint: '用 IANA 名（Asia/Shanghai）或固定偏移写法（UTC+8）'
      });
    }
    extract = {
      timezone,
      patterns,
      idFrom: requireEnum(eIn.idFrom, 'extract.idFrom', DEADLINE_ID_FROM, 'auto')
    };

    const tIn = input.trigger ?? {};
    checkObject(tIn, { label: 'trigger', allow: ['leadMinutes', 'atStart', 'graceMinutes', 'onMoved', 'onRemoved'] });
    const leads = tIn.leadMinutes === undefined
      ? [1440, 60, 15]
      : (Array.isArray(tIn.leadMinutes)
        ? tIn.leadMinutes.map(value => requireInt(value, 'trigger.leadMinutes', { min: 0, max: 525600 }))
        : (() => { throw subError('INVALID_VALUE', 'trigger.leadMinutes 必须是整数数组（分钟）', { field: 'trigger.leadMinutes' }); })());
    if (leads.length > 10) throw subError('INVALID_VALUE', 'trigger.leadMinutes 最多 10 档', { field: 'trigger.leadMinutes' });
    trigger = {
      leadMinutes: [...new Set(leads)].sort((a, b) => b - a),
      atStart: requireBool(tIn.atStart, 'trigger.atStart', true),
      graceMinutes: requireInt(tIn.graceMinutes, 'trigger.graceMinutes', { min: 0, max: 1440, fallback: 15 }),
      onMoved: requireEnum(tIn.onMoved, 'trigger.onMoved', TRIGGER_ON_MOVED, 'notify'),
      onRemoved: requireEnum(tIn.onRemoved, 'trigger.onRemoved', TRIGGER_ON_REMOVED, 'cancel')
    };
  }
  if (input.extract !== undefined && kind !== 'deadline') {
    throw subError('INVALID_VALUE', '只有 kind=deadline 才能写 extract（时间抽取只对期限型订阅生效）', { field: 'extract' });
  }
  if (input.trigger !== undefined && kind !== 'deadline') {
    throw subError('INVALID_VALUE', '只有 kind=deadline 才能写 trigger', { field: 'trigger' });
  }
  if (input.deadline !== undefined) {
    throw subError('INVALID_VALUE', 'deadline 块已由 extract / trigger 取代（旧字段从未实现）', {
      field: 'deadline', hint: '改用 extract.patterns + trigger.leadMinutes'
    });
  }

  let state = null;
  if (kind === 'state') {
    const sIn = input.state ?? {};
    checkObject(sIn, { label: 'state', allow: ['fields'] });
    if (!Array.isArray(sIn.fields) || sIn.fields.length === 0) {
      throw subError('MISSING_FIELD', 'kind=state 需要 state.fields', { field: 'state.fields', missing: ['state.fields'] });
    }
    state = {
      fields: sIn.fields.map((field, index) => {
        checkObject(field, { label: `state.fields[${index}]`, allow: ['name', 'path', 'unit', 'tolerance'] });
        return {
          name: requireString(field.name, `state.fields[${index}].name`, { max: 80 }),
          path: requireString(field.path, `state.fields[${index}].path`, { max: 300 }),
          unit: field.unit === undefined ? '' : requireString(field.unit, `state.fields[${index}].unit`, { max: 40, allowEmpty: true }),
          tolerance: field.tolerance === undefined ? 0 : field.tolerance
        };
      })
    };
  }
  if (input.state !== undefined && kind !== 'state') {
    throw subError('INVALID_VALUE', '只有 kind=state 才能写 state 块', { field: 'state' });
  }

  // 内容过滤：按适配器给出的块类型收窄事件（B 站动态的 video/image/text/forward…）。
  // 只影响"要不要为这个块产事件"，不改变抓取、快照或块 hash —— 老订阅升级不会因此重放一轮。
  let filter = null;
  if (input.filter !== undefined && input.filter !== null) {
    checkObject(input.filter, { label: 'filter', allow: ['kinds'] });
    if (!Array.isArray(input.filter.kinds) || input.filter.kinds.length === 0) {
      throw subError('MISSING_FIELD', 'filter.kinds 至少 1 项', { field: 'filter.kinds', missing: ['filter.kinds'] });
    }
    if (input.filter.kinds.length > 8) {
      throw subError('INVALID_VALUE', 'filter.kinds 最多 8 项', { field: 'filter.kinds' });
    }
    const kinds = [...new Set(input.filter.kinds.map((value, index) =>
      requireString(value, `filter.kinds[${index}]`, { max: 32 }).toLowerCase()))];
    filter = { kinds };
  }

  // notify（N2）：订阅级通知意图。缺省 = 按旧规则推导（全局 delivery.types 就是全部），
  // 因此旧订阅不加字段也保持原行为；显式声明后只能收窄，不能突破全局天花板。
  const notifyIn = input.notify;
  let notify = null;
  if (notifyIn !== undefined && notifyIn !== null) {
    checkObject(notifyIn, { label: 'notify', allow: ['mode', 'types', 'maxModelPerDay', 'window', 'maxAgeSec', 'detail'] });
    // 通知形态（2026-12-07）：订阅级，作用域只负责"允许哪些"。缺省 = 旧行为（按作用域推导）。
    //   immediate：有新内容就逐条推；daily/weekly：进日报/周报；silent：只入库。
    let notifyMode = null;
    if (notifyIn.mode !== undefined && notifyIn.mode !== null) {
      notifyMode = requireEnum(notifyIn.mode, 'notify.mode', ['immediate', 'daily', 'weekly', 'mixed', 'silent']);
    }
    const notifyTypes = optionalStringArray(notifyIn.types, 'notify.types') ?? [];
    const detectable = new Set(expandEventTypes(detect.types));
    for (const type of notifyTypes) {
      if (!EVENT_TYPES.includes(type)) {
        throw subError('INVALID_VALUE', `未知事件类型 '${type}'`, { field: 'notify.types', hint: `允许：${EVENT_TYPES.join(' / ')}` });
      }
      if (RETIRED_TYPE_SET.has(type) && !legacyTypeSet.has(type)) {
        retiredHits.push({ type, field: 'notify.types' });
      }
      // 子集按别名展开后判断：声明 ADDED 时可用 CONTENT_CREATED 表达“有新内容就推”。
      if (!expandEventTypes([type]).every(expanded => detectable.has(expanded))) {
        throw subError('INVALID_VALUE', `notify.types 必须是 detect.types 的子集（'${type}' 不在 detect.types 里）`, {
          field: 'notify.types', hint: '先让 detect.types 产出，再声明推不推'
        });
      }
    }
    // 2026-12-13：新定义默认摘要；live/掉脑人等例外由订阅显式设置 detail 保留。
    notify = { types: [...new Set(notifyTypes)], detail: 'summary' };
    if (notifyMode) notify.mode = notifyMode;
    // 日报详细度：auto=40 字摘要；full=标题 + 完整新增/修改（旧→新）；summary=只摘要。
    if (notifyIn.detail !== undefined && notifyIn.detail !== null) {
      notify.detail = requireEnum(notifyIn.detail, 'notify.detail', ['auto', 'full', 'summary']);
    }
    if (notifyIn.maxModelPerDay !== undefined && notifyIn.maxModelPerDay !== null) {
      notify.maxModelPerDay = requireInt(notifyIn.maxModelPerDay, 'notify.maxModelPerDay', { min: 0, max: 500 });
    }
    // N3：通知窗口（支持跨午夜）+ 内容事件的等待上限。
    if (notifyIn.window !== undefined && notifyIn.window !== null) {
      checkObject(notifyIn.window, { label: 'notify.window', allow: ['from', 'to', 'timezone'] });
      const from = requireString(notifyIn.window.from, 'notify.window.from', { max: 5 });
      const to = requireString(notifyIn.window.to, 'notify.window.to', { max: 5 });
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(from) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(to)) {
        throw subError('INVALID_VALUE', 'notify.window 的 from/to 必须是 HH:MM', { field: 'notify.window.from' });
      }
      if (from === to) throw subError('INVALID_VALUE', 'notify.window 起止相同等于全天，改用不设置窗口', { field: 'notify.window' });
      const timezone = notifyIn.window.timezone === undefined || notifyIn.window.timezone === null
        ? scheduleTimezone
        : requireString(notifyIn.window.timezone, 'notify.window.timezone', { max: 64 });
      try {
        new Intl.DateTimeFormat('en-GB', { timeZone: timezone }).format(new Date());
      } catch {
        throw subError('INVALID_VALUE', `未知时区：${timezone}`, { field: 'notify.window.timezone' });
      }
      notify.window = { from, to, timezone };
    }
    if (notifyIn.maxAgeSec !== undefined && notifyIn.maxAgeSec !== null) {
      notify.maxAgeSec = requireInt(notifyIn.maxAgeSec, 'notify.maxAgeSec', { min: 0, max: 604800 });
    }
  }

  const normalized = {
    id,
    schemaVersion: SCHEMA_VERSION,
    name,
    description,
    kind,
    enabled: requireBool(input.enabled, 'enabled', true),
    schedule: { tier, intervalSec, mode, activeHours, timezone: scheduleTimezone, ...(windows ? { windows } : {}) },
    sources,
    detect,
    policy,
    processing,
    analyze,
    deliver
  };
  if (notify) normalized.notify = notify;
  if (extract) normalized.extract = extract;
  if (trigger) normalized.trigger = trigger;
  if (state) normalized.state = state;
  if (filter) normalized.filter = filter;
  // 退役类型放到最后再拒：结构/必填错误优先（老测试与调用方按 INVALID_MISSING 处理）。
  if (retiredHits.length) {
    const hit = retiredHits[0];
    throw subError('TYPE_RETIRED', `事件类型 '${hit.type}' 已退役，不能再声明`, {
      field: hit.field,
      hint: `该类型从来没有生产路径；可声明：${CREATABLE_EVENT_TYPES.join(' / ')}`,
      retired: [...RETIRED_EVENT_TYPES]
    });
  }
  return normalized;
}

function normalizeSource(source, index, tier, { networkProfiles = [] } = {}) {
  const label = `sources[${index}]`;
  checkObject(source, {
    label,
    allow: ['adapter', 'role', 'url', 'method', 'appId', 'repo', 'roomId', 'intervalSec',
      'headers', 'secretsRef', 'normalize', 'blocks', 'network',
      'playerId', 'playerName', 'limit', 'selectors', 'itemsPath', 'idField', 'titleFields', 'publishedAtField',
      'fields', 'maxItems', 'uid',
      'platform', 'confirmChecks', 'dedupWindowSec', 'notifyMaxAgeSec', 'rotationAsLive',
      'api', 'page', 'section']
  });
  const adapter = requireEnum(source.adapter, `${label}.adapter`, ADAPTERS);
  const out = { adapter };
  if (source.role !== undefined && source.role !== null) {
    out.role = requireEnum(source.role, `${label}.role`, ['primary', 'fallback']);
  }
  // 网络出口：'direct' 恒可用；其余必须是已配置的 profile 名。
  const network = source.network === undefined ? 'direct' : requireString(source.network, `${label}.network`, { max: 40 });
  if (network !== 'direct' && !networkProfiles.includes(network)) {
    throw subError('INVALID_VALUE', `未知的网络配置：${network}`, {
      field: `${label}.network`,
      hint: '可用的网络配置见 GET /api/subscriptions/_meta 的 network.profiles',
      available: ['direct', ...networkProfiles]
    });
  }
  out.network = network;
  if (source.url !== undefined) {
    const url = requireString(source.url, `${label}.url`, { max: 2000 });
    let parsed;
    try { parsed = new URL(url); } catch { throw subError('INVALID_VALUE', `${label}.url 不是合法 URL`, { field: `${label}.url` }); }
    if (!/^https?:$/.test(parsed.protocol)) {
      throw subError('INVALID_VALUE', `${label}.url 只允许 http/https`, { field: `${label}.url` });
    }
    out.url = url;
  }
  if (source.method !== undefined) out.method = requireEnum(source.method, `${label}.method`, ['GET', 'HEAD'], 'GET');
  if (source.appId !== undefined) out.appId = requireInt(source.appId, `${label}.appId`, { min: 1, max: 999999999 });
  if (source.repo !== undefined) out.repo = requireString(source.repo, `${label}.repo`, { max: 200, pattern: /^[\w.-]+\/[\w.-]+$/ });
  if (source.roomId !== undefined) out.roomId = requireInt(source.roomId, `${label}.roomId`, { min: 1, max: 999999999 });
  if (source.platform !== undefined) out.platform = requireEnum(source.platform, `${label}.platform`, ['bilibili', 'douyu'], 'bilibili');
  if (source.confirmChecks !== undefined) out.confirmChecks = requireInt(source.confirmChecks, `${label}.confirmChecks`, { min: 1, max: 5 });
  if (source.dedupWindowSec !== undefined) out.dedupWindowSec = requireInt(source.dedupWindowSec, `${label}.dedupWindowSec`, { min: 0, max: 86400 });
  if (source.notifyMaxAgeSec !== undefined) out.notifyMaxAgeSec = requireInt(source.notifyMaxAgeSec, `${label}.notifyMaxAgeSec`, { min: 0, max: 86400 });
  if (source.rotationAsLive !== undefined) out.rotationAsLive = source.rotationAsLive === true;
  if (source.selectors !== undefined) {
    if (!Array.isArray(source.selectors) || source.selectors.length === 0 || source.selectors.length > 5) {
      throw subError('INVALID_VALUE', `${label}.selectors 必须是 1–5 个 CSS 选择器`, { field: `${label}.selectors` });
    }
    out.selectors = source.selectors.map((selector, position) =>
      requireString(selector, `${label}.selectors[${position}]`, { max: 200 }));
  }
  if (source.uid !== undefined) out.uid = requireString(String(source.uid), `${label}.uid`, { max: 20, pattern: /^\d{1,20}$/ });
  if (source.playerId !== undefined) {
    out.playerId = requireString(source.playerId, `${label}.playerId`, { max: 40, pattern: /^[A-Za-z0-9_.-]{3,40}$/ });
  }
  if (adapter === 'battlefield6-matches' && source.playerName !== undefined) {
    out.playerName = requireString(source.playerName, `${label}.playerName`, { max: 100 });
  }
  if (source.limit !== undefined) out.limit = requireInt(source.limit, `${label}.limit`, { min: 1, max: 50 });
  if (source.itemsPath !== undefined) out.itemsPath = requireString(source.itemsPath, `${label}.itemsPath`, { max: 200 });
  // MediaWiki：api 是 api.php 的完整地址，page 是页面标题（可以带斜杠命名空间）。
  if (source.api !== undefined) {
    const api = requireString(source.api, `${label}.api`, { max: 2000 });
    let parsed;
    try { parsed = new URL(api); } catch { throw subError('INVALID_VALUE', `${label}.api 不是合法 URL`, { field: `${label}.api` }); }
    if (!/^https?:$/.test(parsed.protocol)) {
      throw subError('INVALID_VALUE', `${label}.api 只允许 http/https`, { field: `${label}.api` });
    }
    out.api = api;
  }
  if (source.page !== undefined) out.page = requireString(source.page, `${label}.page`, { max: 200 });
  if (source.section !== undefined) out.section = requireInt(source.section, `${label}.section`, { min: 1, max: 999 });
  if (source.idField !== undefined) out.idField = requireString(source.idField, `${label}.idField`, { max: 100 });
  if (source.publishedAtField !== undefined) {
    out.publishedAtField = requireString(source.publishedAtField, `${label}.publishedAtField`, { max: 100 });
  }
  if (source.maxItems !== undefined) out.maxItems = requireInt(source.maxItems, `${label}.maxItems`, { min: 1, max: 50 });
  if (source.titleFields !== undefined) {
    if (!Array.isArray(source.titleFields) || source.titleFields.length === 0 || source.titleFields.length > 5) {
      throw subError('INVALID_VALUE', `${label}.titleFields 必须是 1–5 个字段路径`, { field: `${label}.titleFields` });
    }
    out.titleFields = source.titleFields.map((field, position) =>
      requireString(field, `${label}.titleFields[${position}]`, { max: 100 }));
  }
  if (source.fields !== undefined) {
    if (!Array.isArray(source.fields) || source.fields.length === 0 || source.fields.length > 10) {
      throw subError('INVALID_VALUE', `${label}.fields 必须是 1–10 个 { path, label } 项`, { field: `${label}.fields` });
    }
    out.fields = source.fields.map((field, position) => {
      const fieldLabel = `${label}.fields[${position}]`;
      if (!field || typeof field !== 'object' || Array.isArray(field)) {
        throw subError('INVALID_VALUE', `${fieldLabel} 必须是 { path, label } 对象`, { field: fieldLabel });
      }
      const extra = Object.keys(field).filter(key => !['path', 'label'].includes(key));
      if (extra.length) {
        throw subError('UNKNOWN_FIELD', `${fieldLabel} 只接受 path / label`, { field: `${fieldLabel}.${extra[0]}`, hint: '可用字段：path、label' });
      }
      return {
        path: requireString(field.path, `${fieldLabel}.path`, { max: 200 }),
        label: field.label === undefined ? '' : requireString(field.label, `${fieldLabel}.label`, { max: 40 })
      };
    });
  }
  if (source.intervalSec !== undefined) out.intervalSec = requireInt(source.intervalSec, `${label}.intervalSec`, { min: 10, max: 21600 });
  if (source.secretsRef !== undefined) out.secretsRef = requireString(source.secretsRef, `${label}.secretsRef`, { max: 120 });
  if (source.headers !== undefined) {
    checkObject(source.headers, { label: `${label}.headers`, allow: Object.keys(source.headers) });
    for (const [key, value] of Object.entries(source.headers)) {
      if (/authorization|cookie|token|api[-_]?key|secret/i.test(key)) {
        throw subError('INVALID_VALUE', `${label}.headers 不允许放凭据（${key}）`, {
          field: `${label}.headers.${key}`,
          hint: '凭据请走 secretsRef；凭据不得出现在订阅定义中'
        });
      }
      out.headers = out.headers ?? {};
      out.headers[key] = requireString(value, `${label}.headers.${key}`, { max: 300 });
    }
  }
  if (source.normalize !== undefined) {
    checkObject(source.normalize, { label: `${label}.normalize`, allow: ['stripTags', 'stripPatterns', 'killSelectors'] });
    out.normalize = {
      stripTags: optionalStringArray(source.normalize.stripTags, `${label}.normalize.stripTags`) ?? [],
      stripPatterns: optionalStringArray(source.normalize.stripPatterns, `${label}.normalize.stripPatterns`) ?? [],
      killSelectors: optionalStringArray(source.normalize.killSelectors, `${label}.normalize.killSelectors`) ?? []
    };
    for (const pattern of out.normalize.stripPatterns) {
      try { new RegExp(pattern); } catch { throw subError('INVALID_VALUE', `${label}.normalize.stripPatterns 正则非法：${pattern}`, { field: `${label}.normalize.stripPatterns` }); }
    }
  }
  if (source.blocks !== undefined) {
    checkObject(source.blocks, { label: `${label}.blocks`, allow: ['splitBy', 'maxBlocks'] });
    out.blocks = {
      splitBy: requireEnum(source.blocks.splitBy, `${label}.blocks.splitBy`, ['heading', 'paragraph', 'list-item', 'auto'], 'auto'),
      maxBlocks: requireInt(source.blocks.maxBlocks, `${label}.blocks.maxBlocks`, { min: 1, max: 10000, fallback: 2000 })
    };
  }

  // 各 adapter 的必填参数：与 ADAPTER_DESCRIPTIONS[].params.required 同源。
  const missing = requiredFieldsOfAdapter(adapter).filter(key => out[key] === undefined);
  if (missing.length) {
    throw subError('MISSING_FIELD', `${label} 缺少 ${missing.join(', ')}`, { field: `${label}.${missing[0]}`, missing: missing.map(k => `${label}.${k}`) });
  }
  if (tier === 'LIVE' && adapter !== 'live-status') {
    throw subError('INVALID_VALUE', 'LIVE 档只允许 live-status 适配器', {
      field: 'schedule.tier',
      hint: '高频只给结构化状态接口，网页源不允许 LIVE'
    });
  }
  if (adapter === 'web-html' && (out.intervalSec ?? TIER_INTERVAL[tier] ?? 900) < 60) {
    throw subError('INVALID_VALUE', 'web-html 的最小间隔是 60 秒', { field: `${label}.intervalSec`, hint: '网页源高频会触发反爬' });
  }
  return out;
}

/** 生成 _meta（能力发现）。与接口契约同构，字段只增不删。 */
export function describeCapabilities({ serviceVersion = '0.1.0', networkProfiles = [], delivery = null, analysis = null } = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    service: 'event-subscriber',
    serviceVersion,
    kinds: KINDS,
    tiers: Object.fromEntries(TIERS.map(tier => [tier, { intervalSec: [TIER_INTERVAL[tier], TIER_INTERVAL[tier] * (tier === 'LIVE' ? 1.5 : 3)], note: TIER_NOTE[tier] }])),
    scheduleModes: [...SCHEDULE_MODES],
    adapters: ADAPTER_DESCRIPTIONS.map(adapter => ({ ...adapter })),
    // P3：同一平台的可选传输方式；控制台只做显式切换，不在服务端偷偷回退。
    transports: [
      {
        id: 'bilibili-official', platform: 'bilibili', label: 'B站动态 · 官方接口',
        identifier: 'uid', adapter: 'bilibili-dynamic', credentialRef: 'bilibili'
      },
      {
        id: 'bilibili-rsshub', platform: 'bilibili', label: 'B站动态 · RSSHub',
        identifier: 'uid', adapter: 'rss', urlTemplate: 'https://rsshub.app/bilibili/user/dynamic/{uid}'
      },
      {
        id: 'steam-official', platform: 'steam', label: 'Steam 新闻 · 官方接口',
        identifier: 'appId', adapter: 'steam-news-api'
      },
      {
        id: 'steam-rss', platform: 'steam', label: 'Steam 新闻 · RSS',
        identifier: 'appId', adapter: 'rss',
        urlTemplate: 'https://store.steampowered.com/feeds/news/app/{appId}/?cc=CN&l=schinese'
      }
    ],
    network: {
      profiles: ['direct', ...networkProfiles],
      note: '每个源可单独选择出口（sources[].network）。direct=直连；其余为 config 里配置的 HTTP 代理'
    },
    eventTypes: CREATABLE_EVENT_TYPES,
    eventStatus: EVENT_STATUS,
    // S1 Phase 5：能力的四态与模型模式枚举，供客户端/模型提前知道"能不能承诺通知"。
    capabilityStates: ['ACTIVE_NOTIFY', 'PARTIAL_NOTIFY', 'ACTIVE_RECORD_ONLY', 'REJECTED'],
    modelModes: ['inherit', 'none', 'enrich', 'gate'],
    processing: {
      default: { rules: true, aiReview: true, aiSummary: true },
      ruleTypes: ['block', 'downrank', 'boost'],
      note: '结构性事件默认全部旁路；rules 关闭时跳过规则与 maxPerDay，硬门槛仍生效'
    },
    deadline: {
      // 期限型订阅：从任意源的内容里抽出时刻，再按提前量/到点触发。
      // 站点差异只在 extract.patterns 里，不需要新适配器。
      eventTypes: DEADLINE_EVENT_TYPES,
      extract: {
        timezone: { type: 'string', default: 'Asia/Shanghai', note: 'IANA 名或 UTC+8 这类固定偏移' },
        patterns: {
          type: 'array', max: MAX_PATTERNS,
          note: '正则命中整块文本；用命名分组取值：mo(月) 或 mon(英文月名) 与 d(日) 必填，y(年) h(时) mi(分) s(秒) tz(时区) 可选',
          example: '(?<y>\\d{4})-(?<mo>\\d{2})-(?<d>\\d{2})T(?<h>\\d{2}):(?<mi>\\d{2})'
        },
        idFrom: [...DEADLINE_ID_FROM]
      },
      trigger: {
        leadMinutes: { type: 'array', default: [1440, 60, 15], note: '提前多少分钟发；0 等于到点' },
        atStart: { type: 'boolean', default: true },
        graceMinutes: { type: 'integer', default: 15, note: '错过后多少分钟内仍补发，超过就跳过（不补推旧提醒）' },
        onMoved: TRIGGER_ON_MOVED,
        onRemoved: TRIGGER_ON_REMOVED
      },
      note: '时间会变、有多条、或要跟源 → 用 deadline；一句话定死的一次性提醒用提醒工具'
    },
    delivery: {
      // 投递是可选层：enabled=false 时事件只入库（P0 观测阶段）
      available: true,
      statuses: EVENT_STATUS,
      // S1 Phase 5：当前实际配置（只读快照）。configuredTypes 为空 = 不按类型收窄。
      configuredTypes: Array.isArray(delivery?.types) ? delivery.types.map(String) : [],
      enabled: delivery?.enabled !== false,
      analysisEnabled: analysis?.enabled === true,
      capabilityNote: '创建成功 ≠ 通知已生效：用 x_subscription_why / GET /api/subscriptions/:id 的 capability 查看四态与原因码',
      scopePolicies: {
        owner: ['immediate'],
        group: ['none', 'owner-digest', 'qq-immediate', 'qq-digest'],
        personal: ['none', 'qq-immediate', 'qq-digest']
      },
      // P1：qq-digest 群可额外开即时通道；群内升级默认直接生效，可改为需 Owner 批准。
      channelOptions: {
        allowImmediate: '仅群作用域，且只对 qq-immediate / qq-digest 有意义（默认 false）',
        upgradeApproval: ['none', 'owner']
      },
      note: '抓取频率由 schedule 决定。通知由服务端作用域策略决定，订阅定义不能设置平台目的地。'
    },
    errorCodes: ERROR_CODES,
    limits: { maxSubscriptions: 200, maxSourcesPerSubscription: 8 },
    auth: { scheme: 'console-token', source: 'config.server.token' },
    docs: { subscriptionSchema: '/api/subscriptions/_meta/schema' }
  };
}

const TIER_NOTE = {
  A: '仅 API 类源',
  B: '中等反爬敏感',
  C: '网页类默认',
  D: '低时效',
  LIVE: '仅结构化状态接口（开播）'
};

// 控制台来源选择器依赖这里的 fields / defaults；params 继续保留给旧读取方。
// 以下 placeholder 均为明显非真实的合成占位，不对应任何真实账号、房间或玩家。
const ADAPTER_DESCRIPTIONS = [
  {
    id: 'steam-news-api', label: 'Steam 新闻', description: 'Steam 新闻；结构化，支持条件请求',
    tiers: ['A', 'B', 'C'], defaultTier: 'B', defaultIntervalSec: 1800,
    defaultDetectTypes: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'],
    scopeKinds: ['owner', 'group'],
    params: { appId: { type: 'integer', required: true } },
    fields: [{ key: 'appId', label: 'Steam AppID', type: 'integer', required: true, placeholder: '730', help: 'Steam 商店/新闻页的 AppID，例如 CS2 为 730。' }],
    implemented: true
  },
  {
    id: 'github-release', label: 'GitHub Release', description: 'GitHub Release',
    tiers: ['A'], defaultTier: 'A', defaultIntervalSec: 900,
    defaultDetectTypes: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'],
    scopeKinds: ['owner'],
    params: { repo: { type: 'string', required: true } },
    fields: [{ key: 'repo', label: '仓库', type: 'string', required: true, placeholder: 'owner/repo', help: '只对 Owner 私聊开放；群订阅不使用带 token 的来源。' }],
    implemented: true
  },
  {
    id: 'rss', label: 'RSS / Atom', description: 'RSS/Atom 订阅',
    tiers: ['B', 'C', 'D'], defaultTier: 'C', defaultIntervalSec: 1800,
    defaultDetectTypes: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'],
    scopeKinds: ['owner', 'group'],
    params: { url: { type: 'uri', required: true } },
    fields: [{ key: 'url', label: 'Feed URL', type: 'uri', required: true, placeholder: 'https://example.com/feed.xml', help: '支持 RSS 2.0 / Atom；B站也可用 RSSHub 路由。' }],
    implemented: true
  },
  {
    id: 'bilibili-dynamic', label: 'B站动态', description: 'B站 UP 主动态（buvid 激活 + WBI 签名；可选登录态 Cookie）',
    tiers: ['B', 'C'], defaultTier: 'C', defaultIntervalSec: 1800,
    defaultDetectTypes: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'],
    scopeKinds: ['owner', 'group'], credentialRef: 'bilibili',
    params: { uid: { type: 'string', required: true } },
    fields: [{ key: 'uid', label: 'UP 主 UID', type: 'string', required: true, placeholder: '10000001', help: 'B站空间数字 UID（示例占位，非真实账号）；空响应较常见时可配置来源凭据或改用 RSSHub。' }], // placeholder 为合成占位
    implemented: true
  },
  {
    id: 'battlefield6-matches', label: 'BF6 战报', description: 'Battlefield 6 战报（公开 tracker 接口，新对局产事件）',
    tiers: ['B', 'C'], defaultTier: 'B', defaultIntervalSec: 900, defaultScheduleMode: 'on-demand',
    defaultDetectTypes: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'],
    scopeKinds: ['owner', 'group'],
    params: { playerId: { type: 'string', required: true }, limit: { type: 'integer', required: false } },
    fields: [
      { key: 'playerId', label: '玩家 ID', type: 'string', required: true, placeholder: 'example-player', help: 'battlefield6tracker 的玩家标识（示例占位，非真实玩家）。' }, // placeholder 为合成占位
      { key: 'limit', label: '每次保留对局数', type: 'integer', required: false, default: 50, placeholder: '50', help: '1–50；首版建议 50。' }
    ],
    implemented: true
  },
  {
    id: 'web-html', label: '网页区块', description: '网页区块比对（CSS 选择器抽取）',
    tiers: ['B', 'C', 'D'], defaultTier: 'C', defaultIntervalSec: 1800,
    defaultDetectTypes: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'],
    scopeKinds: ['owner', 'group'],
    params: { url: { type: 'uri', required: true }, selectors: { type: 'array', required: false } },
    fields: [
      { key: 'url', label: '页面 URL', type: 'uri', required: true, placeholder: 'https://example.com/news', help: '只抓 http/https 页面。' },
      { key: 'selectors', label: 'CSS 选择器', type: 'array', required: false, placeholder: '#content-list .item', help: '逗号或换行分隔；留空使用适配器默认。' }
    ],
    implemented: true
  },
  {
    id: 'live-status', label: '直播状态', description: '直播开播状态（边沿触发 + 去抖 + 冷却 + 不补推旧直播）',
    tiers: ['LIVE', 'B', 'C'], defaultTier: 'B', defaultIntervalSec: 300,
    defaultDetectTypes: ['STATE_FLIPPED'],
    scopeKinds: ['owner', 'group'],
    params: { roomId: { type: 'integer', required: true }, platform: { type: 'string', enum: ['bilibili', 'douyu'], required: false } },
    fields: [
      { key: 'platform', label: '平台', type: 'enum', required: false, default: 'bilibili', options: [{ value: 'bilibili', label: 'B站' }, { value: 'douyu', label: '斗鱼' }] },
      { key: 'roomId', label: '直播间 ID', type: 'integer', required: true, placeholder: '20000002', help: '开播/下播边沿触发，不补推历史直播（示例占位，非真实直播间）。' } // placeholder 为合成占位
    ],
    implemented: true
  },
  {
    id: 'field-watch', label: 'JSON 字段', description: '结构化字段/列表监控（URL + JSON 指针，免写适配器）',
    tiers: ['B', 'C', 'D'], defaultTier: 'C', defaultIntervalSec: 1800,
    defaultDetectTypes: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'],
    scopeKinds: ['owner', 'group'],
    params: { url: { type: 'uri', required: true }, itemsPath: { type: 'string', required: false }, fields: { type: 'array', required: false } },
    fields: [
      { key: 'url', label: 'JSON URL', type: 'uri', required: true, placeholder: 'https://example.com/api.json', help: '返回 JSON 的 http/https 地址。' },
      { key: 'itemsPath', label: '列表路径', type: 'string', required: false, placeholder: 'data.items', help: '点分路径；留空按根节点处理。' },
      { key: 'fields', label: '字段映射（高级）', type: 'array', required: false, advanced: true, help: '仅高级配置使用；P1 表单暂不展开。' }
    ],
    implemented: true
  },
  {
    id: 'mediawiki', label: 'MediaWiki', description: 'MediaWiki API（Liquipedia/Wikipedia）：走 action=parse，页面 HTML 直抓会 403',
    tiers: ['B', 'C', 'D'], defaultTier: 'C', defaultIntervalSec: 1800,
    defaultDetectTypes: ['CONTENT_BLOCK_ADDED', 'CONTENT_BLOCK_MODIFIED'],
    scopeKinds: ['owner', 'group'],
    params: { api: { type: 'uri', required: true }, page: { type: 'string', required: true }, selectors: { type: 'array', required: false }, section: { type: 'integer', required: false } },
    fields: [
      { key: 'api', label: 'API 地址', type: 'uri', required: true, placeholder: 'https://liquipedia.net/.../api.php', help: '必须是 api.php 的完整地址。' },
      { key: 'page', label: '页面标题', type: 'string', required: true, placeholder: 'Page title' },
      { key: 'section', label: '章节编号（可选）', type: 'integer', required: false, advanced: true },
      { key: 'selectors', label: 'CSS 选择器（高级）', type: 'array', required: false, advanced: true }
    ],
    implemented: true
  }
];

const ADAPTER_DESCRIPTION_BY_ID = new Map(ADAPTER_DESCRIPTIONS.map(adapter => [adapter.id, adapter]));

function requiredFieldsOfAdapter(adapterId) {
  const description = ADAPTER_DESCRIPTION_BY_ID.get(String(adapterId ?? ''));
  if (!description) return [];
  return Object.entries(description.params ?? {})
    .filter(([, spec]) => spec?.required === true)
    .map(([key]) => key);
}

/** 适配器的默认档位/间隔唯一来源（与 _meta.adapters / 控制台来源目录同源）。 */
export function adapterDefaults(adapterId) {
  const description = ADAPTER_DESCRIPTION_BY_ID.get(String(adapterId ?? ''));
  if (!description) return null;
  return { tier: description.defaultTier, intervalSec: description.defaultIntervalSec };
}
