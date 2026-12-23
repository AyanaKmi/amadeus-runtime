// Prompt Runtime 错误：稳定错误码 + 不含敏感正文的结构化细节。
// 来源类型：公开独立实现（Batch 7-B / Phase 03）。
export const PROMPT_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'PROMPT_INVALID_INPUT',
  LAYER_INVALID: 'PROMPT_LAYER_INVALID',
  LAYER_TRUST_REQUIRED: 'PROMPT_LAYER_TRUST_REQUIRED',
  SESSION_INVALID: 'PROMPT_SESSION_INVALID',
  SESSION_MISMATCH: 'PROMPT_SESSION_MISMATCH',
  HISTORY_INVALID: 'PROMPT_HISTORY_INVALID',
  TOOL_INVALID: 'PROMPT_TOOL_INVALID',
  BUDGET_EXHAUSTED: 'PROMPT_BUDGET_EXHAUSTED',
  ABORTED: 'PROMPT_ABORTED'
});

export class PromptRuntimeError extends Error {
  /**
   * @param {string} code   PROMPT_ERROR_CODES 中的稳定码
   * @param {string} message 不含 Prompt 正文 / 路径 / 凭据的说明
   * @param {object} [details] 无敏感值的结构化细节
   */
  constructor(code, message, details) {
    super(message);
    this.name = 'PromptRuntimeError';
    this.code = code;
    if (details && typeof details === 'object') this.details = Object.freeze({ ...details });
    if (Error.captureStackTrace) Error.captureStackTrace(this, PromptRuntimeError);
  }
}

export function promptError(code, message, details) {
  return new PromptRuntimeError(code, message, details);
}

/** 统一取消检查；不把 signal.reason（可能含调用方数据）拼进错误消息。 */
export function throwIfAborted(signal) {
  if (signal && signal.aborted === true) {
    throw promptError(PROMPT_ERROR_CODES.ABORTED, 'prompt assembly aborted');
  }
}
