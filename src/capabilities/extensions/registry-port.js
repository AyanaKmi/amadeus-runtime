// 工具 Registry 显式实例端口。
//
// 本模块不是 Registry：不存储定义、不计算可用性、不复制策略。它只把
// 「实例 Registry 对象」或「既有函数形状注入」适配为 Catalog / Skill / Plugin
// 共用的最小明确端口：
//   register(definition, options) -> storedDefinition | undefined
//   get(id) -> definition | null
//   list() / snapshot()
//   unregister(id, expectedDefinition) -> boolean（带所有权校验）
//   subscribeChanged(listener) / notify(change) / epoch()
//
// 目标接口（A 会话）与当前 tool-registry.js 函数形状都受支持；没有 Registry
// 实例时由调用方显式传入旧函数，避免各能力继续直接碰模块级全局 Map。

function bindMethod(target, names) {
  if (!target || typeof target !== 'object') return null;
  for (const name of names) {
    if (typeof target[name] === 'function') return target[name].bind(target);
  }
  return null;
}

function resolveFromRegistry(registry, names) {
  return bindMethod(registry, names);
}

/**
 * @param {object} options
 * @param {object} [options.registry] 实例 Registry（接受 registerTool/getTool/listTools/unregisterTool/snapshot/onChanged/epoch 等等价命名）
 * @param {Function} [options.registerTool]
 * @param {Function} [options.unregisterTool]
 * @param {Function} [options.getTool]
 * @param {Function} [options.listTools]
 * @param {Function} [options.snapshot]
 * @param {Function} [options.onChanged]
 * @param {Function} [options.notifyChanged]
 */
export function createToolRegistryPort(options = {}) {
  const registry = options.registry && typeof options.registry === 'object' ? options.registry : null;
  const registerToolFn = typeof options.registerTool === 'function'
    ? options.registerTool
    : resolveFromRegistry(registry, ['registerTool', 'register']);
  const unregisterToolFn = typeof options.unregisterTool === 'function'
    ? options.unregisterTool
    : resolveFromRegistry(registry, ['unregisterTool', 'unregister']);
  const getToolFn = typeof options.getTool === 'function'
    ? options.getTool
    : resolveFromRegistry(registry, ['getTool', 'get']);
  const listToolsFn = typeof options.listTools === 'function'
    ? options.listTools
    : resolveFromRegistry(registry, ['listTools', 'list']);
  const snapshotFn = typeof options.snapshot === 'function'
    ? options.snapshot
    : resolveFromRegistry(registry, ['snapshot', 'getSnapshot', 'getToolRegistrySnapshot']);
  const onChangedFn = typeof options.onChanged === 'function'
    ? options.onChanged
    : resolveFromRegistry(registry, ['onChanged', 'subscribe', 'subscribeTools']);
  const notifyChangedFn = typeof options.notifyChanged === 'function'
    ? options.notifyChanged
    : resolveFromRegistry(registry, ['notifyChanged', 'notifyToolsChanged']);
  const epochFn = bindMethod(options, ['getEpoch'])
    ?? resolveFromRegistry(registry, ['getEpoch', 'epoch']);

  if (typeof registerToolFn !== 'function') {
    throw new TypeError('createToolRegistryPort 需要 registry.registerTool 或显式 registerTool 函数');
  }
  if (typeof unregisterToolFn !== 'function') {
    throw new TypeError('createToolRegistryPort 需要 registry.unregisterTool 或显式 unregisterTool 函数');
  }

  const readCurrent = (id) => {
    if (typeof getToolFn !== 'function') return undefined;
    try { return getToolFn(id) ?? null; } catch { return undefined; }
  };

  return {
    source: registry ? 'registry-instance' : (typeof options.registerTool === 'function' ? 'injected-functions' : 'unknown'),
    hasOwnershipLookup: typeof getToolFn === 'function',
    register(definition, registerOptions) {
      return registerToolFn(definition, registerOptions);
    },
    get(id) {
      return readCurrent(id);
    },
    list() {
      try {
        if (typeof listToolsFn === 'function') return listToolsFn() ?? [];
        if (typeof snapshotFn === 'function') {
          const snap = snapshotFn();
          return Array.isArray(snap) ? snap : (Array.isArray(snap?.definitions) ? snap.definitions : []);
        }
      } catch { /* best effort */ }
      return [];
    },
    snapshot() {
      try {
        if (typeof snapshotFn === 'function') return snapshotFn();
        if (typeof listToolsFn === 'function') return listToolsFn() ?? [];
      } catch { /* best effort */ }
      return [];
    },
    unregister(id, expectedDefinition) {
      // 所有权校验：即使注入的 unregisterTool 是旧的单参数函数（测试/旧装配），
      // 只要可读取当前定义就绝不删除外来/新版本定义。
      if (expectedDefinition !== undefined && typeof getToolFn === 'function') {
        const current = readCurrent(id);
        if (current === null || current === undefined) return false;
        if (current !== expectedDefinition) return false;
      }
      let result;
      try {
        result = expectedDefinition === undefined
          ? unregisterToolFn(id)
          : unregisterToolFn(id, expectedDefinition);
      } catch {
        return false;
      }
      if (result === false) return false;
      if (expectedDefinition !== undefined && typeof getToolFn === 'function' && readCurrent(id) === expectedDefinition) {
        return false;
      }
      return true;
    },
    subscribeChanged(listener) {
      if (typeof listener !== 'function') return () => {};
      if (typeof onChangedFn === 'function') {
        try {
          const off = onChangedFn(listener);
          return typeof off === 'function' ? off : () => {};
        } catch { return () => {}; }
      }
      return () => {};
    },
    notify(change) {
      if (typeof notifyChangedFn !== 'function') return;
      try { notifyChangedFn(change); } catch { /* 目录通知失败不影响已提交的注册 */ }
    },
    epoch() {
      if (typeof epochFn === 'function') {
        try { return epochFn(); } catch { return null; }
      }
      if (registry && Number.isFinite(registry.epoch)) return registry.epoch;
      return null;
    }
  };
}

/** 轻量变更订阅器（仅在所属实例内部使用，不是全局 EventBus）。 */
export function createChangeHub() {
  const listeners = new Set();
  let epoch = 0;
  return {
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event) {
      epoch += 1;
      const payload = { ...event, epoch };
      for (const listener of [...listeners]) {
        try { listener(payload); } catch { /* observer must not break commit */ }
      }
      return payload;
    },
    get epoch() { return epoch; },
    get size() { return listeners.size; },
    clear() { listeners.clear(); }
  };
}
