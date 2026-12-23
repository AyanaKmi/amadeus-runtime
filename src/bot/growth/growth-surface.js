// 可成长片段（GrowthSurface）契约：只允许表达、工具使用偏好与关系表达进入成长。
// 固定身份、项目事实、安全/权限、工具开关与 Schema、模型参数不在本模块字段内。
const GROWTH_SURFACE_FIELD_DEFS = Object.freeze({
  personaVoice: Object.freeze({ label: '人格表达', purpose: 'expression', risk: 'low' }),
  relationshipStance: Object.freeze({ label: '关系姿态', purpose: 'relationship', risk: 'low' }),
  expression: Object.freeze({ label: '表达方式', purpose: 'expression', risk: 'low' }),
  toolPreferences: Object.freeze({ label: '工具使用偏好', purpose: 'tool-efficiency', risk: 'low' }),
  personalRelationship: Object.freeze({ label: '用户关系表达', purpose: 'relationship', risk: 'high' })
});

const GROWTH_SURFACE_PURPOSE_ORDER = Object.freeze(['expression', 'tool-efficiency', 'relationship']);

export const GROWTH_SURFACE_FIELDS = Object.freeze(Object.keys(GROWTH_SURFACE_FIELD_DEFS));

export const HIGH_RISK_GROWTH_FIELDS = Object.freeze(GROWTH_SURFACE_FIELDS.filter(key => GROWTH_SURFACE_FIELD_DEFS[key].risk === 'high'));

export const GROWTH_SURFACE_LIMITS = Object.freeze({
  maxFieldChars: 4000,
  maxFields: GROWTH_SURFACE_FIELDS.length
});

export const GROWTH_SURFACE_PURPOSES = GROWTH_SURFACE_PURPOSE_ORDER;

function invalid(detail) {
  return Object.assign(new Error(`growth surface: ${detail}`), {
    code: 'INVALID_GROWTH_SURFACE',
    status: 400
  });
}

/** 规范化一个完整或部分的 GrowthSurface；未知字段、非字符串与超长值直接拒绝。 */
export function normalizeGrowthSurface(value, { partial = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('must be an object');
  const keys = Object.keys(value);
  if (!partial && keys.length === 0) throw invalid('must not be empty');
  const out = {};
  for (const key of keys) {
    if (!GROWTH_SURFACE_FIELDS.includes(key)) throw invalid(`unknown field ${key}`);
    const raw = value[key];
    if (typeof raw !== 'string') throw invalid(`${key} must be text`);
    if (raw.length > GROWTH_SURFACE_LIMITS.maxFieldChars) throw invalid(`${key} too long`);
    out[key] = raw.trim();
  }
  return out;
}

/** 只保留允许字段的规范化摘要，用于写入版本或展示；空对象合法表示没有成长片段。 */
export function normalizeGrowthSurfaceFields(value) {
  if (value === undefined || value === null) return {};
  return normalizeGrowthSurface(value, { partial: true });
}

export function growthSurfaceFieldNames(surface) {
  return Object.keys(surface && typeof surface === 'object' ? surface : {}).filter((key) => GROWTH_SURFACE_FIELDS.includes(key));
}

/** 合并基础版本与成长差异，返回新对象；不修改入参。 */
export function applyGrowthSurface(base, patch) {
  const current = normalizeGrowthSurfaceFields(base);
  const delta = normalizeGrowthSurface(patch, { partial: true });
  return { ...current, ...delta };
}

/** 受控差异：只允许修改 GrowthSurface 字段，并返回实际发生变化的字段列表。 */
export function diffGrowthSurface(base, next) {
  const current = normalizeGrowthSurfaceFields(base);
  const target = normalizeGrowthSurfaceFields(next);
  const changed = GROWTH_SURFACE_FIELDS.filter((key) => (current[key] ?? '') !== (target[key] ?? ''));
  return {
    changed,
    patch: Object.fromEntries(changed.map((key) => [key, target[key] ?? '']))
  };
}

/** 面目的唯一推断：关系优先于工具效率，其余归表达。 */
export function inferGrowthSurfacePurpose(surface) {
  const keys = Object.keys(surface && typeof surface === 'object' ? surface : {});
  const present = new Set(keys.map((key) => GROWTH_SURFACE_FIELD_DEFS[key]?.purpose).filter(Boolean));
  for (const purpose of ['relationship', 'tool-efficiency', 'expression']) {
    if (present.has(purpose)) return purpose;
  }
  return 'expression';
}

/** 风险等级由字段元数据决定；高风险面需授权/确认，其余可低风险自动或限时试行。 */
export function growthSurfaceRisk(surface) {
  const normalized = normalizeGrowthSurfaceFields(surface);
  const high = Object.entries(normalized).some(([key, value]) => value && GROWTH_SURFACE_FIELD_DEFS[key]?.risk === 'high');
  return high ? 'high' : 'low';
}

/** 将 GrowthSurface 渲染成可注入角色段的受控文本；空面返回空串。 */
export function renderGrowthSurface(surface) {
  const normalized = normalizeGrowthSurfaceFields(surface);
  const lines = GROWTH_SURFACE_FIELDS
    .filter((key) => GROWTH_SURFACE_FIELD_DEFS[key] && normalized[key])
    .map((key) => `${GROWTH_SURFACE_FIELD_DEFS[key].label}：${normalized[key]}`);
  return lines.length ? `【可成长表达片段（不改变权限与系统规则）】\n${lines.join('\n')}` : '';
}
