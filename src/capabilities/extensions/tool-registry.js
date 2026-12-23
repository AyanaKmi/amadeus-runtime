// 工具注册表：每个工具是一个可插拔的模块。
// 新增工具只需调用 registerTool()，无需改其他代码。
//
// 工具定义字段：
//   id: 唯一标识（如 'send_message'）
//   name: 显示名（如 '发送消息'）
//   description: 功能描述（给模型看的提示词）
//   category: 分类（messaging/sticker/query/memory/web/system）
//   icon: 图标（emoji）
//   defaultEnabled: 默认是否启用
//   requiresVision: 是否需要视觉模型（true 时模型不支持图片则自动禁用）
//   requiresSearch: 是否需要搜索服务（true 时搜索关闭则自动禁用）
//   parameters: OpenAI function 参数 schema
//   execute: 执行函数 (ctx, args) => { content, isError }
//
// ── 实例所有权（MA-12-02-G）────────────────────────────────────────────
//   createToolRegistry() 创建互相隔离的工具目录实例；正式 Application 装配与独立
//   调用者都必须显式创建、持有并释放自己的实例，并显式绑定 configProvider 与
//   SkillManager。模块不存在进程级默认目录或模块级写包装。
//   所有实例共享同一套注册/可用性算法，信任标记（trustedExecution / builtinSource）
//   按实例隔离，不与另一实例共享。
//   Registry 只存定义、查询、版本/变更通知；Run 快照、策略解析与工具服务归属由
//   tool-runtime.js / tool-execution-policy.js / tool-services.js 管理。
//
// ── Skill 化之后的职责划分 ────────────────────────────────────────────────
//   registry（本文件）：存定义 + 算可用性 + 提供查询
//   skills/manager.js ：提供"开关的唯一来源"和"能力依赖"
//   调用方（orchestrator/routes）：只问 getToolAvailability()，不再自己拼条件
//
// 为什么可用性判断必须集中在这里：以前 orchestrator 里散落着
// "全局开关 + 分类开关 + 单工具开关 + vision + search" 五层条件，
// 加了 Skill 开关后如果再散落一处，就会变成六层条件、两个地方各判一半，
// 必然出现"UI 说能用、运行时空工具列表"的割裂。现在只有这一处口径。

import { SKILL_ERROR, skillErrorText } from './skills/errors.js';
import { canUseLocalCapability } from '../local/local-capability.js';
import { TOOL_CATEGORY_META } from '../../../shared/tool-metadata.js';

// 存储定义时隔离嵌套可变值：原对象或另一 Registry 后续修改不得改变本实例
// 已冻结定义的参数/策略声明。仅克隆可克隆结构（JSON 语义），函数引用保留。
function cloneNestedValue(value, seen = new WeakMap()) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const cloned = [];
    seen.set(value, cloned);
    for (const item of value) cloned.push(cloneNestedValue(item, seen));
    return cloned;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const cloned = Object.create(proto);
    seen.set(value, cloned);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || descriptor.enumerable !== true) continue;
      if (Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
        Object.defineProperty(cloned, key, {
          value: cloneNestedValue(descriptor.value, seen),
          enumerable: true,
          configurable: true,
          writable: true
        });
      } else {
        Object.defineProperty(cloned, key, descriptor);
      }
    }
    return cloned;
  }
  try {
    if (typeof structuredClone === 'function') return structuredClone(value);
  } catch {
    /* 不可克隆的非普通对象保守保留引用，不阻断注册 */
  }
  return value;
}

function cloneDefinitionFields(def) {
  const fields = {};
  for (const key of Reflect.ownKeys(def)) {
    const descriptor = Object.getOwnPropertyDescriptor(def, key);
    if (!descriptor || descriptor.enumerable !== true) continue;
    let value;
    try {
      value = Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : def[key];
    } catch {
      value = undefined;
    }
    Object.defineProperty(fields, key, {
      value: value && typeof value === 'object' ? cloneNestedValue(value) : value,
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return fields;
}

/**
 * 创建一组互相隔离的工具目录。
 *
 * @param {object} [options]
 * @param {object} [options.configProvider] 所属应用的 Config Provider；缺省时依赖配置的可用性检查失败关闭
 * @param {object|null} [options.skills] 所属应用的 Skill 管理器；省略或传 null 表示独立的无扩展目录
 * @returns {object} Registry 实例（含 epoch/onChanged/dispose）
 */
export function createToolRegistry(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const configProvider = opts.configProvider && typeof opts.configProvider === 'object' ? opts.configProvider : null;
  const registry = new Map();
  // 只有显式标记的可信注册边界（例如 tools.js 的内置/Contributor 装配、Runtime 自有
  // 业务工具、MCP）才允许声明静态执行策略；普通 Skill/Extension/直接注册即使带
  // execution 字段也不会被采信。它不是来源身份：MCP 也在可信执行边界内。
  // 信任 WeakSet 按实例隔离：A 实例签发的可信对象在 B 实例中仍是非可信的。
  const trustedExecutionDefinitions = new WeakSet();
  // 来源身份只由受控注册调用方通过 options.builtinSource 决定并绑定到实际存入
  // Registry 的冻结对象；工具定义自身字段、名称前缀或 trustedExecution 都不能声明它。
  const builtinSourceDefinitions = new WeakSet();
  const listeners = new Set();
  let epoch = 0;
  let disposed = false;

  function assertActive() {
    if (disposed) throw new Error('工具注册表已释放');
  }

  function notify(change) {
    epoch += 1;
    const event = Object.freeze({ ...change, epoch });
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* 监听器异常不影响注册事实 */ }
    }
  }

  /** 注册一个工具。重复注册同 id 会覆盖（后注册的生效、原位置保留）。 */
  function registerTool(def, registerOptions = {}) {
    assertActive();
    if (!def?.id) throw new Error('工具必须提供 id');
    if (!def?.name) throw new Error(`工具 ${def.id} 必须提供 name`);
    if (typeof def?.execute !== 'function') throw new Error(`工具 ${def.id} 必须提供 execute 函数`);
    // id 会成为发给模型的 OpenAI function name：字符集 [a-zA-Z0-9_-]、最长 64。
    // 违规 id 会触发严格端点 400，连带整个请求失败——入口直接拒绝，比事后调试便宜。
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(String(def.id))) {
      throw new Error(`工具 id 不符合 OpenAI 函数名规范 [a-zA-Z0-9_-]{1,64}：${def.id}`);
    }
    if (def.tier !== undefined && !['core', 'optional'].includes(def.tier)) {
      throw new Error(`工具 ${def.id} 的 tier 只能是 core 或 optional`);
    }
    if (def.summary !== undefined && typeof def.summary !== 'string') {
      throw new Error(`工具 ${def.id} 的 summary 必须是字符串`);
    }
    const stored = Object.freeze({
      category: 'system',
      icon: '🔧',
      defaultEnabled: true,
      requiresVision: false,
      requiresSearch: false,
      // tier=core：完整 schema 始终进入本轮 OpenAI tools；
      // tier=optional：prompt 只留一行索引，模型调用 tool_load(id) 后下一轮才注入 schema。
      // 默认 core 保留既有插件/动态注册工具的可见性，内置低频工具显式标 optional。
      tier: 'core',
      summary: '',
      limits: null,
      // skillId：该工具属于哪个 Skill（内置工具为 null）。
      // 用途：Skill 被禁用时，它注册的工具自动不可用；卸载时按 skillId 批量清理。
      skillId: null,
      // requires：需要的能力名（如 'knowledge.search'）。
      // 与 skillId 的区别：skillId 是"谁注册的"，requires 是"运行时必须有什么能力"。
      requires: [],
      ...cloneDefinitionFields(def)
    });
    if (registerOptions?.trustedExecution === true) trustedExecutionDefinitions.add(stored);
    if (registerOptions?.builtinSource === true) builtinSourceDefinitions.add(stored);
    registry.set(stored.id, stored);
    notify({ type: 'register', id: stored.id });
    return stored;
  }

  /** 该冻结定义对象是否由本 Registry 实例的可信执行策略注册边界创建。 */
  function isTrustedToolDefinition(def) {
    if (disposed) return false;
    return Boolean(def && typeof def === 'object' && trustedExecutionDefinitions.has(def));
  }

  /** 该冻结定义对象是否来自本 Registry 实例的受控内置注册边界。 */
  function isBuiltinToolDefinition(def) {
    if (disposed) return false;
    return Boolean(def && typeof def === 'object' && builtinSourceDefinitions.has(def));
  }

  /**
   * 注销单个工具。
   * 传入 expected 时必须与当前存储定义是同一对象引用（防止旧定义清理误删新定义）。
   */
  function unregisterTool(id, expected = undefined) {
    assertActive();
    const key = String(id);
    if (expected !== undefined && registry.get(key) !== expected) return false;
    const deleted = registry.delete(key);
    if (deleted) notify({ type: 'unregister', id: key });
    return deleted;
  }

  /** 按 Skill 批量注销（Skill 卸载 / 热重载时用）。返回被删除的 id 列表。 */
  function unregisterToolsBySkill(skillId) {
    assertActive();
    const ids = [];
    for (const [id, def] of registry) {
      if (def.skillId && def.skillId === skillId) {
        registry.delete(id);
        ids.push(id);
      }
    }
    if (ids.length) notify({ type: 'unregister-skill', id: String(skillId ?? ''), ids: Object.freeze([...ids]) });
    return ids;
  }

  /** 获取所有已注册工具（按注册顺序）。 */
  function listTools() {
    return [...registry.values()];
  }

  /** 同一 Registry 时刻的只读快照：定义与其中确实来自内置注册边界的对象引用。 */
  function getToolRegistrySnapshot() {
    const definitions = [...registry.values()];
    return {
      epoch,
      definitions,
      builtinDefinitions: definitions.filter(def => builtinSourceDefinitions.has(def))
    };
  }

  /** 按 id 获取工具定义。 */
  function getTool(id) {
    return registry.get(id) ?? null;
  }

  /** 按分类获取工具列表。 */
  function listToolsByCategory(category) {
    return listTools().filter((t) => t.category === category);
  }

  /** 获取所有分类（去重）。 */
  function listCategories() {
    const cats = new Set(listTools().map((t) => t.category));
    return [...cats];
  }

  /** 清空注册表（测试/实例重置用）。 */
  function clearRegistry() {
    assertActive();
    if (registry.size === 0) return;
    registry.clear();
    notify({ type: 'clear' });
  }

  // ── 可用性：唯一口径 ─────────────────────────────────────────────────────

  /**
   * 计算某个工具当前是否可用，并给出**机器可读的原因**。
   *
   * 判断顺序（上游不通过就不再看下游，保证 reason 指向真正的原因）：
   *   1. tools.enabled 全局开关
   *   2. 所属 Skill 是否生效（loaded + enabled + available）
   *   3. requires 声明的能力是否可用
   *   4. 分类开关
   *   5. 单工具 overrides
   *   6. requiresVision / requiresSearch 等运行期依赖
   *   7. Skill 提供的 tool.guard 附加否决（可选）
   *
   * @param {string} toolId
   * @param {object} context {
   *   skills,          SkillManager 实例（可选；没有则使用实例默认 Skill 源）
   *   toolsCfg,        config.tools
   *   visionEnabled,   boolean
   *   searchEnabled,   boolean
   *   runtimeContext,  传给 Skill available/guard 的上下文
   *   strictGuards,    true时守卫异常/异步结果视为不可确认并拒绝；原调用方默认语义不变
   * }
   * @returns {{id: string, enabled: boolean, code: string|null, reason: string, skillId: string|null}}
   */
  function getToolAvailability(toolId, context = {}) {
    const def = registry.get(String(toolId));
    if (!def) {
      return { id: String(toolId), enabled: false, code: SKILL_ERROR.NOT_FOUND, reason: '工具未注册', skillId: null };
    }
    const ctx = context && typeof context === 'object' ? context : {};
    // 只使用本次调用上下文或本 Registry 构造时显式绑定的扩展管理器；
    // 未绑定（或显式 null）时目录按无扩展语义工作，绝不静默借用其他应用实例。
    const skills = ctx.skills !== undefined
      ? ctx.skills
      : (opts.skills !== undefined ? opts.skills : null);
    const toolsCfg = ctx.toolsCfg && typeof ctx.toolsCfg === 'object' ? ctx.toolsCfg : {};
    const visionEnabled = ctx.visionEnabled === undefined ? true : ctx.visionEnabled === true;
    const searchEnabled = ctx.searchEnabled === undefined ? true : ctx.searchEnabled === true;
    const runtimeContext = ctx.runtimeContext && typeof ctx.runtimeContext === 'object' ? ctx.runtimeContext : {};

    const deny = (code, reason) => ({ id: def.id, enabled: false, code, reason, skillId: def.skillId ?? null });

    // 1) 全局开关
    if (toolsCfg.enabled === false) {
      return deny('tools-disabled', '工具总开关已关闭');
    }

    // 2) 所属 Skill 是否生效
    if (def.skillId && skills) {
      const st = skills.isActive(def.skillId, runtimeContext);
      if (!st.active) {
        return deny(st.code || SKILL_ERROR.DISABLED, `${skillLabel(skills, def.skillId)}：${st.reason}`);
      }
    }

    // 3) 声明的能力
    const requires = Array.isArray(def.requires) ? def.requires : [];
    if (requires.length && skills) {
      for (const cap of requires) {
        const ex = skills.explainCapability(cap, runtimeContext);
        if (!ex.available) {
          return deny(SKILL_ERROR.CAPABILITY_MISSING, `缺少能力 ${cap}：${ex.reason}`);
        }
      }
    }

    // 4) 分类开关
    if (toolsCfg.categories?.[def.category] === false) {
      return deny('category-disabled', `分类「${def.category}」已关闭`);
    }

    // 5) 单工具开关
    const override = toolsCfg.overrides?.[def.id];
    const enabled = override === undefined ? (def.defaultEnabled !== false) : override !== false;
    if (!enabled) {
      return deny('tool-disabled', '该工具已被单独关闭');
    }

    // 5.5) 跨会话发送：send_to 是社交敏感工具，受独立开关管辖（默认关）。
    // 在可用性层拦（而不是只靠描述提示）—— 关闭时模型连工具都看不见。
    if (def.id === 'send_to' && toolsCfg.crossChatSend !== true) {
      return deny('tool-disabled', '跨会话发送未开启（设置 → 工具与技能）');
    }

    // 6) 运行期依赖：本地能力门控只读取本 Registry 显式绑定的配置端口。
    // 缺省或端口不完整时失败关闭，绝不静默读取进程配置或初始化宿主存储。
    if (def.localCapability) {
      let gatewayEnabled = false;
      let configSnapshot = null;
      try {
        gatewayEnabled = configProvider?.app?.read?.('localCapability.enabled', false) === true;
        if (gatewayEnabled) {
          configSnapshot = typeof configProvider?.app?.snapshot === 'function'
            ? configProvider.app.snapshot()
            : null;
        }
      } catch {
        gatewayEnabled = false;
        configSnapshot = null;
      }
      if (!gatewayEnabled
        || !configSnapshot
        || !canUseLocalCapability(configSnapshot, runtimeContext, def.localCapability)) {
        return deny('local-capability-denied', '本地只读能力未开启或当前私聊无权限');
      }
    }
    // 6b) 工具自带的运行期可用性（例如 AVTool 总开关 / Owner 私聊）。
    // 只对显式声明 available 的工具生效；异常按不可用处理，不放开。
    if (typeof def.available === 'function') {
      try {
        const availability = def.available(runtimeContext);
        if (availability === false) return deny('runtime-disabled', '该工具当前不可用');
        // Narrow structured availability contract: dynamic tools (e.g. MCP) can
        // surface the same machine-readable reason code used by execution policy.
        if (availability && typeof availability === 'object'
          && (availability.ok === false || availability.available === false || availability.enabled === false)) {
          return deny(String(availability.code || 'runtime-disabled'), String(availability.reason || '该工具当前不可用'));
        }
      } catch {
        return deny('runtime-disabled', '该工具当前不可用');
      }
    }
    if (def.requiresVision && !visionEnabled) {
      return deny('no-vision', '当前模型不支持图片输入');
    }
    if (def.requiresSearch && !searchEnabled) {
      return deny('no-search', '联网搜索已关闭');
    }

    // 7) Skill 附加否决（tool.guard）
    if (skills) {
      for (const { fn, skillId } of skills.getToolGuards(runtimeContext)) {
        try {
          const r = fn({ toolId: def.id, tool: def, context: runtimeContext });
          if (ctx.strictGuards && r && typeof r.then === 'function') {
            r.catch?.(() => {});
            return deny('skill-guard-unknown', '命令路径不能确认异步工具守卫');
          }
          if (r === false) return deny('skill-guard', `${skillLabel(skills, skillId)}：运行时否决`);
          if (r && typeof r === 'object' && r.ok === false) {
            return deny('skill-guard', String(r.reason || `${skillLabel(skills, skillId)}：运行时否决`));
          }
        } catch {
          if (ctx.strictGuards) return deny('skill-guard-error', '工具守卫检查未完成');
          /* Existing Agent callers retain their original failure semantics. */
        }
      }
    }

    return { id: def.id, enabled: true, code: null, reason: '', skillId: def.skillId ?? null };
  }

  /** 列出当前可用的工具定义。 */
  function listAvailableTools(context = {}) {
    return listTools().filter((t) => getToolAvailability(t.id, context).enabled);
  }

  /** 批量可用性（UI 一次拿全，避免 N 次 IPC/HTTP）。 */
  function availabilityOf(context = {}) {
    return listTools().map((t) => getToolAvailability(t.id, context));
  }

  /** 兼容旧调用：给一个只有 toolsCfg 的调用方算"传统可用性"（不含 Skill 层）。 */
  function isToolEnabledLegacy(def, toolsCfg = {}) {
    return getToolAvailability(def?.id, { toolsCfg }).enabled;
  }

  function onChanged(listener) {
    if (typeof listener !== 'function') throw new TypeError('onChanged 需要监听函数');
    if (disposed) return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  /** 释放实例资源：解除监听并清空定义；释放后写操作明确失败。 */
  function dispose() {
    if (disposed) return;
    disposed = true;
    listeners.clear();
    if (registry.size) {
      registry.clear();
      epoch += 1;
    }
  }

  const api = {
    registerTool,
    unregisterTool,
    unregisterToolsBySkill,
    getTool,
    listTools,
    getToolRegistrySnapshot,
    listToolsByCategory,
    listCategories,
    clearRegistry,
    isTrustedToolDefinition,
    isBuiltinToolDefinition,
    getToolAvailability,
    listAvailableTools,
    availabilityOf,
    isToolEnabledLegacy,
    onChanged,
    // 兼容 E 会话 registry-port 的等价命名（不新增第二套实现）。
    register: registerTool,
    unregister: unregisterTool,
    get: getTool,
    list: listTools,
    subscribeChanged: onChanged,
    getEpoch: () => epoch,
    dispose,
    get disposed() { return disposed; },
    get epoch() { return epoch; }
  };
  // 兼容能力导航/外部注入通过 snapshot() 读取同一快照。
  api.snapshot = getToolRegistrySnapshot;
  Object.defineProperty(api, 'size', { enumerable: true, get: () => registry.size });
  return Object.freeze(api);
}

function skillLabel(skills, skillId) {
  const st = skills?.status?.(skillId);
  return st?.name || skillId;
}

// ── 分类元数据（设置页展示用） ──
export const CATEGORY_META = TOOL_CATEGORY_META;

/** skillErrorText 转出，便于 UI/调用方不额外 import errors.js。 */
export { skillErrorText };
