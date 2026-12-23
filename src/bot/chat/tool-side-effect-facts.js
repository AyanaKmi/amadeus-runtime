// 运行内工具副作用阻断事实账本（纯模块）。
// 作用域由调用方显式提供（Run/Session 对象或稳定键），不再依赖 session.messages
// 数组身份；数组替换、重试重置不会丢事实。旧入口仍可按 messages 数组作为过渡作用域。
import {
  TOOL_RETRY_EFFECT,
  isRetrySafeEffect,
  normalizeToolPolicyResolver,
  toolPolicyRetryEffect
} from './tool-policy-core.js';

function isObjectKey(value) {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function toolNameOf(target) {
  if (target && typeof target === 'object') return String(target.id ?? target.name ?? '');
  return String(target ?? '');
}

export function createToolSideEffectFacts({ resolvePolicy, fallbackResolver } = {}) {
  let objectFacts = new WeakMap();
  let disposed = false;
  const primitiveFacts = new Map();
  const resolve = normalizeToolPolicyResolver(
    resolvePolicy,
    typeof fallbackResolver === 'function' ? fallbackResolver : () => null
  );

  function bucketFor(scope, create = false) {
    if (isObjectKey(scope)) {
      let entries = objectFacts.get(scope);
      if (!entries && create) {
        entries = [];
        objectFacts.set(scope, entries);
      }
      return entries ?? null;
    }
    const key = String(scope ?? '');
    let entries = primitiveFacts.get(key);
    if (!entries && create) {
      entries = [];
      primitiveFacts.set(key, entries);
    }
    return entries ?? null;
  }

  function resolveEffect(target, resolveFn = null) {
    let policy = null;
    try { policy = (resolveFn ?? resolve)(target); } catch { policy = null; }
    return toolPolicyRetryEffect(policy);
  }

  function note(scope, target, definition = null, resolveFn = null) {
    if (disposed || scope === undefined || scope === null) return false;
    const name = toolNameOf(target);
    if (!name) return false;
    const resolutionTarget = definition && typeof definition === 'object' ? definition : target;
    const effect = resolveEffect(resolutionTarget, resolveFn);
    if (isRetrySafeEffect(effect)) return false;
    const entries = bucketFor(scope, true);
    if (!entries) return false;
    if (!entries.some((item) => item.name === name)) {
      entries.push(Object.freeze({ name, effect }));
    }
    return true;
  }

  function findRecorded(scope, name) {
    const entries = bucketFor(scope, false) ?? [];
    return entries.find((item) => item.name === name) ?? null;
  }

  function find(scope, messages = [], options = {}) {
    if (disposed) return null;
    const list = Array.isArray(messages) ? messages : [];
    const opts = options && typeof options === 'object' ? options : {};
    const definitionOf = typeof opts.definitionOf === 'function' ? opts.definitionOf : null;
    const resolveFn = typeof opts.resolvePolicy === 'function' ? opts.resolvePolicy : null;
    // 正式 Run/重试路径要求旧记录缺少 retryEffect 时保守阻断，不按当前同名定义重算。
    const conservativeLegacy = opts.conservativeLegacy === true;
    for (const entry of list) {
      const call = entry?.toolCall;
      if (!call || !call.name) continue;
      const name = String(call.name);
      // 运行内已登记的执行时阻断事实优先于消息记录与当前定义。
      const recorded = findRecorded(scope, name);
      if (recorded) return { name, effect: recorded.effect, isError: call.isError === true };
      // 消息记录携带执行时策略事实时直接采用：只读/可重复写跳过，其余阻断；
      // 后续同名定义重新注册或反转策略都不得改写历史调用语义。
      const recordedRetryEffect = call.retryEffect;
      if (recordedRetryEffect !== undefined
        && toolPolicyRetryEffect({ retryEffect: recordedRetryEffect }) === recordedRetryEffect) {
        if (isRetrySafeEffect(recordedRetryEffect)) continue;
        return { name, effect: recordedRetryEffect, isError: call.isError === true };
      }
      if (conservativeLegacy) {
        return { name, effect: TOOL_RETRY_EFFECT.UNCERTAIN, isError: call.isError === true };
      }
      let target = name;
      if (definitionOf) {
        try {
          const def = definitionOf(name);
          if (def && typeof def === 'object' && String(def.id ?? '') === name) target = def;
        } catch { /* fall back to ID lookup */ }
      }
      const effect = resolveEffect(target, resolveFn);
      if (isRetrySafeEffect(effect)) continue;
      return { name, effect, isError: call.isError === true };
    }
    const entries = bucketFor(scope, false) ?? [];
    if (entries.length) {
      const first = entries[0];
      return { name: first.name, effect: first.effect, isError: true };
    }
    return null;
  }

  function clear(scope) {
    if (isObjectKey(scope)) objectFacts.delete(scope);
    else primitiveFacts.delete(String(scope ?? ''));
  }

  function dispose() {
    primitiveFacts.clear();
    objectFacts = new WeakMap();
    disposed = true;
  }

  return Object.freeze({
    note,
    find,
    findRecorded,
    clear,
    dispose,
    get disposed() { return disposed; }
  });
}
