// 运行内只读工具结果缓存 —— 宿主绑定层：为纯核心 tool-result-cache-core.js
// 正式 Run / ToolRuntime 提供显式 resolver；缺省 resolver 为保守默认（不查询任何 Registry）。
import { normalizeToolPolicyResolver } from './tool-policy-core.js';
import {
  isRunCacheableTool as isRunCacheableToolCore,
  shouldInvalidateToolCacheResult as shouldInvalidateToolCacheResultCore,
  shouldInvalidateToolCacheResultForPolicy,
  toolResultCacheKey,
  cachedToolResultContent,
  createToolResultCache as createToolResultCacheCore
} from './tool-result-cache-core.js';

export { toolResultCacheKey, cachedToolResultContent, shouldInvalidateToolCacheResultForPolicy };

function useDefaultResolver(resolvePolicy) {
  return normalizeToolPolicyResolver(resolvePolicy);
}

export function isRunCacheableTool(name, resolvePolicy) {
  return isRunCacheableToolCore(name, useDefaultResolver(resolvePolicy));
}

export function shouldInvalidateToolCacheResult(name, result, resolvePolicy) {
  return shouldInvalidateToolCacheResultCore(name, result, useDefaultResolver(resolvePolicy));
}

export function createToolResultCache(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  return createToolResultCacheCore({
    ...opts,
    resolvePolicy: useDefaultResolver(opts.resolvePolicy)
  });
}
