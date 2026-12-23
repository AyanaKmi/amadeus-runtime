// 工具分层：core 进本轮 OpenAI tools；optional 只留一行索引，由 tool_load 按需加载。
// 这里是唯一的“什么算一行索引/参数上下限”口径，context-builder 与 prompt-preview 共用。
//
// 边界：tier 只影响 prompt 与本轮工具列表，不改变 registry 可用性、Skill 开关或执行权限。
// 语料「运行与工具」文档是说明，执行依据永远是 registry/config/运行时状态。

// 兼容导出：context-builder / prompt 投影 / 测试都依赖此清单。
// 无法从 registry 动态派生：本模块是纯分层口径，反向 import tools.js 会与
// core-tools / contributor 装配形成循环。新增 core 工具时仍需在定义声明
// （tier 默认 core）之外把 id 登记到这里；新增 optional 工具只需定义写 tier='optional'。
// auditCoreToolTiers() 可在测试/装配审计中检查两层是否漂移。
export const CORE_TOOL_IDS = Object.freeze([
  'send_message', 'finish', 'web_search', 'web_fetch', 'get_message_images', 'revisit_image', 'search_images',
  'show_image_results', 'get_recent_messages', 'get_message_detail', 'corpus_search', 'corpus_read',
  'corpus_topics', 'memory_append', 'memory_query', 'send_visual', 'render_visual', 'visual_history', 'read_video',
  'send_poke', 'get_day_summary',
  'search_messages', 'task_card_start',
  // 卡片内工具（progress/append/summarize/document/history）是条件工具：只有本轮有活跃卡
  // 或需要复盘时才可用，因此走 optional，按需 tool_load，不占每请求的 core schema。
  // 加载器本身必须始终可见，否则 optional 工具永远无法被加载。
  'tool_load'
]);

const CORE = new Set(CORE_TOOL_IDS);

/** 工具层级；注册表默认 core，只有显式 optional 才隐藏 schema。 */
export function toolTier(def) {
  return CORE.has(def?.id) || def?.tier !== 'optional' ? 'core' : 'optional';
}

export function isOptionalTool(def) {
  return toolTier(def) === 'optional';
}

/**
 * 一致性校验：CORE_TOOL_IDS 与 Definition 的 tier 声明/实际分层是否一致。
 * 返回问题列表（空数组表示一致），供测试与装配审计使用；不参与注册、放行或权限判断。
 *
 * @param {ReadonlyArray<{id?: string, tier?: string}>} defs
 * @param {ReadonlyArray<string>} [coreIds] 默认 CORE_TOOL_IDS；测试可传合成清单。
 */
export function auditCoreToolTiers(defs, coreIds = CORE_TOOL_IDS) {
  const ids = [...coreIds];
  const listed = new Set(ids);
  const actualCore = [];
  const declaredCore = [];
  for (const def of defs ?? []) {
    const id = def?.id;
    if (!id) continue;
    if (toolTier(def) === 'core') actualCore.push(id);
    if (def?.tier !== 'optional') declaredCore.push(id);
  }
  const actual = new Set(actualCore);
  const declared = new Set(declaredCore);
  const issues = [];
  if (new Set(ids).size !== ids.length) issues.push('CORE_TOOL_IDS 存在重复条目');
  for (const id of ids) {
    if (!actual.has(id)) issues.push(`CORE_TOOL_IDS 登记 ${id}，但工具分层不是 core`);
  }
  for (const id of actualCore) {
    if (!listed.has(id)) issues.push(`core 工具 ${id} 未登记进 CORE_TOOL_IDS`);
  }
  for (const id of actualCore) {
    if (!declared.has(id)) issues.push(`工具 ${id} 显式声明 optional，却被 CORE_TOOL_IDS 强制为 core`);
  }
  return issues;
}

/** 把可用工具拆成本轮完整 schema 与按需加载两组（保持注册顺序）。 */
export function splitToolDefs(defs) {
  const core = [];
  const optional = [];
  for (const def of defs ?? []) (isOptionalTool(def) ? optional : core).push(def);
  return { core, optional };
}

/** 一句话用途：优先 registerTool 的 summary，否则取描述第一句。 */
export function toolSummary(def, max = 80) {
  const text = String(def?.summary || def?.description || def?.name || '').replace(/\s+/g, ' ').trim();
  if (!text) return String(def?.name || def?.id || '');
  const first = text.split(/(?<=[。！？；;])/)[0] || text;
  return first.replace(/[。；;]$/, '').slice(0, max);
}

function schemaType(prop) {
  const type = Array.isArray(prop?.type) ? prop.type.join('|') : prop?.type;
  return type ? String(type) : '';
}

/**
 * 参数与上下限：只从公开 JSON Schema 与可选 limits 元数据推导。
 * 不读取执行函数、配置值或路径；语料 public 文档可安全使用。
 */
export function toolParameterLines(def) {
  const props = def?.parameters?.properties ?? {};
  const required = new Set(Array.isArray(def?.parameters?.required) ? def.parameters.required : []);
  const lines = [];
  for (const [name, prop] of Object.entries(props)) {
    const bits = [];
    const type = schemaType(prop);
    if (type) bits.push(type);
    if (required.has(name)) bits.push('必填');
    if (Number.isFinite(prop?.maxLength)) bits.push(`≤${prop.maxLength}字`);
    if (Number.isFinite(prop?.maxItems)) bits.push(`≤${prop.maxItems}项`);
    if (Number.isFinite(prop?.minimum)) bits.push(`≥${prop.minimum}`);
    if (Number.isFinite(prop?.maximum)) bits.push(`≤${prop.maximum}`);
    if (Array.isArray(prop?.enum)) bits.push(`可选 ${prop.enum.map(String).join('/').slice(0, 80)}`);
    const desc = String(prop?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    lines.push(`${name}${bits.length ? `（${bits.join('，')}）` : ''}${desc ? `：${desc}` : ''}`);
  }
  return lines;
}

/** 运行时硬上限（不在 JSON Schema 中表达的分页/次数/字节等）。 */
export function toolLimitLines(def) {
  const limits = def?.limits;
  if (!limits || typeof limits !== 'object') return [];
  return Object.entries(limits)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join('/') : String(value)}`);
}

/** optional 工具的一行索引；模型据此决定是否 tool_load。 */
export function renderOptionalToolIndex(defs) {
  const rows = (defs ?? []).filter(Boolean).map((def) => `- ${def.id}：${toolSummary(def)}`);
  if (!rows.length) return '';
  return [
    '【工具索引（按需加载）】以下工具本轮未加载完整参数。需要时先调用 tool_load(id)；要同时加载多个就传 ids 数组（最多 8 个），一次加载比逐个加载少一轮往返。成功后的下一轮才会出现完整定义，未加载前直接调用会被当作未知工具。不要猜测参数，也不要从语料解析参数 schema。',
    ...rows,
    '工具说明与使用口径见语料「运行与工具」。'
  ].join('\n');
}

// 焦点已经定位到某类外部资料时，上下文线索会点名对应读取工具，本轮几乎必然先用一次
// tool_load 换 schema（多一轮模型往返）。这里直接预加载，省掉那一轮；只有工具本来就在
// 本轮可选清单里才有效，不影响可用性、开关或执行权限。
const READ_TOOL_BY_FOCUS = Object.freeze({ bilibili: 'bilibili_read', github: 'github_read' });

/**
 * 本轮要预加载的读取工具。
 * `forward=true`（触发批里还有未内联的合并转发）时加上 `read_forward`：提示词让模型
 * 直接用它展开，不预加载就会先撞“未知工具”再 tool_load。
 * `live=true`（问“在播吗/开播了吗”）时加上订阅三件套：实测一轮 10 次调用里有 4 次
 * 花在逐个 tool_load 上，按意图预加载能直接省掉这几轮。
 * `usage=true`（本轮明确问 token/API/用量）时把用量工具并入 core；无此意图时它仍是一行
 * 索引，由模型按需 `tool_load`（2026-12-07 起不再整轮排除）。
 */
const PRELOAD_BY_INTENT = Object.freeze({
  live: ['x_subscription_data', 'x_subscription_events', 'x_list_subscriptions'],
  // battle：「分析我的战报/战绩/对局」。列表与资料两件套足够定位并读取；事件/诊断仍按需 tool_load。
  battle: ['x_subscription_data', 'x_list_subscriptions'],
  // updates：只在本轮确实问"近况/更新/订阅"且显式开启时使用。会改变 tools schema，
  // 默认关闭（见 store.preloadUpdates），因为 schema 冷启动可能比省下的一轮更贵。
  updates: ['x_subscription_data', 'x_subscription_events', 'x_list_subscriptions'],
  // 用量工具平时只留在索引里；只有本轮明确问 token/API/用量才走到这里，
  // 预加载为的是省掉那次 tool_load 往返。
  usage: ['usage_report'],
  // 域判定已经确认本轮在问游戏；game_lookup 只有这一个，预加载省掉 tool_load 往返。
  game: ['game_lookup'],
  // 短称呼/缩写指人（如「ch 是不是越来越强了」）：who_is 预加载，避免先撞一次 tool_load。
  person: ['who_is'],
});

export function preloadReadTools(resolution, { forward = false, live = false, updates = false, usage = false, game = false, person = false, battle = false } = {}) {
  const ids = [];
  const id = READ_TOOL_BY_FOCUS[resolution?.focus?.kind];
  if (id) ids.push(id);
  if (forward) ids.push('read_forward');
  if (live) ids.push(...PRELOAD_BY_INTENT.live);
  if (battle) ids.push(...PRELOAD_BY_INTENT.battle);
  if (updates) ids.push(...PRELOAD_BY_INTENT.updates);
  if (usage) ids.push(...PRELOAD_BY_INTENT.usage);
  if (game) ids.push(...PRELOAD_BY_INTENT.game);
  if (person) ids.push(...PRELOAD_BY_INTENT.person);
  return [...new Set(ids)];
}

/** Initial request schemas in the same order for preview and runtime. */
export function splitToolDefsForRequest(defs, { windowMode, resolution, forward = false, live = false, updates = false, usage = false, game = false, person = false, battle = false }) {
  if (windowMode) return { core: defs, optional: [], preloaded: [] };
  const { core, optional } = splitToolDefs(defs);
  const preloadIds = new Set(preloadReadTools(resolution, { forward, live, updates, usage, game, person, battle }));
  const preloaded = optional.filter(def => preloadIds.has(def.id));
  return {
    core: [...core, ...preloaded],
    optional: optional.filter(def => !preloadIds.has(def.id)),
    preloaded
  };
}
