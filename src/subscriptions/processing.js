// 信息处理层：规则审查 + AI 审查 + AI 总结。
//
// 约定：
//   - 结构性事件（开播 / 期限）默认全部旁路，保持确定性。
//   - 规则只有 3 种：block（硬拒绝）/ downrank（软扣分）/ boost（加分）。
//   - 旧 keywords.include/exclude/minPriority 只在迁移时转成 rules，运行时以 rules 为准。
//   - AI 审查=false 时，AI 总结仍可独立存在；两者都关则不进分析队列。

export const DEFAULT_PROCESSING = Object.freeze({ rules: true, aiReview: true, aiSummary: true });
export const RULE_TYPES = Object.freeze(['block', 'downrank', 'boost']);
export const DEFAULT_DOWNRANK = 30;
export const DEFAULT_BOOST = 20;

const MAX_RULES = 20;
const MAX_PATTERN = 200;

function compile(pattern) {
  try {
    return new RegExp(String(pattern), 'i');
  } catch {
    return null;
  }
}

function normalizePattern(pattern, field) {
  const value = String(pattern ?? '').trim();
  if (!value) throw Object.assign(new Error(`${field} 不能为空`), { code: 'INVALID_VALUE', field });
  if (value.length > MAX_PATTERN) {
    throw Object.assign(new Error(`${field} 超过 ${MAX_PATTERN} 字符`), { code: 'INVALID_VALUE', field });
  }
  if (!compile(value)) throw Object.assign(new Error(`${field} 不是合法正则`), { code: 'INVALID_VALUE', field });
  return value;
}

function normalizeWeight(value, fallback, field) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 100) {
    throw Object.assign(new Error(`${field} 必须是 1–100 的整数`), { code: 'INVALID_VALUE', field });
  }
  return number;
}

export function normalizeRule(rule, index = 0) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    throw Object.assign(new Error(`policy.rules[${index}] 必须是对象`), { code: 'INVALID_VALUE', field: `policy.rules[${index}]` });
  }
  const allowed = new Set(['type', 'pattern', 'weight']);
  for (const key of Object.keys(rule)) {
    if (!allowed.has(key)) {
      throw Object.assign(new Error(`policy.rules[${index}].${key} 不是允许的字段`), { code: 'UNKNOWN_FIELD', field: `policy.rules[${index}].${key}` });
    }
  }
  const type = String(rule.type ?? '');
  if (!RULE_TYPES.includes(type)) {
    throw Object.assign(new Error(`policy.rules[${index}].type 只能是 ${RULE_TYPES.join(' / ')}`), { code: 'INVALID_VALUE', field: `policy.rules[${index}].type` });
  }
  const pattern = normalizePattern(rule.pattern, `policy.rules[${index}].pattern`);
  const fallback = type === 'downrank' ? DEFAULT_DOWNRANK : DEFAULT_BOOST;
  const weight = normalizeWeight(rule.weight, fallback, `policy.rules[${index}].weight`);
  return { type, pattern, weight };
}

export function normalizeRules(rules) {
  if (rules === undefined || rules === null) return [];
  if (!Array.isArray(rules)) {
    throw Object.assign(new Error('policy.rules 必须是数组'), { code: 'INVALID_VALUE', field: 'policy.rules' });
  }
  if (rules.length > MAX_RULES) {
    throw Object.assign(new Error(`policy.rules 最多 ${MAX_RULES} 条`), { code: 'INVALID_VALUE', field: 'policy.rules' });
  }
  return rules.map((rule, index) => normalizeRule(rule, index));
}

/** 旧字段只用于迁移：exclude→block，include→boost。 */
export function legacyRules(policy = {}) {
  const keywords = policy?.keywords ?? {};
  const weight = Number.isInteger(keywords.weight) ? keywords.weight : DEFAULT_BOOST;
  const rules = [];
  for (const pattern of keywords.exclude ?? []) {
    try { rules.push(normalizeRule({ type: 'block', pattern }, rules.length)); } catch { /* 旧定义里的坏正则不阻断迁移 */ }
  }
  for (const pattern of keywords.include ?? []) {
    try { rules.push(normalizeRule({ type: 'boost', pattern, weight }, rules.length)); } catch { /* 同上 */ }
  }
  return rules;
}

export function rulesOf(policy = {}) {
  return Array.isArray(policy?.rules) ? policy.rules : legacyRules(policy);
}

export function minScoreOf(policy = {}) {
  const value = Number.isInteger(policy?.minScore) ? policy.minScore : policy?.minPriority;
  return Number.isInteger(value) ? Math.max(0, Math.min(100, value)) : 0;
}

/** 规则审查：返回硬拒绝、总分与命中项。 */
export function evaluateRules({ text = '', title = '', policy = {} } = {}) {
  const haystack = `${title}\n${text}`.toLowerCase();
  let score = 0;
  let blocked = false;
  const matched = [];
  for (const rule of rulesOf(policy)) {
    const regex = compile(rule.pattern);
    if (!regex || !regex.test(haystack)) continue;
    matched.push({ type: rule.type, pattern: rule.pattern, weight: rule.weight });
    if (rule.type === 'block') { blocked = true; break; }
    if (rule.type === 'downrank') score -= Number(rule.weight) || DEFAULT_DOWNRANK;
    if (rule.type === 'boost') score += Number(rule.weight) || DEFAULT_BOOST;
  }
  return {
    score,
    blocked,
    matched,
    reasons: matched.map(item => `${item.type}:${item.pattern}`),
    minScore: minScoreOf(policy)
  };
}

export function normalizeProcessing(input) {
  if (input === undefined || input === null) return { ...DEFAULT_PROCESSING };
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('processing 必须是对象'), { code: 'INVALID_VALUE', field: 'processing' });
  }
  const allowed = new Set(['rules', 'aiReview', 'aiSummary']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw Object.assign(new Error(`processing.${key} 不是允许的字段`), { code: 'UNKNOWN_FIELD', field: `processing.${key}` });
    }
  }
  const bool = (value, field, fallback) => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'boolean') {
      throw Object.assign(new Error(`${field} 必须是布尔值`), { code: 'INVALID_VALUE', field });
    }
    return value;
  };
  return {
    rules: bool(input.rules, 'processing.rules', true),
    aiReview: bool(input.aiReview, 'processing.aiReview', true),
    aiSummary: bool(input.aiSummary, 'processing.aiSummary', true)
  };
}

/**
 * 有效处理开关：结构性事件默认全关；全局分析关闭时 AI 两段也视为关闭，
 * 避免“配置全开但模型没开”导致事件永远等不到 analysis。
 */
export function processingOf(config = {}, { structural = false, analysisConfig = {} } = {}) {
  if (structural) return { rules: false, aiReview: false, aiSummary: false };
  const raw = normalizeProcessing(config?.processing);
  const modelOn = analysisConfig?.enabled === true;
  // 旧 modelScreen=none 是显式“不要模型”，不能被“缺项默认全开”覆盖；
  // enrich/gate/inherit 则按全开迁移（A）。
  const explicitNone = config?.processing === undefined && config?.policy?.modelScreen === 'none';
  return {
    rules: raw.rules,
    aiReview: raw.aiReview && modelOn && !explicitNone,
    aiSummary: raw.aiSummary && modelOn && !explicitNone
  };
}

export function modelModeOf(processing) {
  if (processing?.aiReview) return 'gate';
  if (processing?.aiSummary) return 'enrich';
  return 'none';
}

export function skippedAnalysis(reason) {
  return { skipped: true, reason: String(reason ?? 'processing-disabled') };
}
