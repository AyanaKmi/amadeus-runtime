// 工具调用执行事实（纯模块）：记录本次调用是否真正进入领域 Handler。
// 只供进程内调用链/缓存/结果失效判断使用，不写入模型可见结果或 Session 持久化字段。
const invocationFacts = new WeakMap();

export function tagToolInvocationResult(result, started) {
  if (result && (typeof result === 'object' || typeof result === 'function')) {
    invocationFacts.set(result, Object.freeze({ started: started === true }));
  }
  return result;
}

export function getToolInvocationFacts(result) {
  if (!result || (typeof result !== 'object' && typeof result !== 'function')) return null;
  return invocationFacts.get(result) ?? null;
}
