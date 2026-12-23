// 工具静态执行策略统一解析（MA-12-02-G）。
//
// 静态策略只回答"工具理论上支持哪些执行行为"：
//   effect:      'read' | 'write'（现有调度/缓存失效边界，write 失败关闭）
//   parallel:    是否允许与其他合格调用并发
//   dedupe:      同批同参是否允许合并（必须 parallel）
//   runCache:    同一 Run 内是否允许复用成功结果（必须 effect === 'read'）
//   retryEffect: 'read' | 'repeatable' | 'non-idempotent' | 'external' | 'uncertain'
// 自动重试资格独立于并发/缓存，只由 retryEffect 决定（read/repeatable 允许）。
//
// 权威来源与信任边界：
//   · 可信内置 Definition（tools.js 注册边界标记）上的 `execution` 声明是唯一权威；
//   · Runtime 注入 / Skill / Extension 的同名字段在未显式进入可信边界时一律忽略；
//   · 未声明、未知工具与非法声明回落到保守默认（write/串行/不去重/不缓存/阻断重试）。
//   · 解析器必须显式绑定 Registry / lookup / isTrusted；模块不保留默认 Registry，
//     未绑定任何来源时只返回保守策略。
// 动态资格（配置、Skill、权限、active catalog、loadedTools、参数、Hooks、容量、取消）
// 仍由 Guard / availability / runner 在每次调用时判断，本模块不替代它们。
import {
  TOOL_EXECUTION_EFFECT,
  TOOL_RETRY_EFFECT,
  CONSERVATIVE_TOOL_POLICY,
  validateToolExecutionDeclaration,
  createToolPolicyResolver,
  isRetrySafeEffect,
  policyAllowsAutomaticRetry,
  policyAllowsRunCache,
  deriveToolPolicyCapabilities
} from './tool-policy-core.js';

export {
  TOOL_EXECUTION_EFFECT,
  TOOL_RETRY_EFFECT,
  CONSERVATIVE_TOOL_POLICY,
  validateToolExecutionDeclaration,
  createToolPolicyResolver,
  isRetrySafeEffect,
  policyAllowsAutomaticRetry,
  policyAllowsRunCache,
  deriveToolPolicyCapabilities
};

/**
 * 创建绑定显式 Registry 实例（或显式 lookup/isTrusted）的策略解析器。
 * 不提供进程级默认 Registry；未绑定来源时所有查询保守失败关闭。
 * 信任边界只认该实例签发/登记的定义对象，不共享其它实例的信任 WeakSet。
 */
export function createToolExecutionPolicyResolver(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const registry = opts.registry && typeof opts.registry === 'object' ? opts.registry : null;
  const lookup = typeof opts.lookup === 'function'
    ? opts.lookup
    : (registry && typeof registry.getTool === 'function'
      ? (id) => registry.getTool(id)
      : null);
  const isTrusted = typeof opts.isTrusted === 'function'
    ? opts.isTrusted
    : (registry && typeof registry.isTrustedToolDefinition === 'function'
      ? (def) => registry.isTrustedToolDefinition(def) === true
      : () => false);
  return createToolPolicyResolver(lookup ? { lookup, isTrusted } : { isTrusted });
}
