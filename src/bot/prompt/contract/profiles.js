// Prompt Profile 唯一模型：shared / user / owner。
// 旧 GPD、Owner Experiment、promptLayers、prompt-library、preset/personal 只允许出现在一次性导入脚本里。
import { LEGACY_BINDING_CHAT_PATTERN, isQqIdString } from '../../../../shared/identity-lexical.js';
export const PROMPT_PROFILE_SCHEMA_VERSION = 1;
export const PROMPT_PROFILE_SCOPES = Object.freeze(['shared', 'user', 'owner']);
export const PROMPT_LAYER_IDS = Object.freeze(['L1', 'L2', 'L3', 'L4']);
export const PROMPT_MODES = Object.freeze(['inherit', 'override', 'append']);
export const PROMPT_PARTICIPATION = Object.freeze(['low', 'medium', 'high']);
export const PROMPT_SCENE_IDS = Object.freeze(['group', 'private']);
// L1 身份来源：role = 角色版本优先（默认，兼容现状）；profile = 该会话强制使用 Profile L1。
export const PROMPT_IDENTITY_SOURCES = Object.freeze(['role', 'profile']);
// Prompt binding preserves historical 1-20 digit chat keys via the shared
// explicit legacy pattern pending OWNER-01; canonical identity stays 5-20.
export const PROMPT_BINDING_CHAT = LEGACY_BINDING_CHAT_PATTERN;
export const PROMPT_SET_ID = /^[a-zA-Z0-9_-]{1,64}$/;
export const PROMPT_DEFAULT_SET_ID = 'default';
export const PROMPT_DEFAULT_SET_NAME = '默认套';
export const PROMPT_VERSION_POLICIES = Object.freeze(['follow', 'pinned']);
import {
  GROWTH_SURFACE_FIELDS as PROMPT_GROWTH_SURFACE_FIELDS,
  GROWTH_SURFACE_PURPOSES as PROMPT_GROWTH_PURPOSES,
  GROWTH_SURFACE_LIMITS, HIGH_RISK_GROWTH_FIELDS
} from '../../growth/growth-surface.js';
export { PROMPT_GROWTH_SURFACE_FIELDS, PROMPT_GROWTH_PURPOSES };
export {
  normalizeGrowthSurfaceFields as normalizePromptGrowthSurfaceFields,
  renderGrowthSurface as renderPromptGrowthSurface
} from '../../growth/growth-surface.js';
export const PROMPT_DEFAULT_GROWTH_POLICY = Object.freeze({
  enabled: true,
  purposes: PROMPT_GROWTH_PURPOSES,
  allowedFields: PROMPT_GROWTH_SURFACE_FIELDS,
  requireApproval: HIGH_RISK_GROWTH_FIELDS
});

export const PROMPT_PROFILE_LIMITS = Object.freeze({
  maxVersions: 1000,
  maxTextChars: 12000,
  maxBlocks: 40,
  maxBlockChars: 4000,
  maxScenes: 2,
  maxTotalChars: 4000000
});

export const PROMPT_SET_LIMITS = Object.freeze({
  maxSets: 50,
  maxNameChars: 80,
  maxGrowthSurfaceChars: GROWTH_SURFACE_LIMITS.maxFieldChars,
  maxBindingHistory: 200
});

export const PROMPT_API_LIMITS = Object.freeze({
  maxProvider: 80,
  maxModel: 160,
  minTemperature: 0,
  maxTemperature: 2,
  maxThinkingBudget: 128000,
  maxTimeoutMs: 600000
});

/**
 * 每个 Prompt 对象可选的模型/参数覆盖。null = 跟随全局 api。
 * 只保存 provider/model 标识与参数，不保存 baseUrl/apiKey。
 */
export function normalizePromptApi(input = null) {
  if (!isPlainObject(input)) return null;
  const provider = text(input.provider).slice(0, PROMPT_API_LIMITS.maxProvider);
  const model = text(input.model).slice(0, PROMPT_API_LIMITS.maxModel);
  const temperature = input.temperature === '' || input.temperature == null ? null : Number(input.temperature);
  const thinkingMode = ['auto', 'off', 'on'].includes(input.thinkingMode) ? input.thinkingMode : null;
  const thinkingEffort = ['', 'low', 'medium', 'high', 'xhigh', 'max'].includes(input.thinkingEffort)
    ? input.thinkingEffort : null;
  const thinkingBudget = input.thinkingBudget === '' || input.thinkingBudget == null ? null : Number(input.thinkingBudget);
  const timeoutMs = input.timeoutMs === '' || input.timeoutMs == null ? null : Number(input.timeoutMs);
  if (temperature != null && (!Number.isFinite(temperature) || temperature < PROMPT_API_LIMITS.minTemperature
    || temperature > PROMPT_API_LIMITS.maxTemperature)) throw invalid('temperature 必须在 0–2 之间');
  if (thinkingBudget != null && (!Number.isSafeInteger(thinkingBudget) || thinkingBudget < 0
    || thinkingBudget > PROMPT_API_LIMITS.maxThinkingBudget)) throw invalid('thinkingBudget 不合法');
  if (timeoutMs != null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 5000
    || timeoutMs > PROMPT_API_LIMITS.maxTimeoutMs)) throw invalid('timeoutMs 不合法');
  const api = {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(temperature != null ? { temperature } : {}),
    ...(thinkingMode ? { thinkingMode } : {}),
    ...(thinkingEffort != null ? { thinkingEffort } : {}),
    ...(thinkingBudget != null ? { thinkingBudget } : {}),
    ...(timeoutMs != null ? { timeoutMs } : {})
  };
  return Object.keys(api).length ? api : null;
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value) => String(value ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();


function invalid(message, detail = {}) {
  return Object.assign(Error(message), { code: 'PROMPT_PROFILE_INVALID', status: 400, detail });
}

export function emptyProfileVersion({ id = '', reason = '' } = {}) {
  return {
    id: String(id),
    createdAt: new Date().toISOString(),
    reason: String(reason).slice(0, 200),
    layers: {
      L1: { roleText: { mode: 'inherit', text: '' } },
      L2: { core: { mode: 'inherit', text: '' }, additional: { mode: 'inherit', text: '' } },
      L3: {
        expression: { mode: 'inherit', text: '' },
        protocol: { mode: 'inherit', text: '' },
        usageNotes: { mode: 'inherit', text: '' },
        blocks: { mode: 'inherit', value: {} },
        participation: { mode: 'inherit', value: 'medium' }
      },
      L4: { personalText: { mode: 'inherit', text: '' } }
    },
    scenes: { group: {}, private: {} }
  };
}

function normalizeField(value, { kind = 'text', maxChars = PROMPT_PROFILE_LIMITS.maxTextChars } = {}) {
  if (value === undefined || value === null) return { mode: 'inherit', ...(kind === 'text' ? { text: '' } : { value: kind === 'enum' ? 'medium' : {} }) };
  if (!isPlainObject(value)) throw invalid('Prompt 字段格式不正确');
  const mode = PROMPT_MODES.includes(value.mode) ? value.mode : 'inherit';
  if (kind === 'text') {
    const body = text(value.text);
    if (body.length > maxChars) throw invalid(`Prompt 文本最多 ${maxChars} 字符`);
    if (mode === 'inherit' && body) throw invalid('继承模式不能填写正文');
    return { mode, text: mode === 'inherit' ? '' : body };
  }
  if (kind === 'enum') {
    const selected = PROMPT_PARTICIPATION.includes(value.value) ? value.value : 'medium';
    return { mode, value: selected };
  }
  // blocks
  const out = {};
  const entries = isPlainObject(value.value) ? Object.entries(value.value) : [];
  if (entries.length > PROMPT_PROFILE_LIMITS.maxBlocks) throw invalid('行为块最多 40 项');
  for (const [key, body] of entries) {
    if (!/^behavior\.[a-z0-9-]+$/.test(key)) throw invalid(`未知行为块：${key}`);
    const clean = text(body);
    if (clean.length > PROMPT_PROFILE_LIMITS.maxBlockChars) throw invalid(`行为块 ${key} 最多 4000 字符`);
    out[key] = clean;
  }
  return { mode, value: out };
}

function normalizeScene(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  if (PROMPT_PARTICIPATION.includes(value.participation)) out.participation = value.participation;
  if (typeof value.rules === 'string' && text(value.rules)) out.rules = text(value.rules).slice(0, 4000);
  const blocks = {};
  if (isPlainObject(value.behaviorBlocks)) {
    for (const [key, body] of Object.entries(value.behaviorBlocks).slice(0, 20)) {
      if (!/^[a-z0-9-]+$/.test(key)) continue;
      blocks[key] = text(body).slice(0, 2000);
    }
  }
  if (Object.keys(blocks).length) out.behaviorBlocks = blocks;
  if (isPlainObject(value.output)) {
    const output = {};
    if (['brief', 'balanced', 'detailed'].includes(value.output.verbosity)) output.verbosity = value.output.verbosity;
    if (['text', 'image', 'auto'].includes(value.output.form)) output.form = value.output.form;
    if (Object.keys(output).length) out.output = output;
  }
  return out;
}

export function normalizeGrowthSurface(input) {
  if (!isPlainObject(input)) throw invalid('growthSurface 必须是对象');
  const out = {};
  for (const key of Object.keys(input)) {
    if (!PROMPT_GROWTH_SURFACE_FIELDS.includes(key)) throw invalid(`未知 growthSurface 字段：${key}`);
    if (typeof input[key] !== 'string') throw invalid(`growthSurface.${key} 必须是字符串`);
    const body = text(input[key]);
    if (body.length > PROMPT_SET_LIMITS.maxGrowthSurfaceChars) {
      throw invalid(`growthSurface.${key} 最多 ${PROMPT_SET_LIMITS.maxGrowthSurfaceChars} 字符`);
    }
    out[key] = body;
  }
  return out;
}

function normalizeList(value, allowed, label) {
  if (!Array.isArray(value)) throw invalid(`${label} 必须是数组`);
  if (value.some((item) => typeof item !== 'string' || !allowed.includes(item))) {
    throw invalid(`${label} 含未知项`);
  }
  return [...new Set(value)];
}

export function normalizeGrowthPolicy(input) {
  if (input === undefined || input === null) {
    return {
      enabled: PROMPT_DEFAULT_GROWTH_POLICY.enabled,
      purposes: [...PROMPT_DEFAULT_GROWTH_POLICY.purposes],
      allowedFields: [...PROMPT_DEFAULT_GROWTH_POLICY.allowedFields],
      requireApproval: [...PROMPT_DEFAULT_GROWTH_POLICY.requireApproval]
    };
  }
  if (!isPlainObject(input)) throw invalid('growthPolicy 必须是对象');
  const allowed = ['enabled', 'purposes', 'allowedFields', 'requireApproval'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw invalid('growthPolicy 含未知字段');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw invalid('growthPolicy.enabled 必须是布尔值');
  return {
    enabled: input.enabled !== undefined ? input.enabled : PROMPT_DEFAULT_GROWTH_POLICY.enabled,
    purposes: input.purposes !== undefined
      ? normalizeList(input.purposes, PROMPT_GROWTH_PURPOSES, 'growthPolicy.purposes')
      : [...PROMPT_DEFAULT_GROWTH_POLICY.purposes],
    allowedFields: input.allowedFields !== undefined
      ? normalizeList(input.allowedFields, PROMPT_GROWTH_SURFACE_FIELDS, 'growthPolicy.allowedFields')
      : [...PROMPT_DEFAULT_GROWTH_POLICY.allowedFields],
    requireApproval: input.requireApproval !== undefined
      ? normalizeList(input.requireApproval, PROMPT_GROWTH_SURFACE_FIELDS, 'growthPolicy.requireApproval')
      : [...PROMPT_DEFAULT_GROWTH_POLICY.requireApproval]
  };
}

function normalizeEvidenceRefs(input) {
  if (!Array.isArray(input)) throw invalid('evidenceRefs 必须是数组');
  if (input.length > 20) throw invalid('evidenceRefs 最多 20 条');
  const out = [];
  for (const item of input) {
    if (typeof item !== 'string') throw invalid('evidenceRefs 必须是字符串数组');
    const ref = item.trim();
    if (!ref || ref.length > 300) throw invalid('evidenceRefs 条目长度不合法');
    if (!out.includes(ref)) out.push(ref);
  }
  return out;
}

function cloneBoundedObject(value, maxBytes = 262144) {
  if (!isPlainObject(value)) return null;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string' || serialized.length > maxBytes) return null;
    return JSON.parse(serialized);
  } catch {
    return null;
  }
}

function normalizeLegacySource(value) {
  if (!isPlainObject(value)) return null;
  const profileId = text(value.profileId).slice(0, 64);
  const versionId = text(value.versionId).slice(0, 64);
  if (!profileId && !versionId) return null;
  return {
    ...(profileId ? { profileId } : {}),
    ...(versionId ? { versionId } : {}),
    ...(Number.isFinite(Number(value.migratedAt)) ? { migratedAt: Number(value.migratedAt) } : {})
  };
}

export function normalizeProfileVersion(input = {}) {
  const layers = isPlainObject(input.layers) ? input.layers : {};
  const version = emptyProfileVersion({ id: input.id, reason: input.reason });
  version.createdAt = typeof input.createdAt === 'string' && Number.isFinite(Date.parse(input.createdAt))
    ? input.createdAt : version.createdAt;
  version.layers.L1.roleText = normalizeField(layers.L1?.roleText, { maxChars: 12000 });
  version.layers.L2.core = normalizeField(layers.L2?.core, { maxChars: 8000 });
  version.layers.L2.additional = normalizeField(layers.L2?.additional, { maxChars: 4000 });
  version.layers.L3.expression = normalizeField(layers.L3?.expression, { maxChars: 8000 });
  version.layers.L3.protocol = normalizeField(layers.L3?.protocol, { maxChars: 12000 });
  version.layers.L3.usageNotes = normalizeField(layers.L3?.usageNotes, { maxChars: 4000 });
  version.layers.L3.blocks = normalizeField(layers.L3?.blocks, { kind: 'blocks' });
  version.layers.L3.participation = normalizeField(layers.L3?.participation, { kind: 'enum' });
  version.layers.L4.personalText = normalizeField(layers.L4?.personalText, { maxChars: 12000 });
  for (const id of PROMPT_SCENE_IDS) version.scenes[id] = normalizeScene(input.scenes?.[id]);
  const parentVersion = text(input.parentVersion).slice(0, 200);
  const changeId = text(input.changeId).slice(0, 200);
  const actor = text(input.actor).slice(0, 200);
  if (parentVersion) version.parentVersion = parentVersion;
  if (changeId) version.changeId = changeId;
  if (actor) version.actor = actor;
  if (input.growthSurface !== undefined && input.growthSurface !== null) {
    version.growthSurface = normalizeGrowthSurface(input.growthSurface);
  }
  const growthPurpose = text(input.growthPurpose).slice(0, 80);
  if (growthPurpose) version.growthPurpose = growthPurpose;
  if (input.evidenceRefs !== undefined && input.evidenceRefs !== null) {
    version.evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);
  }
  // 迁移/人格管线附加字段：只保留受控形状，避免自由扩展 Prompt 契约。
  if (typeof input.legacyPersona === 'string' && input.legacyPersona.trim()) {
    version.legacyPersona = text(input.legacyPersona).slice(0, 4000);
  }
  const legacySource = normalizeLegacySource(input.legacySource);
  if (legacySource) version.legacySource = legacySource;
  if (input.withdrawn === true) version.withdrawn = true;
  if (isPlainObject(input.authorization)) {
    const authorization = cloneBoundedObject(input.authorization, 16384);
    if (authorization) version.authorization = authorization;
  }
  if (isPlainObject(input.manifest)) {
    const manifest = cloneBoundedObject(input.manifest);
    if (manifest) version.manifest = manifest;
  }
  if (isPlainObject(input.syncedFrom)) {
    const syncedFrom = cloneBoundedObject(input.syncedFrom, 16384);
    if (syncedFrom) version.syncedFrom = syncedFrom;
  }
  return version;
}

export function validateProfileVersion(version) {
  const problems = [];
  if (!isPlainObject(version)) return ['version must be an object'];
  if (!PROMPT_LAYER_IDS.every((id) => isPlainObject(version.layers?.[id]))) problems.push('layers incomplete');
  for (const id of PROMPT_SCENE_IDS) if (version.scenes?.[id] === undefined) problems.push(`scene ${id} missing`);
  return problems;
}

export function normalizeSetRecord(input = {}) {
  if (!isPlainObject(input)) throw invalid('Prompt 套格式不正确');
  const setId = String(input.setId ?? '');
  if (!PROMPT_SET_ID.test(setId) || setId === PROMPT_DEFAULT_SET_ID) throw invalid('Prompt 套 setId 不合法');
  const name = text(input.name);
  if (!name || name.length > PROMPT_SET_LIMITS.maxNameChars) {
    throw invalid(`Prompt 套名称需为 1–${PROMPT_SET_LIMITS.maxNameChars} 字符`);
  }
  const versions = Array.isArray(input.versions)
    ? input.versions.map((version) => normalizeProfileVersion(version))
    : [];
  if (versions.length > PROMPT_PROFILE_LIMITS.maxVersions) throw invalid('Prompt 套版本已达上限');
  const activeVersionId = typeof input.activeVersionId === 'string'
    && versions.some((version) => version.id === input.activeVersionId && version.withdrawn !== true)
    ? input.activeVersionId
    : versions.filter((version) => version.withdrawn !== true).at(-1)?.id ?? null;
  const api = normalizePromptApi(input.api);
  const now = new Date().toISOString();
  const createdAt = typeof input.createdAt === 'string' && Number.isFinite(Date.parse(input.createdAt))
    ? input.createdAt : now;
  const updatedAt = typeof input.updatedAt === 'string' && Number.isFinite(Date.parse(input.updatedAt))
    ? input.updatedAt : createdAt;
  const growthSurface = input.growthSurface !== undefined && input.growthSurface !== null
    ? normalizeGrowthSurface(input.growthSurface)
    : null;
  return {
    setId,
    name,
    activeVersionId,
    versions,
    growthPolicy: normalizeGrowthPolicy(input.growthPolicy),
    ...(api ? { api } : {}),
    createdAt,
    updatedAt,
    ...(growthSurface ? { growthSurface } : {})
  };
}

export function profileKey(scope, subject = '') {
  const cleanScope = PROMPT_PROFILE_SCOPES.includes(scope) ? scope : 'shared';
  const cleanSubject = String(subject ?? '');
  if (cleanScope !== 'shared' && !isQqIdString(cleanSubject)) throw invalid('Profile subject 必须是 平台账号');
  return cleanScope === 'shared' ? 'shared' : `${cleanScope}:${cleanSubject}`;
}

/**
 * 会话绑定：legacy 绑定 shared 版本与 L1 身份来源；新增字段支持绑定命名套及版本策略。
 */
export function normalizeBinding(input = {}) {
  const chatKey = String(input.chatKey ?? '');
  if (!PROMPT_BINDING_CHAT.test(chatKey)) throw invalid('绑定会话必须是 private:/group: 加号码');
  // 空版本 = 跟随通用库默认版本；只覆盖 L1 来源时不必钉死某一版。
  const sharedVersionId = String(input.sharedVersionId ?? '');
  const rawScope = input.setScope === undefined || input.setScope === null || input.setScope === ''
    ? 'shared' : String(input.setScope);
  if (!PROMPT_PROFILE_SCOPES.includes(rawScope)) throw invalid('绑定 setScope 只能是 shared / user / owner');
  const rawSetId = String(input.setId ?? '');
  const setId = rawSetId === PROMPT_DEFAULT_SET_ID ? '' : rawSetId;
  if (setId && !PROMPT_SET_ID.test(setId)) throw invalid('绑定 setId 不合法');
  const setSubject = String(input.setSubject ?? '');
  const rawPolicy = input.versionPolicy === undefined || input.versionPolicy === null || input.versionPolicy === ''
    ? 'follow' : String(input.versionPolicy);
  if (!PROMPT_VERSION_POLICIES.includes(rawPolicy)) throw invalid('绑定 versionPolicy 只能是 follow / pinned');
  const pinnedVersionId = String(input.pinnedVersionId ?? '');
  const namedSet = setId !== '';
  const identitySource = PROMPT_IDENTITY_SOURCES.includes(input.identitySource)
    ? input.identitySource
    : (namedSet ? 'profile' : 'role');
  const updatedAt = Number.isFinite(Number(input.updatedAt)) ? Number(input.updatedAt) : 0;
  return {
    chatKey,
    sharedVersionId,
    identitySource,
    updatedAt,
    setScope: rawScope,
    setSubject,
    setId,
    versionPolicy: rawPolicy,
    pinnedVersionId
  };
}

export function normalizeBindingHistory(input) {
  if (!Array.isArray(input)) return [];
  const events = [];
  for (const event of input) {
    if (!isPlainObject(event)) continue;
    if (!['bind', 'switch', 'unbind'].includes(event.action)) continue;
    const chatKey = String(event.chatKey ?? '');
    if (!PROMPT_BINDING_CHAT.test(chatKey)) continue;
    const rawAt = event.at;
    const at = typeof rawAt === 'number' && Number.isFinite(rawAt)
      ? rawAt
      : (typeof rawAt === 'string' ? rawAt : 0);
    events.push({
      at,
      chatKey,
      action: event.action,
      previous: isPlainObject(event.previous) ? event.previous : null,
      binding: isPlainObject(event.binding) ? event.binding : null
    });
  }
  return events.slice(-PROMPT_SET_LIMITS.maxBindingHistory);
}

export function appendBindingHistory(history, event) {
  const list = Array.isArray(history) ? history.slice(-(PROMPT_SET_LIMITS.maxBindingHistory - 1)) : [];
  list.push(event);
  return list.slice(-PROMPT_SET_LIMITS.maxBindingHistory);
}

export function emptyProfileState() {
  return {
    schemaVersion: PROMPT_PROFILE_SCHEMA_VERSION,
    revision: 0,
    profiles: { shared: null, users: {}, owners: {} },
    sets: { shared: {}, users: {}, owners: {} },
    bindings: {},
    bindingHistory: []
  };
}
