// Model Gateway request validation / canonicalization.
//
// The canonical form is intentionally provider-neutral:
//   { providerId?, model, messages, tools, toolChoice?, maxOutputTokens?, temperature?, signal?, metadata?, baseUrl? }
// Tool definitions are reduced to { name, description?, parameters } so caller-side
// handlers or permission metadata can never be forwarded to a provider or logged.
import { ModelError, CONTROL } from './errors.js';

export const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MESSAGE_ROLES = Object.freeze(['system', 'user', 'assistant', 'tool']);
const MAX_MESSAGES = 1000;
const MAX_TOOLS = 128;
const MAX_TOOL_CALLS = 128;
const MAX_CONTENT_CHARS = 1000000;
const MAX_DESCRIPTION_CHARS = 4000;
const MAX_ARGUMENT_DEPTH = 32;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isSignalLike(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function'
    && 'aborted' in value;
}

export function isProviderId(value) {
  return typeof value === 'string' && PROVIDER_ID_RE.test(value);
}

export function isToolName(value) {
  return typeof value === 'string' && TOOL_NAME_RE.test(value);
}

function invalid(field, providerId = null) {
  throw new ModelError('INVALID_REQUEST', { field, providerId });
}

/** Deep-clone a JSON-only value (rejects cycles, functions, non-finite numbers, non-plain objects). */
export function cloneJsonValue(value, field, depth = 0, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) invalid(field);
    return value;
  }
  if (type !== 'object') invalid(field);
  if (depth > MAX_ARGUMENT_DEPTH) invalid(field);
  if (seen.has(value)) invalid(field);
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    if (value.length > 1000) invalid(field);
    out = value.map(item => cloneJsonValue(item, field, depth + 1, seen));
  } else {
    if (!isPlainObject(value)) invalid(field);
    const keys = Object.keys(value);
    if (keys.length > 256) invalid(field);
    out = {};
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') invalid(field);
      out[key] = cloneJsonValue(value[key], field, depth + 1, seen);
    }
  }
  seen.delete(value);
  return out;
}

function normalizeTool(tool, index, providerId) {
  const field = `tools[${index}]`;
  if (!isPlainObject(tool)) invalid(field, providerId);
  let definition = tool;
  if (tool.type === 'function') {
    if (!isPlainObject(tool.function)) invalid(`${field}.function`, providerId);
    definition = tool.function;
  } else if (tool.type !== undefined) {
    invalid(`${field}.type`, providerId);
  }
  if (!isToolName(definition.name)) invalid(`${field}.name`, providerId);
  const out = { name: definition.name };
  if (definition.description !== undefined && definition.description !== null) {
    if (typeof definition.description !== 'string' || definition.description.length > MAX_DESCRIPTION_CHARS) {
      invalid(`${field}.description`, providerId);
    }
    out.description = definition.description;
  }
  if (definition.parameters === undefined || definition.parameters === null) {
    out.parameters = { type: 'object', properties: {} };
  } else {
    if (!isPlainObject(definition.parameters)) invalid(`${field}.parameters`, providerId);
    out.parameters = cloneJsonValue(definition.parameters, `${field}.parameters`);
  }
  return out;
}

function normalizeToolCall(call, field, providerId) {
  if (!isPlainObject(call)) invalid(field, providerId);
  if (typeof call.id !== 'string' || !call.id.trim() || call.id.length > 128 || CONTROL.test(call.id)) {
    invalid(`${field}.id`, providerId);
  }
  if (!isToolName(call.name)) invalid(`${field}.name`, providerId);
  if (!isPlainObject(call.arguments)) invalid(`${field}.arguments`, providerId);
  return {
    id: call.id,
    name: call.name,
    arguments: cloneJsonValue(call.arguments, `${field}.arguments`)
  };
}

function normalizeMessage(message, index, providerId) {
  const field = `messages[${index}]`;
  if (!isPlainObject(message)) invalid(field, providerId);
  if (!MESSAGE_ROLES.includes(message.role)) invalid(`${field}.role`, providerId);
  if (typeof message.content !== 'string' || message.content.length > MAX_CONTENT_CHARS) {
    invalid(`${field}.content`, providerId);
  }
  // Message content (unlike ids/names) may contain newlines and other text; never log it.
  const out = { role: message.role, content: message.content };
  if (message.name !== undefined && message.name !== null) {
    if (typeof message.name !== 'string' || !TOOL_NAME_RE.test(message.name)) {
      invalid(`${field}.name`, providerId);
    }
    out.name = message.name;
  }
  if (message.role === 'assistant') {
    if (message.toolCallId !== undefined && message.toolCallId !== null) invalid(`${field}.toolCallId`, providerId);
    if (message.toolCalls !== undefined && message.toolCalls !== null) {
      if (!Array.isArray(message.toolCalls) || message.toolCalls.length > MAX_TOOL_CALLS) {
        invalid(`${field}.toolCalls`, providerId);
      }
      out.toolCalls = message.toolCalls.map((call, callIndex) =>
        normalizeToolCall(call, `${field}.toolCalls[${callIndex}]`, providerId));
    }
  } else if (message.role === 'tool') {
    if (message.toolCalls !== undefined && message.toolCalls !== null) invalid(`${field}.toolCalls`, providerId);
    if (typeof message.toolCallId !== 'string' || !message.toolCallId.trim()
      || message.toolCallId.length > 128 || CONTROL.test(message.toolCallId)) {
      invalid(`${field}.toolCallId`, providerId);
    }
    out.toolCallId = message.toolCallId;
  } else {
    if (message.toolCalls !== undefined && message.toolCalls !== null) invalid(`${field}.toolCalls`, providerId);
    if (message.toolCallId !== undefined && message.toolCallId !== null) invalid(`${field}.toolCallId`, providerId);
  }
  return out;
}

function normalizeToolChoice(raw, tools, providerId) {
  if (raw === undefined || raw === null) return undefined;
  let choice;
  if (raw === 'auto' || raw === 'none' || raw === 'required') {
    choice = raw;
  } else if (isPlainObject(raw)) {
    let name = null;
    if (raw.type === 'function' && isPlainObject(raw.function) && typeof raw.function.name === 'string') {
      name = raw.function.name;
    } else if (raw.type === undefined && typeof raw.name === 'string') {
      name = raw.name;
    }
    if (!isToolName(name)) invalid('toolChoice', providerId);
    choice = { name };
  } else {
    invalid('toolChoice', providerId);
  }
  if (choice === 'required' || typeof choice === 'object') {
    if (tools.length === 0) invalid('toolChoice', providerId);
    if (typeof choice === 'object' && !tools.some(tool => tool.name === choice.name)) {
      invalid('toolChoice', providerId);
    }
  }
  return choice;
}

/**
 * Validate and canonicalize a ModelRequest.
 * @param {any} request
 * @param {{ providerId?: string|null }} [context]
 */
export function normalizeModelRequest(request, context = {}) {
  const contextProviderId = isProviderId(context.providerId) ? context.providerId : null;
  if (!isPlainObject(request)) invalid('request', contextProviderId);

  let providerId;
  if (request.providerId !== undefined && request.providerId !== null) {
    if (!isProviderId(request.providerId)) invalid('providerId', contextProviderId);
    providerId = request.providerId;
  }
  const errorProviderId = providerId ?? contextProviderId;

  if (typeof request.model !== 'string') invalid('model', errorProviderId);
  const model = request.model.trim();
  if (!model || model.length > 160 || CONTROL.test(model)) invalid('model', errorProviderId);

  if (!Array.isArray(request.messages) || request.messages.length === 0 || request.messages.length > MAX_MESSAGES) {
    invalid('messages', errorProviderId);
  }
  const messages = request.messages.map((message, index) => normalizeMessage(message, index, errorProviderId));

  let tools = [];
  if (request.tools !== undefined && request.tools !== null) {
    if (!Array.isArray(request.tools) || request.tools.length > MAX_TOOLS) invalid('tools', errorProviderId);
    tools = request.tools.map((tool, index) => normalizeTool(tool, index, errorProviderId));
    const names = new Set();
    for (const tool of tools) {
      if (names.has(tool.name)) invalid('tools', errorProviderId); // duplicate exposed tool name
      names.add(tool.name);
    }
  }

  const toolChoice = normalizeToolChoice(request.toolChoice, tools, errorProviderId);

  let maxOutputTokens;
  if (request.maxOutputTokens !== undefined && request.maxOutputTokens !== null) {
    if (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0 || request.maxOutputTokens > 1000000) {
      invalid('maxOutputTokens', errorProviderId);
    }
    maxOutputTokens = request.maxOutputTokens;
  }

  let temperature;
  if (request.temperature !== undefined && request.temperature !== null) {
    if (typeof request.temperature !== 'number' || !Number.isFinite(request.temperature)
      || request.temperature < 0 || request.temperature > 2) {
      invalid('temperature', errorProviderId);
    }
    temperature = request.temperature;
  }

  let signal;
  if (request.signal !== undefined && request.signal !== null) {
    if (!isSignalLike(request.signal)) invalid('signal', errorProviderId);
    signal = request.signal;
  }

  let metadata;
  if (request.metadata !== undefined && request.metadata !== null) {
    if (!isPlainObject(request.metadata)) invalid('metadata', errorProviderId);
    metadata = request.metadata; // opaque to the gateway; never serialized to HTTP or logs
  }

  let baseUrl;
  if (request.baseUrl !== undefined && request.baseUrl !== null) {
    if (typeof request.baseUrl !== 'string') invalid('baseUrl', errorProviderId);
    const text = request.baseUrl.trim();
    if (!text || text.length > 2048 || CONTROL.test(text)) invalid('baseUrl', errorProviderId);
    baseUrl = text;
  }

  return {
    ...(providerId !== undefined ? { providerId } : {}),
    model,
    messages,
    tools,
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {})
  };
}

export { hasOwn };
