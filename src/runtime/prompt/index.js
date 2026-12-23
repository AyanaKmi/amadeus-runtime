// Prompt Runtime 公共入口（Phase 03 / Batch 7-B）。
// 复用 src/bot/prompt/** 的层定义/组合/哈希能力；只消费调用方传入的 Session 历史与模型可见工具定义。
export {
  createPromptAssembler,
  assemblePrompt,
  buildModelRequest,
  sanitizeModelTools,
  PROMPT_RUNTIME_VERSION
} from './assembler.js';

export { PromptRuntimeError, PROMPT_ERROR_CODES } from './errors.js';

export {
  PROMPT_LAYER_SLOTS,
  PROMPT_SOURCES,
  PROMPT_TRUST_LEVELS,
  PROMPT_LAYER_MODES,
  PROMPT_SOURCE_PRIORITY,
  NEUTRAL_DEFAULT_LAYER_TEXT,
  NEUTRAL_DYNAMIC_BOUNDARY_TEXT,
  resolvePromptLayerId,
  slotOfLayerId
} from './layers.js';

export {
  HISTORY_ROLES,
  DEFAULT_MAX_HISTORY_MESSAGES,
  MAX_HISTORY_MESSAGES_CAP,
  HISTORY_SYSTEM_DEMOTION_PREFIX,
  normalizeHistory,
  buildHistoryUnits,
  trimHistoryToMax
} from './history.js';

export {
  DEFAULT_MAX_CHARS,
  MAX_CHARS_CAP,
  BUDGET_POLICIES,
  estimateMessageChars,
  estimateMessagesChars,
  estimateToolsChars,
  estimateChars
} from './budget.js';
