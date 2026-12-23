// 生效域失败语义（PROMPT-SCOPES §1.1/§6.5）。
//
// 约定：域缺失、停用、环、存储损坏都必须显式失败；调用方不得把它们
// 降级成「无过滤 / 全量历史」。本模块是纯核心，不 import 任何外部模块。

/** 生效域错误码 → 语义状态。 */
export const ScopeErrorCode = Object.freeze({
  SCOPE_INVALID: 400,
  SCOPE_FORBIDDEN: 403,
  SCOPE_CONFLICT: 409,
  SCOPE_LIMIT: 409,
  SCOPE_NOT_EMPTY: 409,
  SCOPE_MISSING: 409,
  SCOPE_DISABLED: 409,
  SCOPE_CYCLE: 409,
  SCOPE_CORRUPT: 500,
});

/** 读取侧必须按「不读历史」处理的错误码。 */
export const FAIL_CLOSED_CODES = Object.freeze([
  'SCOPE_MISSING',
  'SCOPE_DISABLED',
  'SCOPE_CYCLE',
  'SCOPE_CORRUPT',
]);

export function ScopeError(code, { detail = null, cause = null } = {}) {
  if (!ScopeErrorCode[code]) throw new Error(`unknown scope error code: ${code}`);
  const error = new Error(code);
  error.name = 'ScopeError';
  error.code = code;
  error.status = ScopeErrorCode[code];
  error.detail = detail;
  if (cause) error.cause = cause;
  return error;
}

export function isScopeError(error) {
  return Boolean(error) && error.name === 'ScopeError' && typeof error.code === 'string';
}

/** 该错误是否要求本轮完全不读历史。 */
export function isFailClosed(error) {
  return isScopeError(error) && FAIL_CLOSED_CODES.includes(error.code);
}
