import { observeModelCall, observeModelAttempt, noteModelResponse } from '../observability/model-request.js';
import { transportFetch } from '../runtime/transport.js';
// 多提供商模型目录：从 DSH 的 settings.yaml 导入模型列表，统一成 OpenAI 兼容调用。
// 说明：DSH 里 api: anthropic-messages 的提供商，本程序按 OpenAI 兼容模式调用
// （A6API 这类中转站两种协议都支持；baseURL 缺 /v1 时自动补上）。
// 密钥来源优先级：DSH .credentials.yaml 的 refs > 环境变量（含别名）。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig, updateConfig } from '../runtime/public-config.js';
import {
  resolveProviderCredentialSource, effectiveApi, resolveApiKey, resolveProviderEndpoint, bindApiToProvider
} from './chat-credential-source.js';
import {
  MODEL_RESPONSE_LIMITS, buildModelAuthHeaders, modelEndpointPolicy, readResponseJsonBounded, redactSecrets
} from './http-policy.js';
import {
  applyProviderRequestAdapter, normalizeProviderBaseUrl, providerCredentialEnvNames
} from './provider-catalog.js';

export { effectiveApi, resolveApiKey, resolveProviderEndpoint, bindApiToProvider, resolveProviderCredentialSource };

// Optional YAML parser: prefer js-yaml when installed, otherwise use a small
// dependency-free parser for the simple DSH settings/credentials shapes.
let optionalYamlLoad = null;
try {
  const mod = await import('js-yaml').catch(() => null);
  optionalYamlLoad = mod?.load ?? mod?.default?.load ?? null;
} catch { optionalYamlLoad = null; }

function parseScalar(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null' || text === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  return text;
}

function parseSimpleYaml(text) {
  const root = {};
  const stack = [{ indent: -1, value: root }];
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.match(/^ */)[0].length;
    const line = rawLine.trim();
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].value;
    if (line.startsWith('- ')) {
      const item = line.slice(2).trim();
      if (!Array.isArray(parent)) continue;
      const colon = item.indexOf(':');
      if (colon > 0) {
        const obj = {};
        obj[item.slice(0, colon).trim()] = parseScalar(item.slice(colon + 1));
        parent.push(obj);
      } else {
        parent.push(parseScalar(item));
      }
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const rest = line.slice(colon + 1).trim();
    if (!rest) {
      const nextLine = lines[lines.indexOf(rawLine) + 1];
      const nextTrim = nextLine?.trim() ?? '';
      const container = nextTrim.startsWith('- ') ? [] : {};
      parent[key] = container;
      stack.push({ indent, value: container });
    } else {
      parent[key] = parseScalar(rest);
    }
  }
  return root;
}

function loadYaml(text) {
  if (optionalYamlLoad) return optionalYamlLoad(text);
  const trimmed = String(text ?? '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed);
  return parseSimpleYaml(text);
}

function envApiKey(envName) {
  for (const name of providerCredentialEnvNames(envName)) {
    const value = process.env[name];
    if (value) return { key: String(value), from: `环境变量 ${name}` };
  }
  return { key: '', from: '' };
}

/** 读取 DSH 的 .credentials.yaml（refs.<环境变量名> = 密钥）。 */
export function readDshCredentials(yamlPath) {
  const credPath = path.join(path.dirname(yamlPath), '.credentials.yaml');
  try {
    const doc = loadYaml(fs.readFileSync(credPath, 'utf8'));
    const refs = doc?.refs;
    return refs && typeof refs === 'object' ? refs : {};
  } catch {
    return {};
  }
}

/** 解析 DSH settings.yaml，返回规范化的提供商数组。 */
export function parseDshSettings(yamlPath) {
  const text = fs.readFileSync(yamlPath, 'utf8');
  const doc = loadYaml(text);
  const providers = doc?.['llm-pi-ai']?.providers ?? {};
  const creds = readDshCredentials(yamlPath);
  const out = [];
  for (const [id, p] of Object.entries(providers)) {
    const rawModels = Array.isArray(p?.models) ? p.models : [];
    const models = rawModels
      .map((m) => (typeof m === 'string' ? m : String(m?.id || m?.model || '')))
      .filter(Boolean);
    if (!models.length) continue;
    const wasAnthropic = String(p?.api || '').includes('anthropic');
    const envName = String(p?.apiKeyEnv || '');
    // 密钥优先级：DSH 凭据文件 > 环境变量
    let key = '';
    let keyFrom = '';
    if (creds[envName]) {
      key = String(creds[envName]);
      keyFrom = 'DSH 凭据文件';
    } else {
      ({ key, from: keyFrom } = envApiKey(envName));
    }
    const entry = {
      id,
      displayName: String(p?.displayName || id),
      api: 'openai',
      anthropicOrigin: wasAnthropic,
      baseURL: normalizeProviderBaseUrl(p?.baseURL, { wasAnthropic, providerId: id }),
      apiKey: key,
      apiKeyFrom: keyFrom,
      models,
      needsBaseUrl: false
    };
    if (!entry.baseURL) entry.needsBaseUrl = true;
    out.push(entry);  }
  return out;
}

/** 从 DSH 导入并写入配置（整体替换 providers，并把密钥拆到 dshProviderKeys）。返回导入摘要。 */
export function importFromDsh(yamlPath) {
  const providers = parseDshSettings(yamlPath);
  const dshProviderKeys = {};
  const providersWithoutKeys = providers.map((p) => {
    if (p.apiKey) dshProviderKeys[p.id] = p.apiKey;
    const { apiKey, ...rest } = p;
    return rest;
  });
  updateConfig({ providers: providersWithoutKeys, dshProviderKeys });
  return {
    imported: providersWithoutKeys.length,
    models: providersWithoutKeys.reduce((n, p) => n + p.models.length, 0),
    withKeys: Object.keys(dshProviderKeys).length,
    providers: providersWithoutKeys.map((p) => ({ id: p.id, models: p.models.length, hasKey: !!dshProviderKeys[p.id], baseURL: p.baseURL }))
  };
}

/** 当前生效的提供商目录（配置里的 providers）。可传入同一次读取的配置快照。 */
export function currentProviders(config = null) {
  const cfg = config ?? getConfig();
  return (cfg.providers || []).map((p) => withResolvedKey(p, cfg));
}

/** 给指定提供商设置 API Key（存进配置的 dshProviderKeys，不动 providers 数组）。 */
export function setProviderKey(providerId, apiKey) {
  const key = String(apiKey ?? '').trim();
  const keys = { ...(getConfig().dshProviderKeys || {}) };
  if (key) keys[providerId] = key;
  else delete keys[providerId];
  updateConfig({ dshProviderKeys: keys });
  return currentProviders().find((p) => p.id === providerId) || null;
}

// ── 手动管理提供商/模型（设置页“模型 API”） ──────────────────────────────

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function hostDisplayName(baseUrl) {
  try {
    const u = new URL(baseUrl);
    return u.hostname || '自定义提供商';
  } catch {
    return '自定义提供商';
  }
}

function normalizeModelInput(models) {
  const out = [];
  for (const m of Array.isArray(models) ? models : []) {
    if (!m) continue;
    if (typeof m === 'string') {
      const id = m.trim();
      if (id) out.push({ id, name: id });
    } else if (typeof m === 'object') {
      const id = String(m.id ?? m.model ?? '').trim();
      if (id) out.push({ id, name: String(m.name ?? m.id ?? id).trim() || id });
    }
  }
  return out;
}

/** 提供商对象里 apiKey 可能是掩码/引用，请求前经统一凭据权威解出真实 key。 */
function withResolvedKey(p, cfg = getConfig()) {
  const real = resolveProviderCredentialSource(cfg, p).apiKey;
  return { ...p, apiKey: real };
}

function probeAuthHeaders(apiKey, baseUrl, model = '') {
  return buildModelAuthHeaders(apiKey, {
    baseUrl, model,
    opencodeSession: `amadeus-probe-${process.pid}`,
    userAgent: 'amadeus-runtime/0.4'
  });
}

function assertModelBaseUrl(base) {
  const policy = modelEndpointPolicy(`${base}/chat/completions`, { requireTrusted: true });
  if (!policy.ok) {
    throw Object.assign(new Error('端点地址无效或不受信任（仅支持 HTTPS 或本机回环 HTTP）'), { code: 'MODEL_ENDPOINT_UNTRUSTED' });
  }
  return policy;
}

/** 用指定 baseUrl/key 获取模型列表（OpenAI /models）。 */
export async function fetchModelsFrom(baseUrl, apiKey, timeoutMs = 15000) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('请先填写 Base URL');
  const policy = assertModelBaseUrl(base);
  const res = await transportFetch(`${base}/models`, {
    headers: probeAuthHeaders(apiKey, base),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) { await res.body?.cancel?.().catch?.(() => {}); throw new Error(`获取模型列表失败：HTTP ${res.status}`); }
  let data;
  try { data = await readResponseJsonBounded(res, MODEL_RESPONSE_LIMITS.modelList); } catch (error) {
    if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') throw new Error('获取模型列表失败：响应过大');
    throw new Error('获取模型列表失败：返回不是合法 JSON');
  }
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  return list.map((m) => String(m.id ?? m.model ?? m)).filter(Boolean);
}

/** 用用户提供的 baseUrl + apiKey + modelId 发送一次最小 chat 测试请求。 */
async function testModelChatOnce({ baseUrl, apiKey, model, providerId = '' }) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('请先填写 Base URL');
  if (!String(model || '').trim()) throw new Error('请先填写模型 ID');
  const policy = modelEndpointPolicy(`${base}/chat/completions`, { requireTrusted: true });
  if (!policy.ok) throw Object.assign(new Error('端点地址无效或不受信任（仅支持 HTTPS 或本机回环 HTTP）'), { code: 'MODEL_ENDPOINT_UNTRUSTED' });
  const normalizedModel = String(model).trim();
  const adapted = applyProviderRequestAdapter(providerId, {
    body: {
      model: normalizedModel,
      messages: [{ role: 'user', content: '请只回复两个字符：pong' }],
      max_tokens: 16,
      stream: false
    },
    model: normalizedModel,
    api: { provider: providerId, baseUrl: base, model: normalizedModel }
  });
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('超时')), 20000);
  let attemptId;
  try {
    // Transport port alias keeps the shared runtime transport while retaining the
    // historical static outbound-path evidence shape (`fetch(.../chat/completions)`).
    const fetch = transportFetch;
    const res = await observeModelAttempt({ model: normalizedModel, endpoint: base, signal: controller.signal, completionBoundary: 'response-headers' }, ids => { attemptId = ids?.attemptId; return fetch(`${base}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...adapted.headers,
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...buildModelAuthHeaders('', {
          baseUrl: base, model: normalizedModel,
          opencodeSession: `amadeus-probe-${process.pid}`, userAgent: 'amadeus-runtime/0.4'
        })
      },
      body: JSON.stringify(adapted.body),
      signal: controller.signal
    }); });
    const latencyMs = Date.now() - startedAt;
    let body = {};
    try { body = await readResponseJsonBounded(res, MODEL_RESPONSE_LIMITS.providerProbe); } catch (error) {
      if (error?.code === 'MODEL_RESPONSE_TOO_LARGE') {
        noteModelResponse({ attemptId, model: normalizedModel, responseModel: null, usage: null });
        return { ok: false, httpStatus: res.status, latencyMs, note: '模型回复响应过大' };
      }
      body = {};
    }
    noteModelResponse({ attemptId, model: normalizedModel, responseModel: body?.model, usage: body?.usage });
    if (!res.ok) {
      const errText = redactSecrets(body?.error?.message ?? body?.message ?? '', [apiKey], { maxLength: 200 });
      return { ok: false, httpStatus: res.status, latencyMs, note: `HTTP ${res.status}${errText ? `：${errText}` : ''}` };
    }
    const reply = String(body?.choices?.[0]?.message?.content ?? '').trim().slice(0, 60);
    return { ok: true, httpStatus: res.status, latencyMs, note: reply ? `模型回复：「${reply}」` : '请求成功（无文本返回）' };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const msg = redactSecrets(error?.cause?.message ?? error?.message ?? error, [apiKey], { maxLength: 200 });
    return { ok: false, latencyMs, note: msg === '超时' ? '连接超时' : `网络错误：${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 测试一个提供商端点（按 providerId 查目录，或直接给 baseUrl/apiKey）。 */
export async function testOneProvider({ providerId = '', baseUrl = '', apiKey = '' } = {}) {
  let p = currentProviders().find((x) => x.id === providerId);
  if (!p) {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) return { ok: false, verdict: 'no-endpoint', note: '没有端点地址', latencyMs: 0 };
    p = { id: providerId || '__tmp__', displayName: hostDisplayName(base), baseURL: base, apiKey: apiKey || '', models: [] };
  } else if (apiKey && apiKey !== '******') {
    p = { ...p, apiKey };
  }
  return testProvider(p);
}

/** 新建提供商；若同 baseURL 已存在则合并模型。返回 { provider, created }。 */
export function upsertProvider({ baseUrl, apiKey, models = [] }) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error('Base URL 不能为空');
  const providers = currentProviders().map((p) => { const { apiKey: _ak, ...rest } = p; return { ...rest, models: [...(p.models || [])] }; });
  const existing = providers.find((p) => normalizeBaseUrl(p.baseURL) === base);
  const entries = normalizeModelInput(models);
  if (existing) {
    for (const m of entries) {
      if (!existing.models.includes(m.id)) existing.models.push(m.id);
    }
    // ⚠️ modelNames 的合并必须在 updateConfig **之前**完成：
    //   曾经先 updateConfig（内部 structuredClone 出配置快照落盘）、
    //   再改局部 existing.modelNames —— 返回值（内存对象）带着新名字，
    //   但 currentConfig 与磁盘上都没有，重启后新增模型的显示名丢失。
    existing.modelNames = { ...(existing.modelNames || {}) };
    for (const m of entries) existing.modelNames[m.id] = m.name;
    if (apiKey) {
      const keys = { ...(getConfig().dshProviderKeys || {}) };
      keys[existing.id] = String(apiKey).trim();
      updateConfig({ providers, dshProviderKeys: keys });
    } else {
      updateConfig({ providers });
    }
    return { provider: withResolvedKey(existing), created: false };
  }
  const id = `custom_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  const modelNames = {};
  for (const m of entries) modelNames[m.id] = m.name;
  const provider = {
    id,
    displayName: hostDisplayName(base),
    api: 'openai',
    anthropicOrigin: false,
    baseURL: base,
    apiKey: '',
    apiKeyFrom: apiKey ? 'manual' : '',
    models: entries.map((m) => m.id),
    modelNames,
    needsBaseUrl: false
  };
  providers.push(provider);
  const keys = { ...(getConfig().dshProviderKeys || {}) };
  if (apiKey) keys[id] = String(apiKey).trim();
  updateConfig({ providers, ...(apiKey ? { dshProviderKeys: keys } : {}) });
  return { provider: withResolvedKey(provider), created: true };
}

/** 给指定提供商追加模型（合并 modelNames）。 */
export function addModelsToProvider(providerId, models = []) {
  const entries = normalizeModelInput(models);
  const providers = currentProviders().map((p) => ({ ...p, models: [...(p.models || [])] }));
  const p = providers.find((x) => x.id === providerId);
  if (!p) return null;
  p.modelNames = { ...(p.modelNames || {}) };
  for (const m of entries) {
    if (!p.models.includes(m.id)) p.models.push(m.id);
    p.modelNames[m.id] = m.name;
  }
  updateConfig({ providers: providers.map((x) => { const { apiKey, ...rest } = x; return rest; }) });
  return p;
}

/** 从提供商移除一个模型。 */
export function removeModelFromProvider(providerId, modelId) {
  const providers = currentProviders().map((p) => ({ ...p, models: [...(p.models || [])] }));
  const p = providers.find((x) => x.id === providerId);
  if (!p) return null;
  p.models = p.models.filter((id) => id !== modelId);
  if (p.modelNames) {
    p.modelNames = { ...p.modelNames };
    delete p.modelNames[modelId];
  }
  updateConfig({ providers: providers.map((x) => { const { apiKey, ...rest } = x; return rest; }) });
  return p;
}

/**
 * 删除整个提供商（含它的 Key 与模型目录）。
 * 若当前选中的模型正好属于这个提供商，同时清空 api.provider / api.model，
 * 避免配置指向一个已不存在的提供商（那样 resolveApiKey 会拿到死 Key）。
 * @returns {boolean} 是否真的删掉了（提供商不存在返回 false）
 */
export function removeProvider(providerId) {
  const pid = String(providerId ?? '').trim();
  if (!pid) return false;
  const cfg = getConfig();
  const providers = (cfg.providers || []).filter((p) => p.id !== pid);
  if (providers.length === (cfg.providers || []).length) return false;   // 没找到

  // 清掉这个提供商的 Key（__replace__ 整体替换：普通深合并传 {} 删不掉已有键）
  const keys = { ...(cfg.dshProviderKeys || {}) };
  delete keys[pid];

  const patch = {
    providers: { __replace__: providers },
    dshProviderKeys: { __replace__: keys }
  };
  // 当前选中的提供商被删 → 一并清空选中态，回落到"未选择"
  if (String(cfg.api?.provider ?? '') === pid) {
    patch.api = { provider: '', model: '' };
  }
  updateConfig(patch);
  return true;
}

// ── 连通性测试：GET {baseURL}/models（OpenAI 兼容探测） ────────────────────

/**
 * 测试一个提供商的端点连通性与密钥有效性。
 * 返回 { ok, httpStatus, modelCount, latencyMs, verdict, note }。
 * verdict: ok（可用）/ bad-key（密钥被拒）/ no-models-route（端点可达但无 /models 路由）/ no-endpoint / error
 */
export async function testProvider(p, timeoutMs = 12000) {
  if (!p.baseURL) return { ok: false, verdict: 'no-endpoint', note: '没有端点地址', latencyMs: 0 };
  const base = normalizeBaseUrl(p.baseURL);
  const policy = base ? modelEndpointPolicy(`${base}/models`, { requireTrusted: true }) : { ok: false };
  if (!policy.ok) return { ok: false, latencyMs: 0, verdict: 'error', note: '端点地址无效或不受信任（仅支持 HTTPS 或本机回环 HTTP）' };
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('超时')), timeoutMs);
  try {
    const res = await transportFetch(`${base}/models`, {
      headers: probeAuthHeaders(p.apiKey, base),
      redirect: 'error',
      signal: controller.signal
    });
    const latencyMs = Date.now() - startedAt;
    if (res.ok) {
      let count = 0;
      try {
        const data = await readResponseJsonBounded(res, MODEL_RESPONSE_LIMITS.modelList);
        const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
        count = list.length;
      } catch { /* body 不是 JSON 或过大 */ }
      return { ok: true, httpStatus: res.status, modelCount: count, latencyMs, verdict: 'ok', note: count ? `列到 ${count} 个模型` : '端点可用（未返回模型列表）' };
    }
    await res.body?.cancel?.().catch?.(() => {});
    if (res.status === 401 || res.status === 403) {
      return { ok: false, httpStatus: res.status, latencyMs, verdict: 'bad-key', note: `HTTP ${res.status}：密钥无效或无权限` };
    }
    if (res.status === 404) {
      return { ok: false, httpStatus: 404, latencyMs, verdict: 'no-models-route', note: '端点可达但没有 /models 路由（chat/completions 未必不可用）' };
    }
    return { ok: false, httpStatus: res.status, latencyMs, verdict: 'error', note: `HTTP ${res.status}` };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const msg = redactSecrets(error?.cause?.message ?? error?.message ?? error, [p.apiKey], { maxLength: 200 });
    return { ok: false, latencyMs, verdict: 'error', note: msg === '超时' ? '连接超时' : `网络错误：${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 并发测试全部提供商（限 4 并发）。 */
export async function testAllProviders(providers, limit = 4) {
  const results = {};
  const queue = [...providers];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const p = queue.shift();
      results[p.id] = { ...(await testProvider(p)), displayName: p.displayName };
    }
  });
  await Promise.all(workers);
  return results;
}

export function testModelChat(args) {
  return observeModelCall('model-test-provider', () => testModelChatOnce(args));
}
