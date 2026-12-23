// 工具批次执行（S6）宿主绑定层：正式 Run 通过 ToolRuntime / Run Snapshot 注入显式 resolver。
// 调度/容量/超时/取消/去重/结果装配的唯一实现位于纯核心 tool-executor.js；
// 本文件不查询任何进程默认 Registry：缺省 resolver 一律保守失败关闭，
// 并保留既有导出与会话级副作用阻断事实。独立执行核心见 createToolExecutor。
import {
  TOOL_RETRY_EFFECT,
  normalizeToolPolicyResolver,
  policyTargetOf
} from './tool-policy-core.js';
import { createToolSideEffectFacts } from './tool-side-effect-facts.js';
import {
  DEFAULT_EXECUTION,
  planToolBatch as planToolBatchCore,
  executeToolBatch as executeToolBatchCore,
  createToolExecutionState,
  clampToolResult,
  createToolExecutor,
  toolEffect as toolEffectCore,
  toolSideEffect as toolSideEffectCore,
  toolAllowsAutomaticRetry as toolAllowsAutomaticRetryCore
} from './tool-executor.js';

export {
  DEFAULT_EXECUTION,
  createToolExecutionState,
  clampToolResult,
  createToolExecutor
};

function resolverBinding(resolvePolicy) {
  const scope = resolvePolicy && typeof resolvePolicy === 'object'
    && typeof resolvePolicy.resolve === 'function'
    ? resolvePolicy.scope
    : undefined;
  return { resolver: normalizeToolPolicyResolver(resolvePolicy), scope };
}

export function toolEffect(target, resolvePolicy) {
  return toolEffectCore(policyTargetOf(target), normalizeToolPolicyResolver(resolvePolicy));
}

// ── 副作用分类（会话级自动重试安全边界）──
// 与调度/缓存分类独立：retryEffect 决定模型请求失败、整轮重试时能否安全重复执行。
//   · read：只读查询事实；附带仅限运行内临时状态、可复用派生缓存或观测/审计日志；
//   · repeatable：只修改本轮临时状态、整轮重放结果一致（仅 tool_load / finish）；
//   · non-idempotent：创建/追加、动态目标覆盖/删除或读取附带持久写入；
//   · external：发送/交付/外部动作，或查询时可能触发外部交付；
//   · uncertain：未登记/未声明工具，结果与副作用未知。
// 只有 read / repeatable 允许自动整轮重试。手动重试保持独立语义（见 retrySession）。
export const TOOL_SIDE_EFFECT = Object.freeze({
  READ: TOOL_RETRY_EFFECT.READ,
  REPEATABLE: TOOL_RETRY_EFFECT.REPEATABLE,
  NON_IDEMPOTENT: TOOL_RETRY_EFFECT.NON_IDEMPOTENT,
  EXTERNAL: TOOL_RETRY_EFFECT.EXTERNAL,
  UNCERTAIN: TOOL_RETRY_EFFECT.UNCERTAIN
});

export function toolSideEffect(target, resolvePolicy) {
  return toolSideEffectCore(policyTargetOf(target), normalizeToolPolicyResolver(resolvePolicy));
}

/** 自动整轮重试是否允许重复执行该工具（只读/可重复写允许；非幂等、外部与未知阻断）。 */
export function toolAllowsAutomaticRetry(target, resolvePolicy) {
  return toolAllowsAutomaticRetryCore(policyTargetOf(target), normalizeToolPolicyResolver(resolvePolicy));
}

// 运行内最小事实标记：由 createToolSideEffectFacts 保存“本轮已尝试执行的阻断工具及
// 执行时副作用分类”。作用域可由 options.scope 或 resolvePolicy.scope 显式提供；
// 未提供时以 messages 数组作为兼容过渡作用域。不写入 session.messages、不改变持久化；
// 即使后续同一 ID 被重新注册为只读，也不能据此放宽已发生的阻断事实。
const blockingToolFacts = createToolSideEffectFacts({
  resolvePolicy: normalizeToolPolicyResolver()
});
const NO_MESSAGES_SCOPE = Object.freeze({});

function optionObject(options) {
  return options && typeof options === 'object' ? options : {};
}

function effectiveBinding(opts, resolvePolicy) {
  return resolverBinding(opts.resolvePolicy !== undefined ? opts.resolvePolicy : resolvePolicy);
}

function explicitScopeOf(opts, binding) {
  if (Object.prototype.hasOwnProperty.call(opts, 'scope') && opts.scope !== undefined && opts.scope !== null) {
    return opts.scope;
  }
  if (binding.scope !== undefined && binding.scope !== null) return binding.scope;
  return undefined;
}

function noteDefinitionOf(opts) {
  return opts.definition && typeof opts.definition === 'object' ? opts.definition : null;
}

/** 在执行不可自动重放的工具前登记运行内阻断事实（只读/可重复写不登记）。 */
export function noteBlockingToolAttempt(messages, name, resolvePolicy, options = {}) {
  const opts = optionObject(options);
  const binding = effectiveBinding(opts, resolvePolicy);
  const explicitScope = explicitScopeOf(opts, binding);
  const scope = explicitScope !== undefined ? explicitScope : (Array.isArray(messages) ? messages : null);
  if (scope === null) return;
  const target = policyTargetOf(name);
  if (target === '') return;
  blockingToolFacts.note(scope, target, noteDefinitionOf(opts), binding.resolver);
}

/**
 * 从会话已有工具执行记录（session.messages 的 toolCall 项）与运行内阻断事实中找出会阻断自动重试的副作用。
 * 无论记录是成功还是失败都阻断：工具可能在返回失败前已提交副作用，结果不确定时按最保守处理。
 * @returns {null | { name: string, effect: string, isError: boolean }}
 */
export function findBlockingToolSideEffect(messages, resolvePolicy, options = {}) {
  const opts = optionObject(options);
  const binding = effectiveBinding(opts, resolvePolicy);
  const explicitScope = explicitScopeOf(opts, binding);
  const scope = explicitScope !== undefined
    ? explicitScope
    : (Array.isArray(messages) ? messages : NO_MESSAGES_SCOPE);
  const list = Array.isArray(messages) ? messages : [];
  let definitionOf = typeof opts.definitionOf === 'function' ? opts.definitionOf : null;
  if (!definitionOf) {
    const def = noteDefinitionOf(opts);
    if (def) {
      const defId = String(def.id ?? def.name ?? '');
      definitionOf = (id) => (defId && id === defId ? def : null);
    }
  }
  // 执行时事实（retryEffect / 运行内登记）由 facts 统一判定；正式重试路径传
  // conservativeLegacy，旧记录缺少 retryEffect 时保守阻断，绝不回退全局 Registry。
  return blockingToolFacts.find(scope, list, {
    ...(definitionOf ? { definitionOf } : {}),
    ...(opts.conservativeLegacy === true ? { conservativeLegacy: true } : {}),
    resolvePolicy: binding.resolver
  });
}

/**
 * 规划一批工具调用：是否需要串行、哪些调用可去重。
 * hooksPresent=true（有 Skill 钩子）时强制串行，钩子的顺序与否决语义保持旧行为。
 * resolvePolicy 必须由调用方显式提供；缺省按保守策略串行且不去重。
 */
export function planToolBatch(calls, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  return planToolBatchCore(calls, {
    ...opts,
    resolvePolicy: normalizeToolPolicyResolver(opts.resolvePolicy)
  });
}

/**
 * 执行一批工具调用。run(call, index, { signal }) 返回工具结果；第三参为可选的局部取消信号。
 * options.state 为 Run 局部实际执行容量（不传时内部新建）。
 * options.resolvePolicy 由调用方显式提供；缺省按保守策略执行；每条结果 effect 来自该调用策略。
 * 返回与 calls 等长的数组：{ index, name, effect, deduped, started, notStarted, timedOut, cancelled, error?, value, execMs }。
 */
export function executeToolBatch(calls, run, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  return executeToolBatchCore(calls, run, {
    ...opts,
    resolvePolicy: normalizeToolPolicyResolver(opts.resolvePolicy)
  });
}
