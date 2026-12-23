// 同一轮运行（runAgent 的一次唤醒）内的只读工具结果复用 —— 纯核心，无 QQ 宿主依赖。
//
// 与 tool-executor.js 的"同批去重"互补：那里只管一次模型调用里的同参数调用，
// 这里管同一轮运行里跨多次模型调用的重复调用——模型常见的"刚才查过又想再查一遍"。
//
// 边界（失败关闭）：
//   · 只给只读工具用（策略要求 effect === 'read' 且 runCache === true），写操作永不缓存；
//   · 只缓存成功且是纯文本的结果（媒体结果不缓存）；
//   · key = 工具名 + 规范化参数（对象键排序），参数顺序不同也算同一次调用；
//   · 命中只返回很短的占位结果，不回放原内容，避免同一段内容在上下文里出现两遍。
//
// 失效策略：写工具/未知扩展工具的任意非 Guard 拒绝结果一律保守失效
// （见 shouldInvalidateToolCacheResult）；只读工具与仅改本轮临时状态的
// tool_load / finish 不失效。
//
// 这是运行内缓存，不落盘、不跨运行：新一轮唤醒会新建一份。缺省 resolver 保守；
// 宿主绑定层 tool-result-cache.js 注入全局 Registry 策略解析器。
import { canonicalJson } from '../../kernel/canonical-json.js';
import {
  TOOL_EXECUTION_EFFECT, TOOL_RETRY_EFFECT, policyAllowsRunCache,
  normalizeToolPolicyResolver, resolveToolPolicySafely,
  toolPolicyEffect, toolPolicyRetryEffect
} from './tool-policy-core.js';
import { GUARD_REASON } from './tool-invocation-reasons.js';
import { getToolInvocationFacts } from './tool-invocation-facts.js';

const GUARD_REJECT_REASON_CODES = new Set(Object.values(GUARD_REASON));

function toolIdOf(name) {
  if (name && typeof name === 'object') return String(name.id ?? name.name ?? '');
  return String(name ?? '');
}

/** 是否允许运行内复用。 */
export function isRunCacheableTool(name, resolvePolicy) {
  const policy = resolveToolPolicySafely(resolvePolicy, name);
  return policyAllowsRunCache(policy);
}

/**
 * 纯策略基础的缓存失效规则：只读或可重复写下不失效；其余按执行事实/旧 Guard 兼容判断。
 * write+retryEffect=read 仍按写工具保守失效，不借用自动重试资格放宽缓存失效边界。
 */
export function shouldInvalidateToolCacheResultForPolicy(policy, result) {
  try {
    if (toolPolicyEffect(policy) === TOOL_EXECUTION_EFFECT.READ) return false;
    if (toolPolicyRetryEffect(policy) === TOOL_RETRY_EFFECT.REPEATABLE) return false;
    const facts = getToolInvocationFacts(result);
    if (facts) return facts.started === true;
    const reasonCode = result && typeof result === 'object' ? result.reasonCode : undefined;
    if (typeof reasonCode === 'string' && GUARD_REJECT_REASON_CODES.has(reasonCode)) return false;
    return true;
  } catch {
    return true;
  }
}

/**
 * 工具结果是否应使运行内只读缓存失效。保守失败关闭：
 *   · 只读调度工具与可重复写（tool_load / finish）：不失效；
 *   · 真实调用链中执行前 Guard/资格拒绝（执行事实 started=false）：不失效；
 *   · Handler 已启动（即使返回了与 Guard 相同的 reasonCode）：按副作用保守失效；
 *   · 其余写工具/未知扩展工具：成功、执行中失败、结果缺失、领域 isError 等一律失效。
 * 直接传入纯结果对象（无执行事实）时保留旧 reasonCode 兼容判断。
 */
export function shouldInvalidateToolCacheResult(name, result, resolvePolicy) {
  const policy = resolveToolPolicySafely(resolvePolicy, name);
  return shouldInvalidateToolCacheResultForPolicy(policy, result);
}

export function toolResultCacheKey(name, argsRaw) {
  let args = argsRaw;
  if (typeof argsRaw === 'string') {
    try { args = JSON.parse(argsRaw); } catch { args = argsRaw; }
  }
  return `${toolIdOf(name)}\u0000${canonicalJson(args ?? {})}`;
}

/** 命中时给模型的占位结果：只说"上面已经有了"，不回放内容。 */
export function cachedToolResultContent(name, fromCall) {
  const ordinal = Number(fromCall) || 0;
  const note = ordinal >= 1
    ? `本轮第 ${ordinal} 次工具调用已用完全相同的参数返回过结果，内容见上文；不要重复调用。`
    : '此前已用完全相同参数返回过结果，内容见上文；不要重复调用。';
  return JSON.stringify({
    cached: true,
    tool: toolIdOf(name),
    fromCall: ordinal,
    note
  });
}

export function createToolResultCache({ maxEntries = 64, maxChars = 200000, resolvePolicy } = {}) {
  const normalizedResolver = normalizeToolPolicyResolver(resolvePolicy);
  const policyResolver = (target, options) => resolveToolPolicySafely(normalizedResolver, target, options);
  const entries = new Map();
  let seq = 0;
  let revision = 0;
  return {
    // 可选持有并暴露的策略解析器（独立 executor/调用方可用于资格与失效判断）。
    resolvePolicy: policyResolver,
    get revision() { return revision; },
    lookup(name, argsRaw) {
      return entries.get(toolResultCacheKey(name, argsRaw)) || null;
    },
    remember(name, argsRaw, content, options = {}) {
      const opts = options && typeof options === 'object' ? options : {};
      if (opts.revision != null && opts.revision !== revision) return null;
      if (typeof content !== 'string' || !content) return null;
      if (content.length > maxChars) return null;
      const key = toolResultCacheKey(name, argsRaw);
      const existing = entries.get(key);
      if (existing) return existing;
      seq += 1;
      const callOrdinal = Number(opts.callOrdinal);
      // callOrdinal=0 明确表示运行前预注入（占位不声称是第 N 次工具调用）；未提供时退回缓存序号。
      const fromCall = opts.callOrdinal != null && Number.isFinite(callOrdinal) && callOrdinal >= 0 ? callOrdinal : seq;
      const entry = { n: seq, fromCall, chars: content.length };
      entries.set(key, entry);
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      return entry;
    },
    clear() {
      entries.clear();
      revision += 1;
    },
    get size() { return entries.size; }
  };
}
