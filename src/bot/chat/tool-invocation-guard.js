// 工具调用守卫：每次工具调用进入领域执行函数之前的公共检查。
//
// 职责（P0.5 / D4）：
//   A. 活动目录：工具必须属于本轮 `currentTurnCatalog`；registry 里存在不算授权。
//   B. 已加载状态：optional 工具必须先经 tool_load 写入本轮 loadedTools。
//   C. 动态可用性：执行前用当前执行上下文再复核一次，不信任 Prompt 阶段的可见性。
//   D. 参数解析与有限修复：严格 JSON → 容忍修复 → 二次编码解一层；语义与 tool-args.js 一致。
//   E. 取消与隐私：执行前检查取消信号与隐私守卫；执行中经 sender.withPolicy 再查。
//
// 不负责：注册工具、构建目录、决定 tier/preload、批次并行与去重、具体业务授权、
// 具体执行、发送消息、修改领域数据。领域执行函数仍然拥有自己的授权与结果语义。
import { noteObservation } from '../../observability/operation-context.js';
import { createInvocationContext } from '../../runtime/context-identity.js';
import { repairToolArgs } from './tool-args.js';
import { GUARD_REASON } from './tool-invocation-reasons.js';
import { tagToolInvocationResult as tagInvocationResult, getToolInvocationFacts } from './tool-invocation-facts.js';

export { getToolInvocationFacts };

/** 守卫拒绝原因码（同时写入 tool.disposition 观测）。 */
export { GUARD_REASON };

function reject(reasonCode, content) {
  noteObservation('tool.disposition', { outcome: 'guard-rejected', reasonCode });
  return { ok: false, reasonCode, content };
}

function catalogNotFoundContent(toolName, loadedTools) {
  // 已加载过、但本轮目录里没有：通常是交付重试把工具表收窄到 send_message/finish，
  // 或执行前该工具被停用。此时说“未知工具”会让模型反复猜名字，直接告知本轮受限。
  const hiddenButLoaded = loadedTools instanceof Set && loadedTools.has(toolName);
  return hiddenButLoaded
    ? `错误：工具 ${toolName} 本轮不在可用目录（已加载，但本轮受限，例如交付重试只允许 send_message/finish）；请勿重复调用，按当前系统提醒直接交付`
    : `错误：未知工具 ${toolName}`;
}

function checkLoadedAndAvailability(def, loadedTools, availabilityResolver) {
  // B / C · 已加载状态与动态可用性。只有 Agent 运行上下文带 loadedTools；
  // 直接命令与隔离测试没有这个集合，保持旧入口语义。
  if (def.tier === 'optional' && loadedTools instanceof Set && !loadedTools.has(def.id)) {
    return {
      reasonCode: GUARD_REASON.NOT_LOADED,
      content: `错误：工具 ${def.id} 尚未加载；请先调用 tool_load("${def.id}")，下一轮再调用它`
    };
  }
  if (loadedTools instanceof Set) {
    // 缺少可用性上下文时失败关闭：不能因为聊天路径忘了注入 resolver 就绕过关闭状态。
    if (typeof availabilityResolver !== 'function') {
      return {
        reasonCode: GUARD_REASON.AVAILABILITY_CHANGED,
        content: `错误：工具 ${def.id} 缺少可用性上下文，无法确认当前授权与开关`
      };
    }
    let status = null;
    try { status = availabilityResolver(def.id, def); } catch { status = null; }
    // core 工具同样复核：Prompt 时可见不代表执行时仍有权限。
    if (!status || typeof status !== 'object' || typeof status.enabled !== 'boolean') {
      return {
        reasonCode: GUARD_REASON.AVAILABILITY_CHANGED,
        content: `错误：工具 ${def.id} 可用性结果无效，已按不可用处理`
      };
    }
    if (status.enabled === false) {
      return {
        reasonCode: GUARD_REASON.AVAILABILITY_CHANGED,
        content: `错误：工具 ${def.id} 当前不可用：${status.reason || status.code}`
      };
    }
  }
  return null;
}

// prepare 与真正进入 handler 之间可能隔着 sender.withPolicy 异步队列；
// 只保留 live 引用供执行前复核，不复制目录/授权快照，也不长期保存。
const preparedLiveInputs = new WeakMap();

/**
 * 执行前检查。返回 `{ ok: true, def, args, argsRepaired }` 或
 * `{ ok: false, reasonCode, content }`；拒绝时不抛错，由调用方组装错误回执。
 *
 * @param {object} input
 * @param {string} input.toolName            模型给出的工具名（id 或显示名）。
 * @param {*} input.rawArguments             function.arguments 原文（字符串或对象）。
 * @param {ReadonlyArray} input.currentTurnCatalog 当前轮活动目录（顺序即模型可见顺序）。
 * @param {Set<string>} [input.loadedTools]  当前轮已加载的 optional 工具；缺失表示非 Agent 调用。
 * @param {(id: string) => object} [input.availabilityResolver] 动态可用性查询。
 * @param {AbortSignal} [input.cancellationSignal] 当前轮取消信号。
 * @param {Function} [input.assertPrivacy]   当前执行上下文的隐私断言。
 */
export function guardToolInvocation({
  toolName,
  rawArguments,
  currentTurnCatalog,
  loadedTools,
  availabilityResolver,
  cancellationSignal,
  assertPrivacy
} = {}) {
  // A · 活动目录：只认本轮目录，不回退全局 registry。
  const catalog = Array.isArray(currentTurnCatalog) ? currentTurnCatalog : [];
  const def = catalog.find((candidate) => candidate && (candidate.id === toolName || candidate.name === toolName));
  if (!def) {
    return reject(GUARD_REASON.NOT_IN_ACTIVE_CATALOG, catalogNotFoundContent(toolName, loadedTools));
  }

  const eligibility = checkLoadedAndAvailability(def, loadedTools, availabilityResolver);
  if (eligibility) return reject(eligibility.reasonCode, eligibility.content);

  // D · 参数解析与有限修复（不引入通用严格 Schema 校验）。
  let args = {};
  let argsRepaired = '';
  const raw = rawArguments ?? '{}';
  try {
    args = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    const fixed = typeof raw === 'string' ? repairToolArgs(raw, def.parameters) : null;
    if (!fixed) {
      return reject(GUARD_REASON.INVALID_ARGUMENTS,
        `错误：工具 ${toolName} 的参数不是合法 JSON：${String(raw).slice(0, 200)}`);
    }
    args = fixed.args;
    argsRepaired = fixed.strategy;
  }
  // 弱模型会把整个 arguments 再编码成一层字符串，也一并解开。
  if (typeof args === 'string') {
    const inner = repairToolArgs(args, def.parameters);
    if (inner) {
      args = inner.args;
      argsRepaired = argsRepaired ? `${argsRepaired}+double-encoded` : 'double-encoded';
    }
  }

  // E · 执行前取消与隐私。顺序与迁移前一致：先解析参数，再查取消/隐私。
  try {
    cancellationSignal?.throwIfAborted();
    assertPrivacy?.();
  } catch (error) {
    return reject(GUARD_REASON.PRE_HANDLER_GUARD, `错误：${error?.message ?? error}`);
  }
  noteObservation('tool.disposition', { outcome: 'guard-passed' });

  const decision = { ok: true, def, args, argsRepaired };
  preparedLiveInputs.set(decision, { toolName, catalog, loadedTools, availabilityResolver });
  return decision;
}

/**
 * 执行时轻量重新确认（prepare 之后、进入 handler 之前）。只读 prepare 时的 live
 * 引用（目录 / loadedTools / 可用性解析器）判断是否仍满足资格，不重新解析参数、
 * 不记额外 guard-passed；拒绝时沿用 Guard 错误结构并记录 guard-rejected。
 *
 * @returns {{ ok: true } | { ok: false, reasonCode: string, content: string }}
 */
export function recheckPreparedToolInvocation(decision, _ctx = {}) {
  if (!decision || decision.ok !== true) return { ok: true };
  const live = preparedLiveInputs.get(decision);
  const def = decision.def;
  if (!live || !def) return { ok: true };
  const catalog = Array.isArray(live.catalog) ? live.catalog : [];
  const present = catalog.some((candidate) => candidate === def
    || (candidate && (candidate.id === def.id || candidate.name === def.name)));
  if (!present) {
    return reject(GUARD_REASON.NOT_IN_ACTIVE_CATALOG, catalogNotFoundContent(live.toolName, live.loadedTools));
  }
  const eligibility = checkLoadedAndAvailability(def, live.loadedTools, live.availabilityResolver);
  if (eligibility) return reject(eligibility.reasonCode, eligibility.content);
  return { ok: true };
}

/**
 * 执行已通过守卫的调用。保持迁移前的执行语义：
 *   · 进入领域函数前再走一次 sender.withPolicy（发送队列内的取消/隐私复核）；
 *   · 执行前失败与执行中失败的返回结构不同：前者不带 args/argsRepaired；
 *   · 成功且有参数修复时补 `args` / `argsRepaired`。
 *
 * @param {object} options
 * @param {object} options.ctx      执行上下文（runSignal / assertPrivacy / sender）。
 * @param {Function} options.invoke 领域执行入口（不得包含守卫逻辑）。
 * @param {object} [options.args]   已解析参数。
 * @param {string} [options.argsRepaired] 修复策略标记。
 * @param {AbortSignal} [options.signal] 本次调用的取消信号（与 ctx.runSignal 组合，不修改 ctx）。
 * @param {Function} [options.recheck] 进入 handler 前的轻量重新确认；返回 { ok:false, reasonCode, content } 时拒绝且不执行。
 */
function combineCancellationSignals(runSignal, callSignal) {
  if (!runSignal) return callSignal ?? null;
  if (!callSignal || callSignal === runSignal) return runSignal;
  return AbortSignal.any([runSignal, callSignal]);
}

function availabilityResolverOf(ctx = {}) {
  // ContextBuilder 产生的统一执行前复核（Run Snapshot + 实时开关/L4/计划排除）优先；
  // 没有它时才直接使用显式 Snapshot/Runtime。不得回落到进程级默认 Registry。
  if (typeof ctx.toolAvailability === 'function') {
    return (id, def) => ctx.toolAvailability(id, def);
  }
  if (typeof ctx.toolSnapshot?.availability === 'function') {
    return (id, def) => ctx.toolSnapshot.availability(def ?? id);
  }
  if (typeof ctx.toolSnapshot?.getToolAvailability === 'function') {
    return (id, def) => ctx.toolSnapshot.getToolAvailability(def ?? id);
  }
  if (typeof ctx.toolRuntime?.availability === 'function') {
    return (id, def) => ctx.toolRuntime.availability(def ?? id);
  }
  if (typeof ctx.toolRuntime?.getToolAvailability === 'function') {
    return (id, def) => ctx.toolRuntime.getToolAvailability(def ?? id);
  }
  return undefined;
}

/**
 * 准备一次工具调用（B02）：只做公共执行前检查并返回 decision，不执行。
 * 缓存命中路径应在 lookup 之前调用；decision 不携带授权快照，执行时仍复核。
 * 兼容：name 可能是 id（英文）或 name（中文显示名）。
 */
export function prepareToolInvocation(defs, ctx = {}, name, argsJson, options = {}) {
  return guardToolInvocation({
    toolName: name,
    rawArguments: argsJson,
    currentTurnCatalog: defs,
    loadedTools: ctx.loadedTools,
    availabilityResolver: availabilityResolverOf(ctx),
    cancellationSignal: options.signal ?? ctx.runSignal,
    assertPrivacy: ctx.assertPrivacy
  });
}

/**
 * 执行已准备的调用：保留拒绝结构、set_reminder 特殊拒绝与交付观测接缝；
 * 进入 handler 前仍经 runGuardedInvocation（sender.withPolicy 取消/隐私复核与实时资格重确认）。
 * observeDelivery 由宿主注入（私有运行接观测；独立公开运行缺省透传，不伪造宿主能力）。
 */
export async function executePreparedTool(ctx = {}, decision, options = {}, observeDelivery = null) {
  if (!decision || !decision.ok) {
    return { content: decision?.content, isError: true, reasonCode: decision?.reasonCode };
  }
  const { def, args, argsRepaired } = decision;
  if (ctx.expressionSubmission && def.id === 'set_reminder') {
    return { content: '错误：本轮专属表达设置只用于当前会话运行，无法授权稍后发送的提醒。', isError: true };
  }
  const observe = typeof observeDelivery === 'function' ? observeDelivery : (_mode, fn) => fn();
  return runGuardedInvocation({
    ctx,
    args,
    argsRepaired,
    signal: options.signal,
    recheck: () => recheckPreparedToolInvocation(decision, ctx),
    // send_message / send_to 的交付观测属于执行接合，不进入通用守卫。
    invoke: (signal) => {
      const invokeCtx = createInvocationContext(ctx, signal);
      // send_message 的第三参是证据准备函数（默认值非空）；其余工具可选接收 { signal }。
      const invokeOptions = def.id === 'send_message' ? undefined : { signal };
      if (def.id === 'send_message' || def.id === 'send_to') {
        const mode = def.id === 'send_message' && ctx.evidenceGate ? 'controlled-research' : 'ordinary';
        return observe(mode, () => def.execute(invokeCtx, args ?? {}, invokeOptions));
      }
      return def.execute(invokeCtx, args ?? {}, invokeOptions);
    }
  });
}

// before-tool / after-tool Skill 钩子由 runner 在调用本入口前执行；本入口不替代 hooks 边界。
export async function executeTool(defs, ctx, name, argsJson, options = {}, observeDelivery = null) {
  // options.prepared 仅省去重复 prepare；executePreparedTool 内仍有执行时复核与 withPolicy。
  const decision = options.prepared ?? prepareToolInvocation(defs, ctx, name, argsJson, options);
  return executePreparedTool(ctx, decision, options, observeDelivery);
}

// 执行事实 WeakMap 位于纯模块 tool-invocation-facts.js，Guard 与缓存共享同一来源。

export async function runGuardedInvocation({
  ctx = {}, invoke, args, argsRepaired, signal: signalOverride, recheck
} = {}) {
  if (typeof invoke !== 'function') throw new Error('runGuardedInvocation 需要注入 invoke');
  const signal = combineCancellationSignals(ctx.runSignal, signalOverride);
  const assertPrivacy = ctx.assertPrivacy;
  let entered = false;
  let recheckRejection = null;
  try {
    const runHandler = () => {
      if (typeof recheck === 'function') {
        const checked = recheck();
        if (checked && checked.ok === false) {
          recheckRejection = { content: checked.content, isError: true, reasonCode: checked.reasonCode };
          return recheckRejection;
        }
      }
      entered = true;
      noteObservation('tool.disposition', { outcome: 'handler-started' });
      return invoke(signal);
    };
    const guardDelivery = (...parameters) => {
      signal?.throwIfAborted();
      return assertPrivacy?.(...parameters);
    };
    const result = await (ctx.sender?.withPolicy && (signal || assertPrivacy)
      ? ctx.sender.withPolicy(guardDelivery, runHandler)
      : runHandler());
    if (recheckRejection) return tagInvocationResult(recheckRejection, false);
    return tagInvocationResult(argsRepaired ? { ...result, args, argsRepaired } : result, true);
  } catch (error) {
    if (!entered) {
      noteObservation('tool.disposition', { outcome: 'guard-rejected', reasonCode: GUARD_REASON.PRE_HANDLER_GUARD });
      return tagInvocationResult(
        { content: `错误：${error?.message ?? error}`, isError: true, reasonCode: GUARD_REASON.PRE_HANDLER_GUARD },
        false
      );
    }
    return tagInvocationResult({ content: `错误：${error?.message ?? error}`, isError: true }, true);
  }
}
