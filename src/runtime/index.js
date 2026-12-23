// Runtime 公共契约入口：Config / Path / Credential / Trace / Logger / Context。
// 来源类型：公开独立实现（见各文件头部；不依赖私有仓库、真实模型/QQ/外部服务）。
export { createConfigPort, RUNTIME_CONFIG_DEFAULTS, RUNTIME_CONFIG_ENV, ConfigPortError } from './config-port.js';
export { createPathPort, PathPortError } from './path-port.js';
export { createCredentialPort, CredentialError } from './credential-port.js';
export { createTracePort, TracePortError, normalizeRunStatus } from './trace-port.js';
export { createLoggerPort } from './logger-port.js';
export { createRuntimeContext, RuntimeContextError, runIdentityOf, runStateOf } from './context.js';
export { runContextOf, createInvocationContext } from './context-identity.js';

// Model Gateway (Batch 6-B).
export {
  createModelGateway,
  createProviderRegistry,
  createMockProvider,
  createOpenAICompatibleProvider,
  ModelError,
  MODEL_ERROR_CODES,
  normalizeModelRequest,
  normalizeUsage,
  normalizeToolCalls,
  normalizeModelResponse,
  normalizeBaseUrl,
  chatCompletionsUrl
} from './gateway/index.js';

// Session / Run lifecycle (Batch 7-A).
export {
  createSessionManager,
  SessionError,
  SESSION_RUN_STATUSES,
  SESSION_RUN_TERMINAL_STATUSES,
  SESSION_RUN_TRACE_STATUS,
  HISTORY_ROLES as SESSION_HISTORY_ROLES,
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  DEFAULT_MAX_HISTORY_MESSAGES as SESSION_DEFAULT_MAX_HISTORY_MESSAGES
} from './session/index.js';

// Tool Runtime and synthetic example tools (Batch 8-A).
export {
  createToolRegistry,
  TOOL_NAME_RE,
  createToolPolicy,
  createApprovalPort,
  normalizeApprovalDecision,
  TOOL_POLICY_DECISION,
  TOOL_SIDE_EFFECT,
  TOOL_SIDE_EFFECTS,
  DEFAULT_TOOL_SIDE_EFFECT,
  createToolExecutor,
  createToolCache,
  ToolError,
  isToolError,
  TOOL_ERROR_CODE,
  validateArguments,
  parseToolArguments,
  createExampleToolset,
  registerExampleTools,
  DEFAULT_EXAMPLE_DOCUMENTS
} from './tools/index.js';

// Prompt Runtime (Batch 7-B).
export {
  createPromptAssembler,
  assemblePrompt,
  buildModelRequest,
  sanitizeModelTools,
  PROMPT_RUNTIME_VERSION,
  PromptRuntimeError,
  PROMPT_ERROR_CODES,
  PROMPT_LAYER_SLOTS,
  PROMPT_SOURCES,
  PROMPT_TRUST_LEVELS,
  resolvePromptLayerId,
  slotOfLayerId,
  normalizeHistory as normalizePromptHistory,
  buildHistoryUnits,
  trimHistoryToMax,
  DEFAULT_MAX_CHARS,
  MAX_CHARS_CAP
} from './prompt/index.js';
