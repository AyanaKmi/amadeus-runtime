// 无依赖的 Guard 拒绝原因定义：Guard 与结果缓存失效判断共享同一来源，避免副本漂移。
export const GUARD_REASON = Object.freeze({
  NOT_IN_ACTIVE_CATALOG: 'not-in-active-catalog',
  NOT_LOADED: 'not-loaded',
  AVAILABILITY_CHANGED: 'availability-changed',
  INVALID_ARGUMENTS: 'invalid-arguments',
  PRE_HANDLER_GUARD: 'pre-handler-guard'
});
