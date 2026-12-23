// 字符预算：明确 estimated:'chars'，不冒充真实 token，不做模型分词。
// 只统计模型可见内容的字符量：消息 content / name / toolCallId / toolCalls，
// 以及工具定义 JSON 长度；不统计协议头或内部诊断。
import { PROMPT_ERROR_CODES, promptError } from './errors.js';

export const DEFAULT_MAX_CHARS = 24000;
// 与 Gateway 单条消息内容上限（1,000,000 字符）对齐，避免预算内却过不了 Gateway 校验。
export const MAX_CHARS_CAP = 1000000;
export const BUDGET_POLICIES = Object.freeze(['error', 'degrade']);
export const DEFAULT_BUDGET_POLICY = 'error';

function invalidBudget(message, details) {
  return promptError(PROMPT_ERROR_CODES.INVALID_INPUT, message, details);
}

export function resolveMaxChars(value, fallback = DEFAULT_MAX_CHARS) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_CHARS_CAP) {
    throw invalidBudget('maxChars must be a positive integer within the supported cap');
  }
  return value;
}

export function resolveMaxHistoryMessages(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > 200) {
    throw invalidBudget('maxHistoryMessages must be an integer between 0 and 200');
  }
  return value;
}

export function resolveBudgetPolicy(value, fallback = DEFAULT_BUDGET_POLICY) {
  if (value === undefined || value === null) return fallback;
  if (!BUDGET_POLICIES.includes(value)) throw invalidBudget('budgetPolicy must be error or degrade');
  return value;
}

export function estimateMessageChars(message) {
  if (!message || typeof message !== 'object') return 0;
  let chars = typeof message.content === 'string' ? message.content.length : 0;
  if (typeof message.name === 'string') chars += message.name.length;
  if (typeof message.toolCallId === 'string') chars += message.toolCallId.length;
  if (Array.isArray(message.toolCalls) && message.toolCalls.length) {
    try {
      chars += JSON.stringify(message.toolCalls).length;
    } catch {
      // 已校验过的消息不会走到这里；不可序列化时按 0 计，不抛出。
    }
  }
  return chars;
}

export function estimateMessagesChars(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const message of messages) total += estimateMessageChars(message);
  return total;
}

export function estimateToolsChars(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  try {
    return JSON.stringify(tools).length;
  } catch {
    return 0;
  }
}

export function estimateChars(messages, tools = []) {
  return estimateMessagesChars(messages) + estimateToolsChars(tools);
}
