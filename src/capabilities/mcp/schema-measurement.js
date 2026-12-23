// Formal MCP schema measurement + summary relevance filtering authority (K-007).
//
// Production reachability: imported by capabilities/mcp/tools.js and
// channels/http/mcp-routes.js for schema sizing, cost measurement, list
// summaries and optional-index token estimates. Test-driver / S0-S2 / T3-T4
// strategy comparison and task-ranking helpers live only in the isolated lab
// module and are never imported or called here.
//
// 测量是 HEURISTIC（默认 ceil(UTF-8 bytes / 4)），不是真实模型 tokenizer；
// 也可以注入 tokenizer（函数或 { count/encode, version }），并在结果中标注版本。
// 本模块不依赖 labs/**、不连接任何服务、不做模型调用。

export const TOKEN_ESTIMATOR = Object.freeze({
  kind: 'HEURISTIC',
  method: 'utf8-bytes/4',
  version: 'heuristic-v1',
  description: '每个工具 schema JSON 的 UTF-8 字节数除以 4 向上取整后求和；非真实模型 tokenizer。'
});

export const DEFAULT_S2_LIMIT = 8;

export function asDefs(value) {
  if (!value) return [];
  return Array.isArray(value) ? value.filter(Boolean) : [value];
}

export function estimatorInfo(options = {}) {
  const tokenizer = options.tokenizer ?? options.estimateTokens;
  if (tokenizer === undefined || tokenizer === null) return TOKEN_ESTIMATOR;
  if (typeof tokenizer === 'function') {
    return Object.freeze({
      kind: 'TOKENIZER',
      method: 'injected-function',
      version: String(options.tokenizerVersion ?? tokenizer.version ?? 'unversioned'),
      description: '调用方注入的 tokenizer 函数。'
    });
  }
  if (tokenizer && (typeof tokenizer.count === 'function' || typeof tokenizer.encode === 'function')) {
    return Object.freeze({
      kind: 'TOKENIZER',
      method: typeof tokenizer.count === 'function' ? 'injected-count' : 'injected-encode',
      version: String(options.tokenizerVersion ?? tokenizer.version ?? 'unversioned'),
      description: '调用方注入的 tokenizer 对象。'
    });
  }
  throw new TypeError('tokenizer 必须是函数或带 count/encode 的对象');
}

export function countWithTokenizer(tokenizer, text, def) {
  if (typeof tokenizer === 'function') return Number(tokenizer(text, def));
  if (typeof tokenizer.count === 'function') return Number(tokenizer.count(text));
  const encoded = tokenizer.encode(text);
  if (Array.isArray(encoded) || ArrayBuffer.isView(encoded)) return encoded.length;
  return Number(encoded);
}

/** 单个工具发给模型的 schema 载荷（与 OpenAI tools 条目一致的 essentials）。 */
export function schemaPayload(def) {
  const parameters = def?.parameters && typeof def.parameters === 'object'
    ? def.parameters
    : { type: 'object', properties: {} };
  return {
    name: String(def?.id ?? def?.name ?? ''),
    description: String(def?.description ?? ''),
    parameters
  };
}

/** 单个工具 schema 的确定性 JSON 文本。 */
export function schemaJson(def) {
  return JSON.stringify(schemaPayload(def));
}

export function schemaJsonBytes(def) {
  return Buffer.byteLength(schemaJson(def), 'utf8');
}

/**
 * 估算一组工具的 schema token 成本。
 * 默认 HEURISTIC：每个工具 ceil(UTF-8 bytes / 4) 求和；返回 number。
 * 需要方法/版本元数据时使用 describeSchemaEstimator 或 measureSchemaCost。
 */
export function estimateToolSchemaTokens(defs, options = {}) {
  const info = estimatorInfo(options);
  const tokenizer = options.tokenizer ?? options.estimateTokens;
  const list = asDefs(defs);
  let total = 0;
  for (const def of list) {
    const text = schemaJson(def);
    if (info.kind === 'TOKENIZER') {
      const count = countWithTokenizer(tokenizer, text, def);
      if (!Number.isFinite(count) || count < 0) throw new TypeError('tokenizer 返回了非法 token 数');
      total += Math.ceil(count);
    } else {
      total += Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
    }
  }
  return total;
}

/** 返回当前估算器的元数据（不影响调用方 tokenizer）。 */
export function describeSchemaEstimator(options = {}) {
  return estimatorInfo(options);
}

// Serialization cache is intentionally scoped to one measurement / one selection
// call (keyed by definition object identity) and is never shared across calls:
// callers may mutate defs between calls, and results must stay isolated.
function serializeEntry(def, cache) {
  if (cache && cache.has(def)) return cache.get(def);
  const text = schemaJson(def);
  const entry = {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    chars: text.length
  };
  if (cache) cache.set(def, entry);
  return entry;
}

// Core measurement shared by measureSchemaCost and buildSchemaSelection.
// Semantics match the previous two-pass implementation exactly:
//   1) serialize every schema payload once, accumulate jsonBytes/chars;
//   2) run the estimator once per occurrence with the same tokenizer semantics.
// Only buildMs (caller-computed) differs from the old timing.
function measureSchemaEntries(defs, options, info, serializationCache = null) {
  const list = asDefs(defs);
  const tokenizer = options.tokenizer ?? options.estimateTokens;
  const entries = new Array(list.length);
  let jsonBytes = 0;
  let chars = 0;
  for (let i = 0; i < list.length; i += 1) {
    const entry = serializeEntry(list[i], serializationCache);
    entries[i] = entry;
    jsonBytes += entry.bytes;
    chars += entry.chars;
  }
  let tokenEstimate = 0;
  for (let i = 0; i < list.length; i += 1) {
    const def = list[i];
    const entry = entries[i];
    if (info.kind === 'TOKENIZER') {
      const count = countWithTokenizer(tokenizer, entry.text, def);
      if (!Number.isFinite(count) || count < 0) throw new TypeError('tokenizer 返回了非法 token 数');
      tokenEstimate += Math.ceil(count);
    } else {
      tokenEstimate += Math.ceil(entry.bytes / 4);
    }
  }
  return {
    toolCount: list.length,
    tokenEstimate,
    jsonBytes,
    chars,
    ids: list.map((def) => String(def?.id ?? ''))
  };
}

/** 一组工具 schema 的完整测量：token 估算 + 字符/JSON 字节 + 构建耗时。 */
export function measureSchemaCost(defs, options = {}) {
  const started = performance.now();
  const info = estimatorInfo(options);
  const measured = measureSchemaEntries(defs, options, info, new Map());
  const buildMs = Number((performance.now() - started).toFixed(3));
  return {
    toolCount: measured.toolCount,
    tokenEstimate: measured.tokenEstimate,
    jsonBytes: measured.jsonBytes,
    chars: measured.chars,
    buildMs,
    estimator: info,
    ids: measured.ids
  };
}

// Internal helper used by buildSchemaSelection: share serialized payloads across
// native/selected/loadedAll stages of one call, while still invoking the injected
// tokenizer exactly once per tool occurrence (same semantics as before).
export function measureSchemaCostWithCache(defs, options, info, serializationCache) {
  const started = performance.now();
  const measured = measureSchemaEntries(defs, options, info, serializationCache);
  return {
    ...measured,
    buildMs: Number((performance.now() - started).toFixed(3)),
    estimator: info
  };
}

export function summaryOf(def, max = 80) {
  const raw = String(def?.summary || def?.description || def?.name || def?.id || '').replace(/\s+/g, ' ').trim();
  if (!raw) return String(def?.id ?? '');
  const first = raw.split(/(?<=[。！？；;.!?])/)[0] || raw;
  const clean = first.replace(/[。；;]$/, '');
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 3))}...` : clean;
}

export function serverIdOf(def) {
  return String(def?.mcpServerId ?? def?.mcp?.serverId ?? def?.serverId ?? '');
}

export function remoteNameOf(def) {
  return String(def?.mcpRemoteName ?? def?.mcp?.remoteName ?? def?.remoteName ?? def?.id ?? '');
}

export function normalizeFilterList(value) {
  if (value === undefined || value === null || value === '') return null;
  const list = Array.isArray(value) ? value : [value];
  const out = list.map((v) => String(v ?? '').trim()).filter(Boolean);
  return out.length ? new Set(out) : null;
}

// Deterministic bilingual alias table for task-oriented selection (T4).
// Aliases only add a lower-weight fallback hit; direct matches always win.
const TERM_ALIASES = Object.freeze({
  '天气': ['weather'], weather: ['天气'],
  '预报': ['forecast'], forecast: ['预报', '天气'],
  '查询': ['query', 'search', 'get'], query: ['查询', '搜索'], search: ['搜索', '查找', '查询'],
  '查找': ['search', 'find'], find: ['查找', '搜索'],
  '翻译': ['translate'], translate: ['翻译'],
  '计算': ['calculate', 'calc', 'calculator'], calculate: ['计算'], calc: ['计算'],
  '时间': ['time', 'clock'], time: ['时间'], clock: ['时间'],
  '文件': ['file', 'files'], file: ['文件'], files: ['文件'],
  '图片': ['image', 'picture'], image: ['图片'], picture: ['图片'],
  '天气查询': ['weather'], '天气预报': ['forecast', 'weather']
});

const CJK_RUN_RE = /[\u3400-\u9fff]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_.-]*/g;

/** Split a task/query into deterministic ASCII + CJK (run/bigram) terms. */
export function tokenizeTaskQuery(query) {
  const raw = String(query ?? '').trim().toLowerCase();
  if (!raw) return [];
  const parts = raw.split(/[\s,，;；、/|]+/).map((s) => s.trim()).filter(Boolean);
  const terms = [];
  const add = (term) => {
    if (!term) return;
    if (!terms.includes(term)) terms.push(term);
  };
  for (const part of parts) add(part);
  for (const match of raw.matchAll(ASCII_TOKEN_RE)) add(match[0]);
  for (const match of raw.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    add(run);
    if (run.length > 2) {
      for (let i = 0; i < run.length - 1; i += 1) add(run.slice(i, i + 2));
    } else if (run.length === 1) {
      add(run);
    }
  }
  return terms;
}

export function queryTerms(query) {
  return tokenizeTaskQuery(query);
}

export function variantsOf(term) {
  const aliases = TERM_ALIASES[term];
  return Array.isArray(aliases) ? aliases : [];
}

export function normalizeReadOnlyPolicy(value) {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim().toLowerCase();
  if (!raw || raw === 'all' || raw === 'any') return null;
  if (['readonly', 'read-only', 'read_only', 'read', 'readonly-only'].includes(raw)) return 'readonly';
  if (['write', 'writable', 'write-only', 'write_only', 'non-readonly', 'nonreadonly'].includes(raw)) return 'write';
  return null;
}

export function matchesFilters(def, { categories, readOnlyPolicy }) {
  if (categories) {
    const cats = [def?.category, def?.mcpCategory]
      .filter((v) => typeof v === 'string' && v)
      .map((v) => v.toLowerCase());
    if (!cats.some((cat) => categories.has(cat.toLowerCase()))) return false;
  }
  if (readOnlyPolicy === 'readonly' && def?.mcpReadOnly !== true) return false;
  if (readOnlyPolicy === 'write' && def?.mcpReadOnly === true) return false;
  return true;
}

export function searchTextOf(def) {
  const parameterTexts = [];
  const props = def?.parameters?.properties;
  if (props && typeof props === 'object') {
    for (const [name, prop] of Object.entries(props)) {
      parameterTexts.push(name);
      if (prop?.description) parameterTexts.push(String(prop.description));
      if (prop?.title) parameterTexts.push(String(prop.title));
    }
  }
  const id = String(def?.id ?? '').toLowerCase();
  const remote = remoteNameOf(def).toLowerCase();
  const server = serverIdOf(def).toLowerCase();
  const name = String(def?.name ?? '').toLowerCase();
  const summary = String(def?.summary ?? '').toLowerCase();
  const description = String(def?.description ?? '').toLowerCase();
  const params = parameterTexts.join(' ').toLowerCase();
  return { id, remote, server, name, summary, description, params, all: [id, remote, server, name, summary, description, params].join(' ') };
}

export function scoreVariant(text, term) {
  let score = 0;
  if (text.id === term || text.remote === term) score += 8;
  else if (text.id.includes(term) || text.remote.includes(term)) score += 6;
  if (text.name.includes(term)) score += 4;
  if (text.summary.includes(term)) score += 4;
  if (text.server === term) score += 3;
  else if (text.server.includes(term)) score += 2;
  if (text.description.includes(term)) score += 2;
  if (text.params.includes(term)) score += 1;
  return score;
}

export function scoreDef(def, terms) {
  if (!terms.length) return 0;
  const text = searchTextOf(def);
  let score = 0;
  for (const term of terms) {
    const direct = scoreVariant(text, term);
    score += direct;
    if (direct > 0) continue;
    for (const alias of variantsOf(term)) {
      const aliasScore = scoreVariant(text, alias);
      if (aliasScore > 0) {
        score += Math.max(1, Math.round(aliasScore * 0.6));
        break;
      }
    }
  }
  return score;
}

export function matchedTermsOf(def, terms) {
  if (!terms.length) return [];
  const text = searchTextOf(def);
  const out = [];
  for (const term of terms) {
    const direct = scoreVariant(text, term) > 0;
    const aliasHit = !direct && variantsOf(term).some((alias) => scoreVariant(text, alias) > 0);
    if (direct) out.push(term);
    else if (aliasHit) out.push(`${term}~`);
  }
  return out;
}

/**
 * 确定性筛选 MCP 工具目录。
 * - serverIds: 精确匹配 serverId 集合
 * - service: 精确匹配 serverId（别名，便于按服务过滤）
 * - tool: 精确匹配 remoteName / id，或（子串）匹配 remoteName/id
 * - query: 关键词打分（id/name/summary/description/参数名/服务名），只保留命中工具，按分数降序、id 升序
 * 返回 { matched, selected, directory }；selected 受 limit/maxTools 截断。
 */
export function selectMcpToolsCore(defs, options = {}) {
  const list = asDefs(defs);
  const serverFilter = normalizeFilterList(options.serverIds ?? options.serverId);
  const serviceFilter = normalizeFilterList(options.service);
  const toolFilter = normalizeFilterList(options.tool);
  const categoryFilter = normalizeFilterList(options.categories ?? options.category);
  const categories = categoryFilter
    ? new Set([...categoryFilter].map((value) => value.toLowerCase()))
    : null;
  const readOnlyPolicy = normalizeReadOnlyPolicy(options.readOnlyPolicy ?? options.readOnly);
  const terms = queryTerms(options.query ?? options.task);
  const matched = [];
  for (const def of list) {
    const serverId = serverIdOf(def);
    if (serverFilter && !serverFilter.has(serverId)) continue;
    if (serviceFilter && !serviceFilter.has(serverId)) continue;
    if (!matchesFilters(def, { categories, readOnlyPolicy })) continue;
    if (toolFilter) {
      const remote = remoteNameOf(def);
      const id = String(def?.id ?? '');
      const hit = toolFilter.has(remote) || toolFilter.has(id)
        || [...toolFilter].some((want) => remote.toLowerCase().includes(want.toLowerCase()) || id.toLowerCase().includes(want.toLowerCase()));
      if (!hit) continue;
    }
    const score = scoreDef(def, terms);
    if (terms.length && score <= 0) continue;
    matched.push({
      def,
      score,
      id: String(def?.id ?? ''),
      serverId,
      remoteName: remoteNameOf(def),
      matchedTerms: matchedTermsOf(def, terms)
    });
  }
  matched.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
  const rawLimit = Number(options.limit ?? options.maxTools ?? DEFAULT_S2_LIMIT);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_S2_LIMIT;
  const rawOffset = Number(options.offset ?? 0);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  const page = matched.slice(offset, offset + limit);
  const selected = page.map((entry) => entry.def);
  const selectedIds = new Set(selected.map((def) => String(def?.id ?? '')));
  // Multi-service remote-name collisions are surfaced for callers/planners:
  // selection must stay explicit via namespaced id or service filter.
  const byRemote = new Map();
  for (const def of list) {
    const remoteName = remoteNameOf(def);
    const key = remoteName.toLowerCase();
    if (!byRemote.has(key)) byRemote.set(key, new Set());
    byRemote.get(key).add(serverIdOf(def));
  }
  const collisions = [];
  for (const [remoteName, servers] of byRemote) {
    if (servers.size > 1) collisions.push({ remoteName, serverIds: [...servers].sort() });
  }
  const directory = matched
    .filter((entry) => !selectedIds.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      serverId: entry.serverId,
      remoteName: entry.remoteName,
      summary: summaryOf(entry.def),
      score: entry.score,
      matchedTerms: entry.matchedTerms,
      readOnly: entry.def?.mcpReadOnly === true,
      category: String(entry.def?.mcpCategory ?? entry.def?.category ?? 'system')
    }));
  return {
    matched: matched.map((entry) => entry.def),
    entries: matched.map((entry) => ({
      def: entry.def,
      id: entry.id,
      serverId: entry.serverId,
      remoteName: entry.remoteName,
      summary: summaryOf(entry.def),
      score: entry.score,
      matchedTerms: entry.matchedTerms,
      readOnly: entry.def?.mcpReadOnly === true,
      category: String(entry.def?.mcpCategory ?? entry.def?.category ?? 'system')
    })),
    selected,
    directory,
    total: matched.length,
    offset,
    limit,
    hasMore: offset + selected.length < matched.length,
    nextOffset: offset + selected.length < matched.length ? offset + selected.length : null,
    collisions
  };
}

/**
 * T4: rank/filter MCP tools by task summary relevance without exposing schemas.
 * Returns matched definitions plus ranked summary directory entries.
 */
export function filterToolsBySummaryRelevance(defs, query, options = {}) {
  const list = asDefs(defs);
  const fallbackLimit = list.length > 0 ? list.length : DEFAULT_S2_LIMIT;
  return selectMcpToolsCore(list, {
    ...options,
    query: query ?? options.query ?? options.task,
    limit: options.limit ?? options.maxTools ?? fallbackLimit
  });
}

/**
 * T3: service-level selection. Picks tools from one or more services, with
 * optional task relevance + category/read-only filters, leaving all tools
 * registered as optional (caller loads only returned ids via tool_load).
 */
export function selectServiceTools(defs, service, options = {}) {
  return selectMcpToolsCore(defs, { ...options, service });
}

export function renderOptionalIndexEntries(directory) {
  const lines = [];
  for (const entry of directory ?? []) {
    lines.push(`- ${entry.id}：${entry.summary}`);
  }
  return lines.join('\n');
}

export function estimateOptionalIndexTokens(directory, options = {}) {
  const text = typeof directory === 'string' ? directory : renderOptionalIndexEntries(directory);
  if (!text) return 0;
  const info = estimatorInfo(options);
  if (info.kind === 'TOKENIZER') {
    const count = countWithTokenizer(options.tokenizer ?? options.estimateTokens, text, null);
    return Math.ceil(Number(count) || 0);
  }
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

/** Estimate tokens for arbitrary text with the same HEURISTIC/injected estimator. */
export function estimateTextTokens(text, options = {}) {
  const value = String(text ?? '');
  if (!value) return 0;
  const info = estimatorInfo(options);
  if (info.kind === 'TOKENIZER') {
    const count = countWithTokenizer(options.tokenizer ?? options.estimateTokens, value, null);
    return Math.ceil(Number(count) || 0);
  }
  return Math.ceil(Buffer.byteLength(value, 'utf8') / 4);
}
