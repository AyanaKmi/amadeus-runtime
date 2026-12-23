// MA-10-A：共享纯消息/工具调用协议模块。
// 无任何 import/依赖，不读取环境/配置/文件，不执行工具、不做授权。

/**
 * @typedef {Object} ToolCall
 * @property {string} id Canonical unique call id within an assistant batch.
 * @property {'function'} type
 * @property {{ name: string, arguments: string }} function
 */

const MAX_CALL_ID_LENGTH = 128;
const MAX_TOOL_NAME_LENGTH = 128;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sanitizeToolName(name) {
  return String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
}

export function normalizeCallId(rawId, index = 0, usedIds = new Set()) {
  let base = '';
  if (typeof rawId === 'string') {
    base = rawId.trim().replace(/[\u0000-\u001f\u007f\s]+/g, '_').slice(0, MAX_CALL_ID_LENGTH);
  }
  if (!base) base = `call_${index}`;
  let id = base;
  let suffix = 1;
  while (usedIds.has(id)) {
    const tail = `_${suffix}`;
    id = `${base.slice(0, Math.max(0, MAX_CALL_ID_LENGTH - tail.length))}${tail}`;
    suffix += 1;
  }
  usedIds.add(id);
  return id;
}

function normalizeArguments(raw) {
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null || typeof raw === 'object') {
    try { return JSON.stringify(raw ?? {}); } catch { return ''; }
  }
  return String(raw);
}

function readToolCallFields(raw) {
  const fn = isRecord(raw) && isRecord(raw.function) ? raw.function : null;
  const rawName = fn && fn.name !== undefined ? fn.name : (isRecord(raw) ? raw.name : undefined);
  const name = typeof rawName === 'string' ? rawName.slice(0, MAX_TOOL_NAME_LENGTH) : '';
  let rawArgs;
  if (fn && fn.arguments !== undefined) rawArgs = fn.arguments;
  else if (fn && fn.args !== undefined) rawArgs = fn.args;
  else if (isRecord(raw) && raw.arguments !== undefined) rawArgs = raw.arguments;
  else if (isRecord(raw) && raw.args !== undefined) rawArgs = raw.args;
  return { name, arguments: normalizeArguments(rawArgs) };
}

export function normalizeProtocolToolCalls(rawCalls, options = {}) {
  if (!Array.isArray(rawCalls)) return [];
  const usedIds = options?.usedIds ?? new Set();
  const startIndex = Number.isInteger(options?.startIndex) ? options.startIndex : 0;
  const skipMalformed = options?.skipMalformed === true;
  const normalized = [];
  for (let i = 0; i < rawCalls.length; i += 1) {
    const raw = rawCalls[i];
    if (skipMalformed && !isRecord(raw)) continue;
    const id = normalizeCallId(isRecord(raw) ? raw.id : undefined, startIndex + i, usedIds);
    const fields = readToolCallFields(raw);
    // 只保留规范化字段，忽略模型提供的其它字段（包括伪造 definition/execution）。
    normalized.push({ id, type: 'function', function: fields });
  }
  return normalized;
}

function cloneToolCall(call) {
  const rawArgs = call?.function?.arguments;
  return {
    id: call?.id ?? '',
    type: 'function',
    function: {
      name: String(call?.function?.name ?? ''),
      arguments: typeof rawArgs === 'string' ? rawArgs : normalizeArguments(rawArgs)
    }
  };
}

export function buildAssistantMessage({ content = null, toolCalls = [] } = {}) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return { role: 'assistant', content };
  }
  return {
    role: 'assistant',
    content,
    tool_calls: toolCalls.map((call) => cloneToolCall(call))
  };
}

export function buildToolResultMessage({ toolCallId, name, content } = {}) {
  return { role: 'tool', tool_call_id: toolCallId, content, name };
}

export function buildToolProtocolMessages(results = [], trailingMessages = []) {
  const list = Array.isArray(results) ? results : [];
  const messages = list.map((result) => buildToolResultMessage({
    toolCallId: result?.tool_call_id ?? result?.toolCallId ?? result?.callId,
    name: result?.name,
    content: result?.content
  }));
  if (Array.isArray(trailingMessages) && trailingMessages.length > 0) {
    messages.push(...trailingMessages);
  }
  return messages;
}
