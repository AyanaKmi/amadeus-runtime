// 工具静态执行策略纯核心（MA-07-C2）：零宿主依赖，仅标准库。
//
// 静态策略只回答"工具理论上支持哪些执行行为"：
//   effect:      'read' | 'write'（现有调度/缓存失效边界，write 失败关闭）
//   parallel:    是否允许与其他合格调用并发
//   dedupe:      同批同参是否允许合并（必须 parallel）
//   runCache:    同一 Run 内是否允许复用成功结果（必须 effect === 'read'）
//   retryEffect: 'read' | 'repeatable' | 'non-idempotent' | 'external' | 'uncertain'
// 自动重试资格独立于并发/缓存，只由 retryEffect 决定（read/repeatable 允许）。
//
// 信任边界由调用方显式提供：
//   · definitions 里精确传入的对象（WeakSet 记录引用），或显式注入的 isTrusted(def) === true；
//   · 同 id 的其它对象（克隆/冒名）不信任；
//   · 未声明、未知工具、非法声明、未信任对象一律保守默认。
// 动态资格（配置、Skill、权限、active catalog、loadedTools、参数、Hooks、容量、取消）
// 仍由 Guard / availability / runner 在每次调用时判断，本模块不替代它们。

export const TOOL_EXECUTION_EFFECT = Object.freeze({ READ: 'read', WRITE: 'write' });
export const TOOL_RETRY_EFFECT = Object.freeze({
  READ: 'read',
  REPEATABLE: 'repeatable',
  NON_IDEMPOTENT: 'non-idempotent',
  EXTERNAL: 'external',
  UNCERTAIN: 'uncertain'
});

const RETRY_EFFECTS = new Set(Object.values(TOOL_RETRY_EFFECT));
const DECLARATION_KEYS = new Set(['effect', 'parallel', 'dedupe', 'runCache', 'retryEffect']);

export const CONSERVATIVE_TOOL_POLICY = Object.freeze({
  effect: TOOL_EXECUTION_EFFECT.WRITE,
  parallel: false,
  dedupe: false,
  runCache: false,
  retryEffect: TOOL_RETRY_EFFECT.UNCERTAIN,
  source: 'unknown'
});

const CONSERVATIVE_TOOL_POLICY_RESOLVER = () => CONSERVATIVE_TOOL_POLICY;

/** 统一解析目标规范化：已选定的对象（Definition）原样传递，其余按字符串 ID。 */
export function policyTargetOf(target) {
  return target && typeof target === 'object' ? target : String(target ?? '');
}

/**
 * 统一 resolver 规范化：函数原样返回；{ resolve } 包装为可调用函数；
 * 其余情况递归 fallback，缺失则返回稳定保守解析函数。
 */
export function normalizeToolPolicyResolver(resolvePolicy, fallback = null) {
  if (typeof resolvePolicy === 'function') return resolvePolicy;
  if (resolvePolicy && typeof resolvePolicy === 'object') {
    let resolveFn;
    try { resolveFn = resolvePolicy.resolve; } catch { resolveFn = null; }
    if (typeof resolveFn === 'function') {
      return (target, options) => resolvePolicy.resolve(target, options);
    }
  }
  if (fallback !== null && fallback !== undefined) {
    return normalizeToolPolicyResolver(fallback);
  }
  return CONSERVATIVE_TOOL_POLICY_RESOLVER;
}

/** 安全解析目标策略：resolver 异常/非法返回（非对象或数组）一律保守。 */
export function resolveToolPolicySafely(resolvePolicy, target, options) {
  try {
    const resolver = normalizeToolPolicyResolver(resolvePolicy);
    const normalizedTarget = policyTargetOf(target);
    const policy = options === undefined
      ? resolver(normalizedTarget)
      : resolver(normalizedTarget, options);
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      return CONSERVATIVE_TOOL_POLICY;
    }
    return policy;
  } catch {
    return CONSERVATIVE_TOOL_POLICY;
  }
}

/** 安全读取 effect：仅 'read' 视为只读，其余（含非法值/读取异常）失败关闭为 write。 */
export function toolPolicyEffect(policy) {
  try {
    const effect = policy && (typeof policy === 'object' || typeof policy === 'function')
      ? policy.effect : undefined;
    return effect === TOOL_EXECUTION_EFFECT.READ
      ? TOOL_EXECUTION_EFFECT.READ : TOOL_EXECUTION_EFFECT.WRITE;
  } catch {
    return TOOL_EXECUTION_EFFECT.WRITE;
  }
}

/** 安全读取 retryEffect：仅合法 TOOL_RETRY_EFFECT 值采用，否则保守 uncertain。 */
export function toolPolicyRetryEffect(policy) {
  try {
    const effect = policy && (typeof policy === 'object' || typeof policy === 'function')
      ? policy.retryEffect : undefined;
    return RETRY_EFFECTS.has(effect) ? effect : TOOL_RETRY_EFFECT.UNCERTAIN;
  } catch {
    return TOOL_RETRY_EFFECT.UNCERTAIN;
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isDefinitionObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** 校验可信内置执行的静态声明；未知字段/非法组合明确抛错，缺失由调用方处理。 */
export function validateToolExecutionDeclaration(declaration, id = '') {
  if (declaration === undefined) return null;
  const label = id ? `工具 ${id} 的 execution` : '工具 execution';
  if (!isPlainObject(declaration)) throw new TypeError(`${label} 必须是普通对象`);
  for (const key of Object.keys(declaration)) {
    if (!DECLARATION_KEYS.has(key)) throw new TypeError(`${label} 含未知字段：${key}`);
  }
  const effect = declaration.effect === undefined ? TOOL_EXECUTION_EFFECT.WRITE : declaration.effect;
  if (!Object.values(TOOL_EXECUTION_EFFECT).includes(effect)) {
    throw new TypeError(`${label}.effect 只能是 read / write`);
  }
  const boolField = (key) => {
    const value = declaration[key] === undefined ? false : declaration[key];
    if (typeof value !== 'boolean') throw new TypeError(`${label}.${key} 必须是布尔值`);
    return value;
  };
  const parallel = boolField('parallel');
  const dedupe = boolField('dedupe');
  const runCache = boolField('runCache');
  const retryEffect = declaration.retryEffect === undefined
    ? TOOL_RETRY_EFFECT.UNCERTAIN : declaration.retryEffect;
  if (!RETRY_EFFECTS.has(retryEffect)) {
    throw new TypeError(`${label}.retryEffect 非法：${String(retryEffect)}`);
  }
  if (effect === TOOL_EXECUTION_EFFECT.WRITE && (parallel || dedupe || runCache)) {
    throw new TypeError(`${label} 的 write 工具不得声明并发/去重/缓存`);
  }
  if (dedupe && !parallel) throw new TypeError(`${label} 声明 dedupe 时必须同时声明 parallel`);
  return Object.freeze({
    effect,
    parallel,
    dedupe,
    runCache,
    retryEffect,
    source: 'definition'
  });
}

// 自定义 fallback 策略对象规范化：失败关闭；不信任未知形状。
function normalizeFallbackPolicy(value) {
  if (value === CONSERVATIVE_TOOL_POLICY) return CONSERVATIVE_TOOL_POLICY;
  if (!isPlainObject(value)) return CONSERVATIVE_TOOL_POLICY;
  const effect = value.effect === undefined ? TOOL_EXECUTION_EFFECT.WRITE : value.effect;
  if (effect !== TOOL_EXECUTION_EFFECT.READ && effect !== TOOL_EXECUTION_EFFECT.WRITE) {
    return CONSERVATIVE_TOOL_POLICY;
  }
  const boolValue = (key) => {
    const raw = value[key];
    if (raw === undefined) return false;
    return typeof raw === 'boolean' ? raw : null;
  };
  const parallel = boolValue('parallel');
  const dedupe = boolValue('dedupe');
  const runCache = boolValue('runCache');
  if (parallel === null || dedupe === null || runCache === null) return CONSERVATIVE_TOOL_POLICY;
  const retryEffect = value.retryEffect === undefined
    ? TOOL_RETRY_EFFECT.UNCERTAIN : value.retryEffect;
  if (!RETRY_EFFECTS.has(retryEffect)) return CONSERVATIVE_TOOL_POLICY;
  if (effect === TOOL_EXECUTION_EFFECT.WRITE && (parallel || dedupe || runCache)) {
    return CONSERVATIVE_TOOL_POLICY;
  }
  if (dedupe && !parallel) return CONSERVATIVE_TOOL_POLICY;
  const source = typeof value.source === 'string' && value.source ? value.source : 'unknown';
  return Object.freeze({ effect, parallel, dedupe, runCache, retryEffect, source });
}

/**
 * 创建一个不依赖宿主 Registry 的策略解析器。
 * @param {object} [options]
 * @param {Iterable<object>} [options.definitions] 调用方显式拥有的定义对象（按精确引用信任）
 * @param {(id: string) => object|null|undefined} [options.lookup] 字符串 ID 当前定义查询
 * @param {(def: object) => boolean} [options.isTrusted] 额外显式信任判定（必须返回 true）
 * @param {object|((id: string, target: *) => object|undefined)} [options.fallback] 无 Definition 时的默认
 * @returns {(target: *, options?: { definition?: object }) => object}
 */
export function createToolPolicyResolver(options = {}) {
  const {
    definitions = [],
    lookup,
    isTrusted,
    fallback
  } = options && typeof options === 'object' ? options : {};

  const trustedDefinitions = new WeakSet();
  const byId = new Map();
  let definitionList = [];
  if (Array.isArray(definitions)) {
    definitionList = definitions;
  } else if (definitions && typeof definitions !== 'string'
    && typeof definitions[Symbol.iterator] === 'function') {
    try { definitionList = Array.from(definitions); } catch { definitionList = []; }
  }
  for (const def of definitionList) {
    if (!isDefinitionObject(def)) continue;
    trustedDefinitions.add(def);
    let id = '';
    try { id = def.id == null ? '' : String(def.id); } catch { id = ''; }
    if (id) byId.set(id, def);
  }

  const hasLookup = typeof lookup === 'function';
  const hasIsTrusted = typeof isTrusted === 'function';
  const hasFallbackFunction = typeof fallback === 'function';
  const fallbackPolicy = hasFallbackFunction ? null : normalizeFallbackPolicy(fallback);
  // 按不可变 Definition 对象缓存已解析策略（同一定义复用同一冻结对象，不跨注册版本；
  // Definition 被替换后旧对象可回收，重新注册/同名不会沿用旧策略）。
  const definitionPolicies = new WeakMap();

  function isTrustedDefinition(def) {
    if (!isDefinitionObject(def)) return false;
    if (trustedDefinitions.has(def)) return true;
    if (!hasIsTrusted) return false;
    try { return isTrusted(def) === true; } catch { return false; }
  }

  function resolvePolicyOfDefinition(def) {
    const cached = definitionPolicies.get(def);
    if (cached) return cached;
    let policy;
    try {
      policy = validateToolExecutionDeclaration(def.execution, def.id) ?? CONSERVATIVE_TOOL_POLICY;
    } catch {
      policy = CONSERVATIVE_TOOL_POLICY;
    }
    definitionPolicies.set(def, policy);
    return policy;
  }

  function resolveFallback(id, target) {
    if (!hasFallbackFunction) return fallbackPolicy;
    try {
      return normalizeFallbackPolicy(fallback(id, target));
    } catch {
      return CONSERVATIVE_TOOL_POLICY;
    }
  }

  return function resolve(target, options = {}) {
    try {
      const opts = options && (typeof options === 'object' || typeof options === 'function') ? options : {};
      let id = '';
      let def = null;
      let explicitId = false;
      if (target && typeof target === 'object') {
        def = target;
        id = String(target.id ?? target.name ?? '');
      } else {
        id = String(target ?? '');
        explicitId = true;
        if (Object.prototype.hasOwnProperty.call(opts, 'definition')) {
          def = opts.definition;
        } else if (hasLookup) {
          try { def = lookup(id); } catch { def = null; }
        } else {
          def = byId.get(id) ?? null;
        }
      }
      if (!def) return resolveFallback(id, target);
      if (!isDefinitionObject(def)) return CONSERVATIVE_TOOL_POLICY;
      if (!isTrustedDefinition(def)) return CONSERVATIVE_TOOL_POLICY;
      if (explicitId) {
        const definitionId = String(def.id ?? '');
        if (id && definitionId !== id) return CONSERVATIVE_TOOL_POLICY;
      }
      return resolvePolicyOfDefinition(def);
    } catch {
      return CONSERVATIVE_TOOL_POLICY;
    }
  };
}

/** 自动重试安全副作用：仅 read / repeatable。 */
export function isRetrySafeEffect(effect) {
  return effect === TOOL_RETRY_EFFECT.READ || effect === TOOL_RETRY_EFFECT.REPEATABLE;
}

/** 策略是否允许自动重试（只看 retryEffect，独立于并发/缓存）。 */
export function policyAllowsAutomaticRetry(policy) {
  try {
    return Boolean(policy && typeof policy === 'object' && isRetrySafeEffect(policy.retryEffect));
  } catch {
    return false;
  }
}

/** 策略是否允许运行内缓存（只看 effect === 'read' && runCache === true）。 */
export function policyAllowsRunCache(policy) {
  try {
    return Boolean(policy && typeof policy === 'object'
      && policy.effect === TOOL_EXECUTION_EFFECT.READ && policy.runCache === true);
  } catch {
    return false;
  }
}

/** 统一派生策略能力视图（只读，不替代各独立资格判断）。 */
export function deriveToolPolicyCapabilities(policy) {
  const target = policy && typeof policy === 'object' ? policy : CONSERVATIVE_TOOL_POLICY;
  try {
    return Object.freeze({
      effect: target.effect === TOOL_EXECUTION_EFFECT.READ
        ? TOOL_EXECUTION_EFFECT.READ : TOOL_EXECUTION_EFFECT.WRITE,
      parallel: target.parallel === true,
      dedupe: target.dedupe === true,
      runCache: policyAllowsRunCache(target),
      automaticRetry: policyAllowsAutomaticRetry(target)
    });
  } catch {
    return Object.freeze({
      effect: TOOL_EXECUTION_EFFECT.WRITE,
      parallel: false,
      dedupe: false,
      runCache: false,
      automaticRetry: false
    });
  }
}
