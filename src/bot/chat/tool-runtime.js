// MA-12-01-A：工具运行环境（显式实例，无全局单例查找）。
//
// 负责一个工具目录实例在当前产品/Agent 上下文下的：
//   · 当前工具定义（Registry 实例所有权）
//   · 当前实例工具配置与可用性（Config Provider + 显式注入，缺失必要信息失败关闭）
//   · 工具服务端口（实例级签发域）
//   · 工具静态策略解析（复用 tool-policy-core / tool-executor）
//   · Run 工具快照（冻结定义集合与策略解析器，支持热重载隔离）
//
// 不重新实现执行、策略、缓存核心；不注册工具；不持有配置 Store。
import {
  CONSERVATIVE_TOOL_POLICY,
  createToolPolicyResolver,
  normalizeToolPolicyResolver,
  policyAllowsAutomaticRetry,
  policyAllowsRunCache
} from './tool-policy-core.js';
import {
  planToolBatch as planToolBatchCore,
  executeToolBatch as executeToolBatchCore,
  createToolExecutor,
  createToolExecutionState,
  clampToolResult,
  toolEffect as toolEffectCore,
  toolSideEffect as toolSideEffectCore
} from './tool-executor.js';
import {
  isRunCacheableTool as isRunCacheableToolCore,
  shouldInvalidateToolCacheResult as shouldInvalidateToolCacheResultCore,
  createToolResultCache as createToolResultCacheCore,
  toolResultCacheKey,
  cachedToolResultContent
} from './tool-result-cache-core.js';
import { createToolServicesIssuer } from './tool-services.js';
import { createToolSideEffectFacts } from './tool-side-effect-facts.js';
import { createToolRegistry } from '../../capabilities/extensions/tool-registry.js';

function isObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function toolIdOf(target) {
  if (target && typeof target === 'object') return String(target.id ?? target.name ?? '');
  return String(target ?? '');
}

function denyStatus(id, code, reason, skillId = null) {
  return { id: String(id ?? ''), enabled: false, code, reason, skillId };
}

function normalizeStatus(status, id) {
  if (!isObject(status) || typeof status.enabled !== 'boolean') {
    return denyStatus(id, 'availability-invalid', '可用性解析结果无效');
  }
  return status;
}

function requireRegistry(registry) {
  const required = ['registerTool', 'getTool', 'listTools', 'unregisterTool', 'getToolAvailability'];
  if (!registry || typeof registry !== 'object' || required.some((name) => typeof registry[name] !== 'function')) {
    throw new TypeError('createToolRuntime 需要显式 Tool Registry 实例（缺少必要方法）');
  }
  return registry;
}

/**
 * 创建显式 Tool Runtime 实例。
 *
 * @param {object} options
 * @param {object} options.registry 由 createToolRegistry() 创建或兼容形状的 Registry
 * @param {object|null} [options.configProvider] createConfigProvider() 等显式配置端口；缺省不读取进程配置
 * @param {object} [options.toolConfig] 当前实例工具开关配置（显式注入，优先于 app 配置）
 * @param {object|null} [options.skills] 传给 Registry 可用性判定的 Skill 源
 * @param {object} [options.services] 工具服务来源；由本 Runtime 的签发域签发
 * @param {boolean|((scope:object)=>boolean)} [options.visionEnabled] 视觉可用性
 * @param {boolean|((scope:object)=>boolean)} [options.searchEnabled] 搜索可用性
 * @param {(id:string, info:object)=>object} [options.availabilityResolver] 显式可用性解析器
 * @param {(scope:object)=>object} [options.resolveRuntimeContext] 显式运行上下文
 * @param {boolean} [options.requireCurrentDefinition] Run 快照执行时要求 Registry 仍是同一 Definition
 */
export function createToolRuntime(options = {}) {
  const opts = isObject(options) ? options : {};
  const registry = requireRegistry(opts.registry);
  const configProvider = opts.configProvider && typeof opts.configProvider === 'object'
    ? opts.configProvider
    : null;
  const servicesIssuer = createToolServicesIssuer();
  const runtimeToolConfig = isObject(opts.toolConfig) ? opts.toolConfig : null;
  const customAvailabilityResolver = typeof opts.availabilityResolver === 'function'
    ? opts.availabilityResolver : null;
  const resolveRuntimeContext = typeof opts.resolveRuntimeContext === 'function'
    ? opts.resolveRuntimeContext : null;
  const requireCurrentDefinition = opts.requireCurrentDefinition !== false;
  const isTrusted = typeof registry.isTrustedToolDefinition === 'function'
    ? (def) => registry.isTrustedToolDefinition(def) === true
    : () => false;
  const isBuiltin = typeof registry.isBuiltinToolDefinition === 'function'
    ? (def) => registry.isBuiltinToolDefinition(def) === true
    : () => false;

  function createRegistryResolver(lookup) {
    return createToolPolicyResolver({
      lookup,
      isTrusted
    });
  }

  // 捕获一批定义并绑定独立解析器：只按这批对象的 byId 查询，且仅信任捕获时
  // 由本 Registry 标记为可信的那批对象；后续同名替换/新注册不会进入此解析器。
  function captureDefinitions(sourceDefinitions, trackBuiltin = false) {
    const list = Array.isArray(sourceDefinitions) ? sourceDefinitions : [];
    const byId = new Map();
    const trusted = new WeakSet();
    const builtin = new WeakSet();
    for (const def of list) {
      if (!def || typeof def !== 'object') continue;
      const id = toolIdOf(def);
      if (!id) continue;
      byId.set(id, def);
      try {
        if (isTrusted(def) === true) trusted.add(def);
        if (trackBuiltin && isBuiltin(def) === true) builtin.add(def);
      } catch {
        /* 信任判定失败按不可信处理 */
      }
    }
    const belongs = (set) => (def) => Boolean(
      def && typeof def === 'object'
      && set.has(def)
      && byId.get(toolIdOf(def)) === def
    );
    const isTrustedMember = belongs(trusted);
    const isBuiltinMember = belongs(builtin);
    const resolver = createToolPolicyResolver({
      lookup: (id) => byId.get(String(id)) ?? null,
      isTrusted: isTrustedMember
    });
    return { resolver, byId, isTrustedMember, isBuiltinMember };
  }

  // 当前 Registry 解析器：字符串查询当前定义，显式 Definition 对象按对象归属校验。
  const policyResolver = createRegistryResolver((id) => registry.getTool(id));

  function resolvePolicy(target, resolveOptions = {}) {
    return policyResolver(target, resolveOptions);
  }

  function toolEffectOf(target, resolver = policyResolver) {
    // 静态策略取值只保留 tool-executor 核心单一实现（含失败关闭）。
    return toolEffectCore(target, resolver);
  }

  function toolSideEffectOf(target, resolver = policyResolver) {
    return toolSideEffectCore(target, resolver);
  }

  function _resolveBooleanOption(source, scope) {
    if (typeof source === 'boolean') return source;
    if (typeof source === 'function') {
      try {
        const value = source(scope);
        return typeof value === 'boolean' ? value : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  function buildAvailabilityContext(scope = {}, definition = null) {
    const s = isObject(scope) ? scope : {};
    let toolsCfg;
    if (isObject(s.toolsCfg)) toolsCfg = s.toolsCfg;
    else if (runtimeToolConfig) toolsCfg = runtimeToolConfig;
    else if (s.agentId != null && configProvider?.agent?.has?.(s.agentId)) {
      const agentSnapshot = configProvider.agent.snapshot?.(s.agentId);
      toolsCfg = isObject(agentSnapshot?.tools) ? agentSnapshot.tools : undefined;
    } else {
      try {
        const appSnapshot = configProvider?.app?.snapshot?.();
        toolsCfg = isObject(appSnapshot?.tools) ? appSnapshot.tools : undefined;
      } catch {
        toolsCfg = undefined;
      }
    }
    if (!isObject(toolsCfg)) {
      return { error: denyStatus(toolIdOf(definition ?? s), 'availability-context-missing', '缺少工具开关配置，无法确认可用性') };
    }
    let visionEnabled = typeof s.visionEnabled === 'boolean'
      ? s.visionEnabled
      : _resolveBooleanOption(opts.visionEnabled, s);
    if (visionEnabled === undefined) {
      const def = definition;
      if (def?.requiresVision) {
        return { error: denyStatus(def.id, 'availability-context-missing', '缺少视觉模型可用性信息') };
      }
      visionEnabled = false;
    }
    let searchEnabled = typeof s.searchEnabled === 'boolean'
      ? s.searchEnabled
      : _resolveBooleanOption(opts.searchEnabled, s);
    if (searchEnabled === undefined) {
      if (definition?.requiresSearch) {
        return { error: denyStatus(definition.id, 'availability-context-missing', '缺少联网搜索开关信息') };
      }
      try {
        const liveRead = configProvider?.live?.read;
        searchEnabled = typeof liveRead === 'function'
          ? liveRead.call(configProvider.live, 'webSearch.enabled', false, s) === true
          : false;
      } catch {
        searchEnabled = false;
      }
    }
    let runtimeContext;
    if (isObject(s.runtimeContext)) runtimeContext = s.runtimeContext;
    else if (resolveRuntimeContext) {
      try { runtimeContext = resolveRuntimeContext(s) ?? {}; } catch { runtimeContext = {}; }
    } else runtimeContext = s;
    if (!isObject(runtimeContext)) runtimeContext = {};
    const context = {
      toolsCfg,
      visionEnabled,
      searchEnabled,
      runtimeContext,
      strictGuards: s.strictGuards !== undefined ? s.strictGuards === true : true
    };
    if (s.skills !== undefined) context.skills = s.skills;
    else if (opts.skills !== undefined) context.skills = opts.skills;
    return { context };
  }

  function availability(target, scope = {}) {
    const id = toolIdOf(target);
    if (!id) return denyStatus('', 'tool-not-found', '工具未注册');
    const explicitDef = target && typeof target === 'object' ? target : null;
    const currentDef = registry.getTool(id);
    if (!currentDef) return denyStatus(id, 'tool-not-found', '工具未注册');
    if (explicitDef && currentDef !== explicitDef) {
      return denyStatus(id, 'definition-revoked', '工具定义已注销或替换');
    }
    const def = currentDef;
    if (customAvailabilityResolver) {
      try {
        const status = normalizeStatus(customAvailabilityResolver(id, { definition: def, scope, configProvider }), id);
        return status;
      } catch {
        return denyStatus(id, 'availability-error', '可用性检查失败');
      }
    }
    if (typeof registry.getToolAvailability !== 'function') {
      return denyStatus(id, 'availability-context-missing', '工具目录不支持可用性检查');
    }
    const built = buildAvailabilityContext(scope, def);
    if (built.error) return built.error;
    try {
      return normalizeStatus(registry.getToolAvailability(id, built.context), id);
    } catch {
      return denyStatus(id, 'availability-error', '可用性检查失败');
    }
  }

  function availabilityOf(scope = {}) {
    return registry.listTools().map((def) => availability(def, scope));
  }

  function isValidDefinitionCurrent(def) {
    if (!requireCurrentDefinition) return true;
    if (!def || typeof def !== 'object') return false;
    const id = toolIdOf(def);
    return Boolean(id) && registry.getTool(id) === def;
  }

  /**
   * 创建一个 Run 作用域工具快照：
   *   · 定义集合、策略解析器固定为捕获时的同一批 Definition 引用；
   *   · 实时授权/撤销/开关仍通过 live availability 逐次检查；
   *   · Registry 中同名重注册或被注销的旧 Definition 执行前失败关闭。
   */
  function createRunSnapshot(scope = {}) {
    // Run 级稳定输入：调用方传入的上下文字段在捕获时浅拷贝并冻结；
    // 工具开关/权限/Skill 生效状态不在括号内冻结，由 availability 逐次实时复核。
    const baseScope = Object.freeze(isObject(scope) ? { ...scope } : {});
    const definitions = Object.freeze(registry.listTools());
    const captured = captureDefinitions(definitions, true);
    const { byId, resolver: snapshotResolver } = captured;
    const facts = createToolSideEffectFacts({ resolvePolicy: snapshotResolver });

    const resolveSnapshotPolicy = (target, resolveOptions = {}) => snapshotResolver(target, resolveOptions);
    const snapshotEffect = (target) => toolEffectOf(target, snapshotResolver);
    const snapshotSideEffect = (target) => toolSideEffectOf(target, snapshotResolver);

    function snapshotAvailability(target, callScope = {}) {
      const id = toolIdOf(target);
      const def = byId.get(id) ?? null;
      if (!def) return denyStatus(id, 'not-in-run-snapshot', '工具不在本轮工具快照中');
      if (target && typeof target === 'object' && target !== def) {
        return denyStatus(id, 'not-in-run-snapshot', '工具定义不属于本轮快照');
      }
      if (requireCurrentDefinition && registry.getTool(id) !== def) {
        return denyStatus(id, 'definition-revoked', '工具定义已注销或替换');
      }
      return availability(def, { ...baseScope, ...(isObject(callScope) ? callScope : {}) });
    }

    function createRunResultCache(cacheOptions = {}) {
      const cacheOpts = isObject(cacheOptions) ? cacheOptions : {};
      return createToolResultCacheCore({
        ...cacheOpts,
        resolvePolicy: normalizeToolPolicyResolver(cacheOpts.resolvePolicy, snapshotResolver)
      });
    }

    function createRunExecutor(executorOptions = {}) {
      const execOpts = isObject(executorOptions) ? executorOptions : {};
      return createToolExecutor({
        ...execOpts,
        definitions: Array.isArray(execOpts.definitions) ? execOpts.definitions : definitions,
        resolvePolicy: normalizeToolPolicyResolver(execOpts.resolvePolicy, snapshotResolver)
      });
    }

    const snapshot = {
      scope: baseScope,
      epoch: registry.epoch ?? null,
      definitions,
      names: Object.freeze(definitions.map((def) => def.id)),
      size: definitions.length,
      getTool: (id) => byId.get(String(id ?? '')) ?? null,
      listTools: () => [...definitions],
      hasTool: (id) => byId.has(String(id ?? '')),
      resolvePolicy: resolveSnapshotPolicy,
      resolvePolicyOrConservative: (target) => {
        try { return resolveSnapshotPolicy(target) ?? CONSERVATIVE_TOOL_POLICY; } catch { return CONSERVATIVE_TOOL_POLICY; }
      },
      toolEffect: snapshotEffect,
      toolSideEffect: snapshotSideEffect,
      allowsAutomaticRetry: (target) => policyAllowsAutomaticRetry(resolveSnapshotPolicy(target)),
      isRunCacheable: (target) => policyAllowsRunCache(resolveSnapshotPolicy(target)),
      shouldInvalidateCacheResult: (target, result) => (
        shouldInvalidateToolCacheResultCore(target, result, snapshotResolver)
      ),
      availability: snapshotAvailability,
      getToolAvailability: snapshotAvailability,
      isDefinitionCurrent: isValidDefinitionCurrent,
      isTrustedDefinition: captured.isTrustedMember,
      isBuiltinDefinition: captured.isBuiltinMember,
      createResultCache: createRunResultCache,
      createExecutor: createRunExecutor,
      planToolBatch: (calls, planOptions = {}) => planToolBatchCore(calls, {
        ...(isObject(planOptions) ? planOptions : {}),
        resolvePolicy: normalizeToolPolicyResolver(planOptions?.resolvePolicy, snapshotResolver)
      }),
      executeToolBatch: (calls, run, batchOptions = {}) => executeToolBatchCore(calls, run, {
        ...(isObject(batchOptions) ? batchOptions : {}),
        resolvePolicy: normalizeToolPolicyResolver(batchOptions?.resolvePolicy, snapshotResolver)
      }),
      facts,
      noteSideEffectAttempt: (factScope, target) => facts.note(factScope, target, byId.get(toolIdOf(target)) ?? null),
      // 运行内登记事实与消息记录的 retryEffect 优先；缺少 retryEffect 的旧记录保守阻断，
      // 不按 Snapshot/后续同名定义重算历史调用的副作用。
      findBlockingSideEffect: (factScope, messages = []) => facts.find(factScope, messages, { conservativeLegacy: true }),
      services: () => toolContextFields(runtimeServices),
      hasToolServices: runtimeServices !== null
    };
    return snapshot;
  }

  function createServices(sources) {
    return servicesIssuer.create(sources);
  }

  const serviceSources = opts.services !== undefined ? opts.services : opts.toolServices;
  const runtimeServices = serviceSources !== undefined && serviceSources !== null
    ? servicesIssuer.create(serviceSources)
    : null;

  function toolContextFields(services) {
    return servicesIssuer.fields(services);
  }

  function createResultCache(cacheOptions = {}) {
    const cacheOpts = isObject(cacheOptions) ? cacheOptions : {};
    const captured = captureDefinitions(registry.listTools());
    return createToolResultCacheCore({
      ...cacheOpts,
      resolvePolicy: normalizeToolPolicyResolver(cacheOpts.resolvePolicy, captured.resolver)
    });
  }

  function createExecutor(executorOptions = {}) {
    const execOpts = isObject(executorOptions) ? executorOptions : {};
    const capturedDefinitions = Array.isArray(execOpts.definitions)
      ? execOpts.definitions
      : registry.listTools();
    const captured = captureDefinitions(capturedDefinitions);
    return createToolExecutor({
      ...execOpts,
      definitions: capturedDefinitions,
      resolvePolicy: normalizeToolPolicyResolver(execOpts.resolvePolicy, captured.resolver)
    });
  }

  function dispose() {
    servicesIssuer.dispose();
  }

  const runtime = {
    registry,
    configProvider,
    servicesIssuer,
    // 本 Runtime 自己持有的显式依赖（供独立调用者检查，不暴露任何默认 Registry）。
    skills: opts.skills ?? null,
    toolConfig: runtimeToolConfig,
    get epoch() { return registry.epoch ?? null; },
    getTool: (id) => registry.getTool(id),
    listTools: () => registry.listTools(),
    snapshot: () => (typeof registry.getToolRegistrySnapshot === 'function'
      ? registry.getToolRegistrySnapshot()
      : { definitions: registry.listTools(), builtinDefinitions: [], epoch: null }),
    onChanged: (listener) => (typeof registry.onChanged === 'function' ? registry.onChanged(listener) : () => {}),
    resolvePolicy,
    toolEffect: (target) => toolEffectOf(target),
    toolSideEffect: (target) => toolSideEffectOf(target),
    allowsAutomaticRetry: (target) => policyAllowsAutomaticRetry(resolvePolicy(target)),
    isRunCacheable: (target) => policyAllowsRunCache(resolvePolicy(target)),
    isRunCacheableTool: (target) => isRunCacheableToolCore(target, policyResolver),
    shouldInvalidateCacheResult: (target, result) => shouldInvalidateToolCacheResultCore(target, result, policyResolver),
    availability,
    getToolAvailability: availability,
    availabilityOf,
    isDefinitionCurrent: isValidDefinitionCurrent,
    isTrustedDefinition: (def) => isTrusted(def),
    isBuiltinDefinition: (def) => isBuiltin(def),
    createRunSnapshot,
    createExecutor,
    createResultCache,
    createServices,
    get services() { return runtimeServices; },
    get toolServices() { return runtimeServices; },
    toolContextFields,
    createSideEffectFacts: () => createToolSideEffectFacts({ resolvePolicy: policyResolver }),
    createExecutionState: createToolExecutionState,
    clampToolResult,
    toolResultCacheKey,
    cachedToolResultContent,
    planToolBatch: (calls, planOptions = {}) => planToolBatchCore(calls, {
      ...(isObject(planOptions) ? planOptions : {}),
      resolvePolicy: normalizeToolPolicyResolver(planOptions?.resolvePolicy, policyResolver)
    }),
    executeToolBatch: (calls, run, batchOptions = {}) => executeToolBatchCore(calls, run, {
      ...(isObject(batchOptions) ? batchOptions : {}),
      resolvePolicy: normalizeToolPolicyResolver(batchOptions?.resolvePolicy, policyResolver)
    }),
    dispose
  };
  return Object.freeze(runtime);
}

/**
 * 独立工具环境工厂：复用 createToolRegistry + createToolRuntime 正式实现，
 * 不引入新的 Registry / Runtime / 执行循环，也不依赖 Application、QQ、SQLite。
 * 调用方仍持有自己的 Registry/Runtime/SkillManager，dispose 同时释放两者。
 */
export function createToolEnvironment(options = {}) {
  const opts = isObject(options) ? options : {};
  const skills = opts.skills ?? null;
  const configProvider = opts.configProvider && typeof opts.configProvider === 'object'
    ? opts.configProvider
    : null;
  const registry = createToolRegistry({ configProvider, skills });
  const runtime = createToolRuntime({ ...opts, registry, configProvider, skills });
  let disposed = false;
  return Object.freeze({
    registry,
    runtime,
    skills,
    get disposed() { return disposed; },
    dispose() {
      if (disposed) return;
      disposed = true;
      runtime.dispose();
      registry.dispose();
    }
  });
}
