// Prompt Runtime 装配器：
//   Session/显式历史 + L1–L5 层 + 模型可见工具 → AssembledPrompt / Gateway 兼容请求。
// 复用 src/bot/prompt 的层定义、层组合、最终消息哈希与内容哈希；
// 不读取工具 handler、不读配置/磁盘、不调用模型、不持久化完整 Prompt。
import { promptLayersText } from '../../bot/prompt/assemble/layers.js';
import { finalMessagesHash } from '../../bot/prompt/postprocess/pipeline.js';
import { profileContentHash } from '../../bot/prompt/resolve/hash.js';
import { PROMPT_ERROR_CODES, promptError, throwIfAborted } from './errors.js';
import { cloneJsonSafe } from './json-safe.js';
import {
  PROMPT_LAYER_SLOTS,
  NEUTRAL_DEFAULT_LAYER_TEXT,
  NEUTRAL_DYNAMIC_BOUNDARY_TEXT,
  normalizeLayerInputs,
  resolveLayerSegments,
  composeRuntimeLayer,
  resolvePromptLayerId
} from './layers.js';
import {
  HISTORY_ROLES,
  TOOL_NAME_RE,
  CONTROL_RE,
  MAX_TOOL_CALL_ID_CHARS,
  normalizeHistory,
  trimHistoryToMax,
  buildHistoryUnits
} from './history.js';
import {
  DEFAULT_MAX_CHARS,
  DEFAULT_BUDGET_POLICY,
  resolveMaxChars,
  resolveMaxHistoryMessages,
  resolveBudgetPolicy,
  estimateMessagesChars,
  estimateToolsChars
} from './budget.js';

export const PROMPT_RUNTIME_VERSION = 'prompt-runtime/1';

export const MAX_TOOLS = 128;
export const MAX_TOOL_DESCRIPTION_CHARS = 4000;
export const MAX_TOOL_PARAMETERS_CHARS = 200000;
export const MAX_METADATA_CHARS = 8192;
export const MAX_MODEL_CHARS = 160;
export const MAX_PROVIDER_ID_CHARS = 64;
export const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_REQUEST_MESSAGES = 1000;
export const MAX_MESSAGE_CONTENT_CHARS = 1000000;

const ASSEMBLER_OPTION_KEYS = new Set([
  'defaults', 'maxChars', 'maxHistoryMessages', 'now', 'budgetPolicy',
  'includeDefaults', 'allowTools', 'denyTools', 'model', 'providerId'
]);
const DEFAULTS_KEY_SET = new Set([
  'layers', 'maxChars', 'maxHistoryMessages', 'budgetPolicy',
  'includeDefaults', 'allowTools', 'denyTools', 'model', 'providerId'
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function invalidInput(message) {
  return promptError(PROMPT_ERROR_CODES.INVALID_INPUT, message);
}

function readClock(now) {
  try {
    const value = now();
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

function resolveBoolean(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw invalidInput(`${label} must be a boolean`);
  return value;
}

function resolveOptionalString(value, maxChars, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalidInput(`${label} must be a string`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars || CONTROL_RE.test(trimmed)) throw invalidInput(`${label} is invalid`);
  return trimmed;
}

function resolveProviderId(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !PROVIDER_ID_RE.test(value)) throw invalidInput('providerId is invalid');
  return value;
}

function isSignalLike(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function'
    && 'aborted' in value;
}

function normalizeToolNameList(value, label) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > 200) throw invalidInput(`${label} must be an array of tool names`);
  const out = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !TOOL_NAME_RE.test(item)) {
      throw invalidInput(`${label} contains an invalid tool name`);
    }
    out.add(item);
  }
  return out;
}

function cloneArguments(args, invalid) {
  if (!isPlainObject(args)) throw invalid('tool call arguments must be an object');
  let cloned;
  try {
    cloned = cloneJsonSafe(args);
  } catch {
    throw invalid('tool call arguments are not JSON-safe');
  }
  let text;
  try {
    text = JSON.stringify(cloned);
  } catch {
    throw invalid('tool call arguments are not serializable');
  }
  if (typeof text !== 'string' || text.length > 100000) throw invalid('tool call arguments are too large');
  return cloned;
}

/**
 * 只保留模型可见的工具字段（name/description/parameters），
 * 顶层 handler / 业务 metadata / 权限声明一律不进入请求。
 * 过滤模型不可见或调用方 allow/deny 排除的定义。
 */
export function sanitizeModelTools(tools, { allowTools = null, denyTools = null } = {}) {
  if (tools === undefined || tools === null) {
    return { tools: [], stats: { input: 0, exposed: 0, filtered: 0 } };
  }
  if (!Array.isArray(tools)) {
    throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'tools must be an array of model-visible definitions');
  }
  if (tools.length > MAX_TOOLS) {
    throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'too many tool definitions');
  }
  const names = new Set();
  const output = [];
  let filtered = 0;
  for (let index = 0; index < tools.length; index++) {
    const definition = tools[index];
    if (!isPlainObject(definition)) {
      throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'tool definition must be an object', { index });
    }
    if (typeof definition.name !== 'string' || !TOOL_NAME_RE.test(definition.name)) {
      throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'tool definition has an invalid name', { index });
    }
    if (names.has(definition.name)) {
      throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'duplicate tool name', { index });
    }
    names.add(definition.name);
    const excluded = definition.modelVisible === false
      || definition.expose === false
      || definition.visible === false
      || definition.allowed === false
      || definition.hidden === true;
    if (excluded || (denyTools && denyTools.has(definition.name)) || (allowTools && !allowTools.has(definition.name))) {
      filtered += 1;
      continue;
    }
    const description = definition.description === undefined ? '' : definition.description;
    if (typeof description !== 'string' || description.length > MAX_TOOL_DESCRIPTION_CHARS) {
      throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'tool definition has an invalid description', { index });
    }
    const parameters = definition.parameters === undefined ? { type: 'object', properties: {} } : definition.parameters;
    if (!isPlainObject(parameters)) {
      throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'tool definition parameters must be an object', { index });
    }
    let clonedParameters;
    try {
      clonedParameters = cloneJsonSafe(parameters);
    } catch {
      throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'tool definition parameters are not JSON-safe', { index });
    }
    let parametersText;
    try {
      parametersText = JSON.stringify(clonedParameters);
    } catch {
      throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'tool definition parameters are not serializable', { index });
    }
    if (typeof parametersText !== 'string' || parametersText.length > MAX_TOOL_PARAMETERS_CHARS) {
      throw promptError(PROMPT_ERROR_CODES.TOOL_INVALID, 'tool definition parameters are too large', { index });
    }
    output.push({ name: definition.name, description, parameters: clonedParameters });
  }
  return { tools: output, stats: { input: tools.length, exposed: output.length, filtered } };
}

function verifySessionIdentity(session, sessionId) {
  if (session === null || typeof session !== 'object') return false;
  const actual = session.id ?? session.sessionId;
  if (actual === undefined || actual === null) return false;
  if (String(actual) !== sessionId) {
    throw promptError(PROMPT_ERROR_CODES.SESSION_MISMATCH, 'session identity does not match sessionId');
  }
  return true;
}

function readHistorySource({ session, history, sessionId, maxHistoryMessages }) {
  if (history !== undefined) {
    const identityVerified = session !== undefined && session !== null && sessionId !== undefined
      ? verifySessionIdentity(session, sessionId)
      : null;
    return { source: 'explicit', raw: history, allowLeadingOrphan: false, identityVerified, fetched: false };
  }
  if (session !== undefined && session !== null) {
    if (typeof session !== 'object') {
      throw promptError(PROMPT_ERROR_CODES.SESSION_INVALID, 'session must be an object');
    }
    if (typeof session.getHistory !== 'function') {
      throw promptError(PROMPT_ERROR_CODES.SESSION_INVALID, 'session.getHistory is required');
    }
    const identityVerified = sessionId !== undefined ? verifySessionIdentity(session, sessionId) : null;
    if (maxHistoryMessages === 0) {
      return { source: 'session', raw: [], allowLeadingOrphan: true, identityVerified, fetched: false };
    }
    let raw;
    try {
      raw = session.getHistory({ limit: maxHistoryMessages });
    } catch {
      throw promptError(PROMPT_ERROR_CODES.SESSION_INVALID, 'session.getHistory failed');
    }
    if (raw && typeof raw.then === 'function') {
      throw promptError(PROMPT_ERROR_CODES.SESSION_INVALID, 'session.getHistory must be synchronous');
    }
    if (!Array.isArray(raw)) {
      throw promptError(PROMPT_ERROR_CODES.SESSION_INVALID, 'session.getHistory must return an array');
    }
    return { source: 'session', raw, allowLeadingOrphan: true, identityVerified, fetched: true };
  }
  return { source: 'none', raw: [], allowLeadingOrphan: false, identityVerified: null, fetched: false };
}

function cloneHistoryMessage(message) {
  const out = { role: message.role, content: message.content };
  if (message.name !== undefined) out.name = message.name;
  if (message.role === 'assistant' && Array.isArray(message.toolCalls)) {
    out.toolCalls = message.toolCalls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: cloneArguments(call.arguments, (msg) => promptError(PROMPT_ERROR_CODES.HISTORY_INVALID, msg))
    }));
  }
  if (message.role === 'tool') out.toolCallId = message.toolCallId;
  return out;
}

/** 校验并清理外部传入的 assembled.messages（只保留 Gateway 契约字段）。 */
function sanitizeRequestMessages(messages) {
  if (!Array.isArray(messages)) throw invalidInput('assembled.messages must be an array');
  if (messages.length === 0) throw invalidInput('assembled.messages must not be empty');
  if (messages.length > MAX_REQUEST_MESSAGES) throw invalidInput('assembled.messages is too large');
  return messages.map((message, index) => {
    if (!isPlainObject(message)) throw invalidInput('assembled message must be an object');
    if (!HISTORY_ROLES.includes(message.role)) throw invalidInput('assembled message has an invalid role');
    if (typeof message.content !== 'string') throw invalidInput('assembled message content must be a string');
    if (message.content.length > MAX_MESSAGE_CONTENT_CHARS) throw invalidInput('assembled message content is too long');
    const out = { role: message.role, content: message.content };
    if (message.name !== undefined) {
      if (typeof message.name !== 'string' || !TOOL_NAME_RE.test(message.name)) {
        throw invalidInput('assembled message has an invalid name');
      }
      out.name = message.name;
    }
    if (message.role === 'assistant' && message.toolCalls !== undefined && message.toolCalls !== null) {
      if (!Array.isArray(message.toolCalls) || message.toolCalls.length > 64) {
        throw invalidInput('assembled assistant toolCalls is invalid');
      }
      out.toolCalls = message.toolCalls.map((call) => {
        if (!isPlainObject(call)) throw invalidInput('assembled tool call must be an object');
        if (typeof call.id !== 'string' || !call.id.trim()
          || call.id.length > MAX_TOOL_CALL_ID_CHARS || CONTROL_RE.test(call.id)) {
          throw invalidInput('assembled tool call has an invalid id');
        }
        if (typeof call.name !== 'string' || !TOOL_NAME_RE.test(call.name)) {
          throw invalidInput('assembled tool call has an invalid name');
        }
        return {
          id: call.id,
          name: call.name,
          arguments: cloneArguments(call.arguments === undefined ? {} : call.arguments, (msg) => invalidInput(msg))
        };
      });
    }
    if (message.role === 'tool') {
      if (typeof message.toolCallId !== 'string' || !message.toolCallId.trim()
        || message.toolCallId.length > MAX_TOOL_CALL_ID_CHARS || CONTROL_RE.test(message.toolCallId)) {
        throw invalidInput('assembled tool message requires toolCallId');
      }
      out.toolCallId = message.toolCallId;
    }
    return out;
  });
}

function sanitizeToolChoice(toolChoice, tools) {
  if (toolChoice === undefined || toolChoice === null) return undefined;
  let choice;
  if (toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required') {
    choice = toolChoice;
  } else if (isPlainObject(toolChoice)) {
    let name = null;
    if (toolChoice.type === 'function' && isPlainObject(toolChoice.function)
      && typeof toolChoice.function.name === 'string') {
      name = toolChoice.function.name;
    } else if (toolChoice.type === undefined && typeof toolChoice.name === 'string') {
      name = toolChoice.name;
    }
    if (!name || !TOOL_NAME_RE.test(name)) throw invalidInput('toolChoice is invalid');
    choice = { name };
  } else {
    throw invalidInput('toolChoice must be auto, none, required or a tool reference');
  }
  if (choice === 'required' || typeof choice === 'object') {
    if (!tools.length) throw invalidInput('toolChoice requires exposed tools');
    if (typeof choice === 'object' && !tools.some((tool) => tool.name === choice.name)) {
      throw invalidInput('toolChoice references a tool that is not exposed');
    }
  }
  return choice;
}

function sanitizeRequestOptions(options) {
  if (options === undefined || options === null) return {};
  if (!isPlainObject(options)) throw invalidInput('options must be an object');
  const out = {};
  for (const [key, value] of Object.entries(options)) {
    if (key === 'maxOutputTokens') {
      if (!Number.isSafeInteger(value) || value <= 0 || value > 1000000) throw invalidInput('maxOutputTokens is invalid');
      out.maxOutputTokens = value;
    } else if (key === 'temperature') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2) throw invalidInput('temperature is invalid');
      out.temperature = value;
    } else if (key === 'signal') {
      if (!isSignalLike(value)) throw invalidInput('signal is invalid');
      throwIfAborted(value);
      out.signal = value;
    } else if (key === 'metadata') {
      if (!isPlainObject(value)) throw invalidInput('metadata must be an object');
      let cloned;
      try {
        cloned = cloneJsonSafe(value);
      } catch {
        throw invalidInput('metadata is not JSON-safe');
      }
      let text;
      try {
        text = JSON.stringify(cloned);
      } catch {
        throw invalidInput('metadata is not serializable');
      }
      if (typeof text !== 'string' || text.length > MAX_METADATA_CHARS) throw invalidInput('metadata is too large');
      out.metadata = cloned;
    } else if (key === 'baseUrl') {
      if (typeof value !== 'string') throw invalidInput('baseUrl is invalid');
      const text = value.trim();
      if (!text || text.length > 2048 || CONTROL_RE.test(text)) throw invalidInput('baseUrl is invalid');
      out.baseUrl = text;
    } else {
      throw invalidInput('unsupported request option');
    }
  }
  return out;
}

function groupByLayer(entries) {
  const grouped = new Map();
  for (const entry of entries) {
    const list = grouped.get(entry.id);
    if (list) list.push(entry);
    else grouped.set(entry.id, [entry]);
  }
  return grouped;
}

/**
 * @param {{ defaults?: object, maxChars?: number, maxHistoryMessages?: number, now?: () => number }} [options]
 */
export function createPromptAssembler(options = {}) {
  if (!isPlainObject(options)) throw invalidInput('assembler options must be an object');
  for (const key of Object.keys(options)) {
    if (!ASSEMBLER_OPTION_KEYS.has(key)) throw invalidInput('unknown assembler option');
  }
  const defaults = options.defaults === undefined || options.defaults === null ? {} : options.defaults;
  if (!isPlainObject(defaults)) throw invalidInput('defaults must be an object');

  const directDefaultLayers = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (DEFAULTS_KEY_SET.has(key)) continue;
    if (!resolvePromptLayerId(key)) throw invalidInput('unknown defaults option');
    directDefaultLayers[key] = value;
  }
  const defaultLayerEntries = [
    ...normalizeLayerInputs(defaults.layers, { defaultSource: 'default', label: 'defaults.layers' }),
    ...normalizeLayerInputs(directDefaultLayers, { defaultSource: 'default', label: 'defaults' })
  ];
  const defaultsByLayer = groupByLayer(defaultLayerEntries);

  let now = Date.now;
  if (options.now !== undefined) {
    if (typeof options.now !== 'function') throw invalidInput('now must be a function');
    now = options.now;
  }

  const config = Object.freeze({
    maxChars: resolveMaxChars(options.maxChars ?? defaults.maxChars, DEFAULT_MAX_CHARS),
    maxHistoryMessages: resolveMaxHistoryMessages(options.maxHistoryMessages ?? defaults.maxHistoryMessages, 20),
    budgetPolicy: resolveBudgetPolicy(options.budgetPolicy ?? defaults.budgetPolicy, DEFAULT_BUDGET_POLICY),
    includeDefaults: resolveBoolean(options.includeDefaults ?? defaults.includeDefaults, true, 'includeDefaults'),
    allowTools: normalizeToolNameList(options.allowTools ?? defaults.allowTools, 'allowTools'),
    denyTools: normalizeToolNameList(options.denyTools ?? defaults.denyTools, 'denyTools'),
    model: resolveOptionalString(options.model ?? defaults.model, MAX_MODEL_CHARS, 'model'),
    providerId: resolveProviderId(options.providerId ?? defaults.providerId)
  });

  function assemble(input) {
    const startedAt = readClock(now);
    if (!isPlainObject(input)) throw invalidInput('assemble input must be an object');
    throwIfAborted(input.signal);

    const maxChars = resolveMaxChars(input.maxChars, config.maxChars);
    const maxHistoryMessages = resolveMaxHistoryMessages(input.maxHistoryMessages, config.maxHistoryMessages);
    const budgetPolicy = resolveBudgetPolicy(input.budgetPolicy, config.budgetPolicy);
    const includeDefaults = resolveBoolean(input.includeDefaults, config.includeDefaults, 'includeDefaults');
    const allowTools = input.allowTools !== undefined ? normalizeToolNameList(input.allowTools, 'allowTools') : config.allowTools;
    const denyTools = input.denyTools !== undefined ? normalizeToolNameList(input.denyTools, 'denyTools') : config.denyTools;

    let sessionId = input.sessionId;
    if (sessionId !== undefined) {
      if (typeof sessionId !== 'string' || !sessionId.trim()) throw invalidInput('sessionId must be a non-empty string');
      sessionId = sessionId.trim();
    }

    // 1) 历史：显式 history 优先；否则 session.getHistory({ limit })；不读其他 session 状态。
    const historySource = readHistorySource({
      session: input.session,
      history: input.history,
      sessionId,
      maxHistoryMessages
    });
    const normalizedHistory = normalizeHistory(historySource.raw, {
      allowLeadingOrphanTool: historySource.allowLeadingOrphan
    });
    const limitedHistory = trimHistoryToMax(normalizedHistory.messages, maxHistoryMessages);
    let historyMessages = limitedHistory.messages;
    throwIfAborted(input.signal);

    // 2) L1–L5 层。
    const explicitEntries = normalizeLayerInputs(input.layers, { label: 'layers' });
    const explicitByLayer = groupByLayer(explicitEntries);
    const warnings = [];
    const layersOut = [];
    for (const { id } of PROMPT_LAYER_SLOTS) {
      const explicit = explicitByLayer.get(id) || [];
      const fallback = defaultsByLayer.get(id) || [];
      const builtin = NEUTRAL_DEFAULT_LAYER_TEXT[id] || '';
      const resolved = resolveLayerSegments(id, explicit, fallback, includeDefaults, builtin);
      let segments = resolved.segments;
      if (id === 'dynamic') {
        const visible = segments.filter((segment) => segment.hidden !== true && segment.content.trim().length > 0);
        const needsBoundary = visible.some((segment) => (
          segment.trust !== 'trusted' || (segment.source !== 'runtime' && segment.source !== 'default')
        ));
        if (needsBoundary) {
          segments = [{
            id: 'dynamic.source-boundary',
            content: NEUTRAL_DYNAMIC_BOUNDARY_TEXT,
            source: 'runtime',
            trust: 'trusted',
            hidden: false,
            label: 'source-boundary',
            layer: 'dynamic'
          }, ...segments];
        }
      }
      const layer = composeRuntimeLayer(id, segments, { defaulted: resolved.fallbackUsed });
      for (const warning of resolved.warnings) warnings.push(warning);
      layersOut.push(layer);
    }

    const systemLayers = layersOut.filter((layer) => layer.role === 'system' && !layer.hidden && layer.text);
    const systemText = promptLayersText(systemLayers);
    const dynamicLayer = layersOut.find((layer) => layer.id === 'dynamic');
    let dynamicIncluded = Boolean(dynamicLayer && !dynamicLayer.hidden && dynamicLayer.text);

    // 3) 工具：只消费调用方传入的模型可见定义，并过滤不允许暴露者。
    const sanitizedTools = sanitizeModelTools(input.tools, { allowTools, denyTools });
    let activeTools = sanitizedTools.tools;

    // 4) 字符预算：先裁历史最旧单元，再整层丢弃动态上下文；error 策略仍超限则明确失败。
    const systemChars = systemText.length;
    let historyChars = estimateMessagesChars(historyMessages);
    let dynamicChars = dynamicIncluded ? dynamicLayer.text.length : 0;
    let toolsChars = estimateToolsChars(activeTools);
    let total = systemChars + historyChars + dynamicChars + toolsChars;
    let trimmedForBudgetMessages = 0;
    let trimmedForBudgetUnits = 0;
    let dynamicDroppedForBudget = false;
    let toolsDroppedForBudget = false;
    let budgetExhausted = false;
    let degraded = false;

    if (total > maxChars) {
      const units = buildHistoryUnits(historyMessages).map((unit) => ({
        ...unit,
        chars: estimateMessagesChars(historyMessages.slice(unit.start, unit.end))
      }));
      let unitIndex = 0;
      while (total > maxChars && unitIndex < units.length) {
        const unit = units[unitIndex];
        total -= unit.chars;
        trimmedForBudgetMessages += unit.count;
        trimmedForBudgetUnits += 1;
        unitIndex += 1;
      }
      if (trimmedForBudgetMessages > 0) {
        const start = unitIndex < units.length ? units[unitIndex].start : historyMessages.length;
        historyMessages = historyMessages.slice(start);
        historyChars = estimateMessagesChars(historyMessages);
      }
      if (total > maxChars && dynamicIncluded) {
        total -= dynamicChars;
        dynamicChars = 0;
        dynamicIncluded = false;
        dynamicDroppedForBudget = true;
      }
      if (total > maxChars) {
        degraded = true;
        if (budgetPolicy === 'degrade' && activeTools.length > 0) {
          total -= toolsChars;
          toolsChars = 0;
          activeTools = [];
          toolsDroppedForBudget = true;
        }
        if (total > maxChars) {
          budgetExhausted = true;
          if (budgetPolicy === 'error') {
            throw promptError(
              PROMPT_ERROR_CODES.BUDGET_EXHAUSTED,
              'prompt content exceeds maxChars after trimming optional history/dynamic content',
              {
                maxChars,
                usedChars: total,
                estimated: 'chars',
                trimmedHistoryMessages: trimmedForBudgetMessages,
                dynamicDropped: dynamicDroppedForBudget
              }
            );
          }
        }
      }
    }

    let finalLayers = layersOut;
    if (dynamicDroppedForBudget) {
      finalLayers = layersOut.map((layer) => (
        layer.id === 'dynamic' && layer.hidden !== true
          ? { ...layer, text: '', chars: 0, hidden: true, hiddenReason: 'budget', visibleChars: 0, budgetDropped: true }
          : layer
      ));
      warnings.push({ code: 'PROMPT_DYNAMIC_DROPPED_FOR_BUDGET', layer: 'dynamic' });
    }
    if (toolsDroppedForBudget) warnings.push({ code: 'PROMPT_TOOLS_DROPPED_FOR_BUDGET' });
    if (budgetExhausted) warnings.push({ code: 'PROMPT_BUDGET_EXHAUSTED' });
    if (normalizedHistory.stats.demotedSystemMessages > 0) {
      warnings.push({ code: 'PROMPT_HISTORY_SYSTEM_DEMOTED', count: normalizedHistory.stats.demotedSystemMessages });
    }
    if (normalizedHistory.stats.droppedOrphanToolMessages > 0) {
      warnings.push({ code: 'PROMPT_HISTORY_ORPHAN_TOOL_DROPPED', count: normalizedHistory.stats.droppedOrphanToolMessages });
    }
    if (normalizedHistory.stats.droppedInvalidNameFields > 0) {
      warnings.push({ code: 'PROMPT_HISTORY_NAME_DROPPED', count: normalizedHistory.stats.droppedInvalidNameFields });
    }

    if (systemText.length > MAX_MESSAGE_CONTENT_CHARS
      || (dynamicIncluded && dynamicLayer.text.length > MAX_MESSAGE_CONTENT_CHARS)) {
      throw promptError(PROMPT_ERROR_CODES.BUDGET_EXHAUSTED, 'a prompt message exceeds the gateway content limit', {
        maxChars,
        usedChars: total,
        estimated: 'chars',
        messageLimitChars: MAX_MESSAGE_CONTENT_CHARS
      });
    }

    // 5) 最终消息：system(L1–L4) → 历史 → user(L5 动态数据)。
    const messages = [];
    if (systemText) messages.push({ role: 'system', content: systemText });
    for (const message of historyMessages) messages.push(cloneHistoryMessage(message));
    if (dynamicIncluded) messages.push({ role: 'user', content: dynamicLayer.text });

    const text = promptLayersText(finalLayers);
    const finalHistoryChars = estimateMessagesChars(historyMessages);
    const finalDynamicChars = dynamicIncluded ? dynamicLayer.text.length : 0;
    const finalToolsChars = estimateToolsChars(activeTools);
    const finalTotal = systemChars + finalHistoryChars + finalDynamicChars + finalToolsChars;

    const hashMessages = messages.map((message) => {
      const entry = { role: message.role, content: message.content };
      if (message.name !== undefined) entry.name = message.name;
      if (Array.isArray(message.toolCalls)) entry.tool_calls = message.toolCalls;
      if (message.toolCallId !== undefined) entry.tool_call_id = message.toolCallId;
      return entry;
    });
    const hash = profileContentHash({
      version: PROMPT_RUNTIME_VERSION,
      messages: finalMessagesHash(hashMessages),
      tools: activeTools
    });

    const historyRoles = [...new Set(historyMessages.map((message) => message.role))];
    const layerDiagnostics = finalLayers.map((layer) => ({
      id: layer.id,
      slot: layer.slot,
      enabled: layer.hidden !== true,
      hidden: layer.hidden === true,
      ...(layer.hidden ? { hiddenReason: layer.hiddenReason || 'empty' } : {}),
      chars: layer.chars,
      sources: layer.sources.slice(),
      trust: layer.trust,
      segmentCount: layer.segmentCount,
      visibleSegmentCount: layer.visibleSegmentCount,
      defaulted: layer.defaulted === true,
      ...(layer.budgetDropped === true ? { budgetDropped: true } : {})
    }));

    const diagnostics = {
      version: PROMPT_RUNTIME_VERSION,
      hash,
      estimated: 'chars',
      chars: {
        total: finalTotal,
        system: systemChars,
        history: finalHistoryChars,
        dynamic: finalDynamicChars,
        tools: finalToolsChars,
        maxChars
      },
      budget: {
        policy: budgetPolicy,
        maxChars,
        used: finalTotal,
        remaining: Math.max(0, maxChars - finalTotal),
        estimated: 'chars',
        exhausted: budgetExhausted,
        degraded
      },
      layers: layerDiagnostics,
      enabledLayers: finalLayers.filter((layer) => layer.hidden !== true).map((layer) => layer.slot),
      sourceTypes: [...new Set(finalLayers.flatMap((layer) => layer.sources))],
      history: {
        source: historySource.source,
        fetched: historySource.fetched,
        identityVerified: historySource.identityVerified,
        receivedMessages: normalizedHistory.stats.received,
        normalizedMessages: normalizedHistory.stats.normalized,
        emittedMessages: normalizedHistory.stats.emitted,
        keptMessages: historyMessages.length,
        droppedTotalMessages: normalizedHistory.stats.received - historyMessages.length,
        roles: historyRoles,
        droppedOrphanToolMessages: normalizedHistory.stats.droppedOrphanToolMessages,
        demotedSystemMessages: normalizedHistory.stats.demotedSystemMessages,
        droppedInternalSystemMessages: normalizedHistory.stats.droppedInternalSystemMessages,
        droppedInvalidNameFields: normalizedHistory.stats.droppedInvalidNameFields,
        trimmedByLimitMessages: limitedHistory.droppedMessages,
        trimmedByLimitUnits: limitedHistory.droppedUnits,
        trimmedForBudgetMessages,
        trimmedForBudgetUnits
      },
      tools: {
        input: sanitizedTools.stats.input,
        exposed: activeTools.length,
        filtered: sanitizedTools.stats.filtered,
        droppedForBudget: toolsDroppedForBudget,
        names: activeTools.map((tool) => tool.name)
      },
      trimming: {
        historyMessagesDroppedByLimit: limitedHistory.droppedMessages,
        historyMessagesDroppedForBudget: trimmedForBudgetMessages,
        historyUnitsDroppedForBudget: trimmedForBudgetUnits,
        dynamicDroppedForBudget,
        toolsDroppedForBudget
      },
      warnings,
      durationMs: Math.max(0, Math.round(readClock(now) - startedAt))
    };

    throwIfAborted(input.signal);
    return { messages, text, layers: finalLayers, tools: activeTools, diagnostics };
  }

  function buildRequest(input) {
    if (!isPlainObject(input)) throw invalidInput('buildRequest input must be an object');
    const { assembled, model, providerId, tools, toolChoice, options } = input;
    if (!isPlainObject(assembled)) throw invalidInput('assembled prompt is required');
    const messages = sanitizeRequestMessages(assembled.messages);

    const resolvedModel = resolveOptionalString(model ?? config.model, MAX_MODEL_CHARS, 'model');
    if (!resolvedModel) throw invalidInput('model is required');
    const resolvedProviderId = resolveProviderId(providerId ?? config.providerId);

    let toolSource;
    let toolOptions;
    if (tools !== undefined) {
      toolSource = tools;
      toolOptions = { allowTools: config.allowTools, denyTools: config.denyTools };
    } else {
      toolSource = Array.isArray(assembled.tools) ? assembled.tools : [];
      toolOptions = {};
    }
    const sanitized = sanitizeModelTools(toolSource, toolOptions);
    const requestOptions = sanitizeRequestOptions(options);
    const choice = sanitizeToolChoice(toolChoice, sanitized.tools);

    const request = {};
    if (resolvedProviderId) request.providerId = resolvedProviderId;
    request.model = resolvedModel;
    request.messages = messages;
    if (sanitized.tools.length > 0) request.tools = sanitized.tools;
    if (choice !== undefined) request.toolChoice = choice;
    if (requestOptions.maxOutputTokens !== undefined) request.maxOutputTokens = requestOptions.maxOutputTokens;
    if (requestOptions.temperature !== undefined) request.temperature = requestOptions.temperature;
    if (requestOptions.signal !== undefined) request.signal = requestOptions.signal;
    if (requestOptions.metadata !== undefined) request.metadata = requestOptions.metadata;
    if (requestOptions.baseUrl !== undefined) request.baseUrl = requestOptions.baseUrl;
    return request;
  }

  return Object.freeze({ assemble, buildRequest });
}

/** 便捷函数：assembler.assemble(input)。 */
export function assemblePrompt(input = {}) {
  if (!isPlainObject(input)) throw invalidInput('assemblePrompt input must be an object');
  const assembler = createPromptAssembler({
    defaults: input.defaults,
    maxChars: input.maxChars,
    maxHistoryMessages: input.maxHistoryMessages,
    budgetPolicy: input.budgetPolicy,
    includeDefaults: input.includeDefaults,
    allowTools: input.allowTools,
    denyTools: input.denyTools,
    now: input.now,
    model: input.model,
    providerId: input.providerId
  });
  return assembler.assemble(input);
}

/** 便捷函数：assemble（如未提供 assembled）后 buildRequest。 */
export function buildModelRequest(input = {}) {
  if (!isPlainObject(input)) throw invalidInput('buildModelRequest input must be an object');
  const assembler = createPromptAssembler({
    defaults: input.defaults,
    maxChars: input.maxChars,
    maxHistoryMessages: input.maxHistoryMessages,
    budgetPolicy: input.budgetPolicy,
    includeDefaults: input.includeDefaults,
    allowTools: input.allowTools,
    denyTools: input.denyTools,
    now: input.now,
    model: input.model,
    providerId: input.providerId
  });
  const assembled = input.assembled !== undefined ? input.assembled : assembler.assemble(input);
  return assembler.buildRequest({
    assembled,
    model: input.model,
    providerId: input.providerId,
    tools: input.tools,
    toolChoice: input.toolChoice,
    options: input.options
  });
}
