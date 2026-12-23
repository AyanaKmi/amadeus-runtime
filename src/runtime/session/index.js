// Session / Run 生命周期公共入口（公开独立实现）。
//
// 入口：createSessionManager({ runtime, ... })；Session 内 createRun(options) 调
// runtime.createRun 并返回 RunControl（含实际 Run 根、id/runId、invoke/finish/
// abort/cancel 等）。Run 根、Trace、Invocation 身份全部复用 src/runtime/context.js。
export { createSessionManager } from './manager.js';
export { SessionError } from './errors.js';
export {
  SESSION_RUN_STATUSES,
  SESSION_RUN_TERMINAL_STATUSES,
  SESSION_RUN_TRACE_STATUS
} from './run-control.js';
export {
  HISTORY_ROLES,
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  DEFAULT_MAX_HISTORY_MESSAGES
} from './history.js';
