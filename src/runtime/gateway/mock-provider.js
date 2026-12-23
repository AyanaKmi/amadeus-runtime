// Deterministic Mock Provider for local tests and gateways without a remote model.
//
// It really consumes the normalized ModelRequest:
//   • text responses include the last user message;
//   • tool calls are chosen from request.tools and arguments are derived from the
//     tool's JSON-schema parameters plus the user text;
//   • once tool results are present, the final answer is derived from the actual
//     tool result contents (success/failure and content both affect the answer).
// It never executes tools and never needs credentials.
import { ModelError } from './errors.js';
import {
  cloneJsonValue, isPlainObject, isProviderId, isSignalLike, isToolName, normalizeModelRequest
} from './request.js';
import { normalizeUsage } from './response.js';

const SCENARIOS = new Set([
  'auto', 'text', 'tool-call', 'multi-tool', 'timeout', 'cancel', 'transient',
  'provider-error', 'rate-limit', 'network-error', 'malformed', 'invalid-arguments',
  'invalid-request', 'empty', 'over-budget'
]);
const TRANSIENT_CODES = new Set(['PROVIDER_ERROR', 'RATE_LIMITED', 'NETWORK_ERROR']);
const OVER_BUDGET_USAGE = Object.freeze({
  inputTokens: 1, outputTokens: 1000000, totalTokens: 1000001, source: 'provider'
});
const DEFAULT_TIMEOUT_DELAY_MS = 5000;

function configError(field, providerId = null) {
  throw new ModelError('CONFIG_ERROR', { field, providerId });
}

function invalid(field, providerId) {
  throw new ModelError('INVALID_REQUEST', { providerId, field });
}

function nonNegativeInt(value, field, providerId, max = 600000) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) configError(field, providerId);
  return value;
}

function normalizeMockUsage(raw) {
  if (raw === undefined || raw === null) return { inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' };
  if (!isPlainObject(raw)) return null;
  // Convenience for tests: accept OpenAI-style token names or the gateway projection.
  if ('prompt_tokens' in raw || 'completion_tokens' in raw || 'total_tokens' in raw) {
    const valid = ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(key =>
      raw[key] === undefined || raw[key] === null
      || (Number.isSafeInteger(raw[key]) && raw[key] >= 0));
    if (!valid) return null;
    const inputTokens = Number.isSafeInteger(raw.prompt_tokens) ? raw.prompt_tokens : null;
    const outputTokens = Number.isSafeInteger(raw.completion_tokens) ? raw.completion_tokens : null;
    const totalTokens = Number.isSafeInteger(raw.total_tokens) ? raw.total_tokens : null;
    if (inputTokens === null && outputTokens === null && totalTokens === null) {
      return { inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' };
    }
    return { inputTokens, outputTokens, totalTokens, source: 'provider' };
  }
  const normalized = normalizeUsage(raw);
  return normalized;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractExpression(text) {
  const value = String(text ?? '');
  const match = value.match(/-?\d+(?:\.\d+)?(?:\s*[+\-*/]\s*-?\d+(?:\.\d+)?)+/);
  if (match) return match[0].replace(/\s+/g, ' ').trim();
  return value.trim().slice(0, 200);
}

function generateValue(schema, key, userText) {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const allowed = schema.enum.find(value =>
      value === null || ['string', 'number', 'boolean'].includes(typeof value));
    if (allowed !== undefined) return allowed;
  }
  const type = schema.type;
  if (type === 'integer' || type === 'number') {
    const match = String(userText).match(/-?\d+(?:\.\d+)?/);
    let number = match ? Number(match[0]) : 0;
    if (!Number.isFinite(number)) number = 0;
    if (type === 'integer') number = Math.trunc(number);
    if (typeof schema.minimum === 'number') number = Math.max(schema.minimum, number);
    if (typeof schema.maximum === 'number') number = Math.min(schema.maximum, number);
    return number;
  }
  if (type === 'boolean') return /\b(true|yes|on)\b/i.test(String(userText));
  if (type === 'array') {
    if (isPlainObject(schema.items) && schema.items.type === 'string' && String(userText).trim()) {
      return [String(userText).trim().slice(0, 100)];
    }
    return [];
  }
  if (type === 'object') return {};
  if (/^(expression|expr|formula|math|equation)$/i.test(key)) return extractExpression(userText);
  if (/^(query|q|search|text|input|prompt|message|term|keyword|content|body)$/i.test(key)) {
    return String(userText).trim().slice(0, 300);
  }
  if (typeof schema.default === 'string') return schema.default;
  if (typeof schema.default === 'number' || typeof schema.default === 'boolean') return schema.default;
  const value = String(userText).trim().slice(0, 200);
  return value || 'synthetic';
}

function generateArguments(tool, userText) {
  const schema = isPlainObject(tool.parameters) ? tool.parameters : {};
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter(key => typeof key === 'string')
    : [];
  let keys = required.length > 0 ? required : Object.keys(properties).slice(0, 1);
  keys = [...new Set(keys)];
  const args = {};
  for (const key of keys) {
    const property = isPlainObject(properties[key]) ? properties[key] : {};
    args[key] = generateValue(property, key, userText);
  }
  return args;
}

function toolResultFailed(content) {
  const text = String(content ?? '').trim();
  if (!text) return true;
  if (/^(error|failed|failure)\b/i.test(text)) return true;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.ok === false || parsed.success === false) return true;
      if (typeof parsed.error === 'string' && parsed.error.trim()) return true;
    }
  } catch { /* plain text result */ }
  return /"ok"\s*:\s*false/.test(text);
}

function abortError(providerId) {
  return new ModelError('CANCELLED', { providerId });
}

function throwIfAborted(signal, providerId) {
  if (signal?.aborted) throw abortError(providerId);
}

function abortableDelay(ms, signal, providerId) {
  if (ms === 0) {
    if (signal?.aborted) return Promise.reject(abortError(providerId));
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(providerId));
      return;
    }
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (signal?.removeEventListener) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError(providerId));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (signal?.addEventListener) signal.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function readDirective(metadata, providerId) {
  if (!isPlainObject(metadata) || !('mock' in metadata)) return {};
  const raw = metadata.mock;
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) invalid('metadata.mock', providerId);
  const out = {};
  if (raw.scenario !== undefined && raw.scenario !== null) {
    if (typeof raw.scenario !== 'string' || !SCENARIOS.has(raw.scenario)) {
      invalid('metadata.mock.scenario', providerId);
    }
    out.scenario = raw.scenario;
  }
  if (raw.delayMs !== undefined && raw.delayMs !== null) {
    if (!Number.isSafeInteger(raw.delayMs) || raw.delayMs < 0 || raw.delayMs > 600000) {
      invalid('metadata.mock.delayMs', providerId);
    }
    out.delayMs = raw.delayMs;
  }
  if (raw.toolName !== undefined && raw.toolName !== null) {
    if (!isToolName(raw.toolName)) invalid('metadata.mock.toolName', providerId);
    out.toolName = raw.toolName;
  }
  if (raw.toolNames !== undefined && raw.toolNames !== null) {
    if (!Array.isArray(raw.toolNames) || raw.toolNames.length > 16 || !raw.toolNames.every(isToolName)) {
      invalid('metadata.mock.toolNames', providerId);
    }
    out.toolNames = raw.toolNames;
  }
  if (raw.toolArguments !== undefined && raw.toolArguments !== null) {
    if (!isPlainObject(raw.toolArguments)) invalid('metadata.mock.toolArguments', providerId);
    out.toolArguments = cloneJsonValue(raw.toolArguments, 'metadata.mock.toolArguments');
  }
  return out;
}

function parseToolDirectives(userText, toolMap, providerId) {
  const calls = [];
  const pattern = /\[\[\s*tool\s*:\s*([A-Za-z0-9_-]{1,64})(?:\s+([\s\S]*?))?\]\]/g;
  let match;
  while ((match = pattern.exec(String(userText))) !== null) {
    const [, name, rawArgs] = match;
    const tool = toolMap.get(name);
    if (!tool) continue; // only tools offered in request.tools can be called
    let args;
    if (rawArgs === undefined || !rawArgs.trim()) {
      args = generateArguments(tool, userText);
    } else {
      try {
        const parsed = JSON.parse(rawArgs);
        if (!isPlainObject(parsed)) throw new Error('not-object');
        args = cloneJsonValue(parsed, 'metadata.toolArguments');
      } catch {
        throw new ModelError('MALFORMED_RESPONSE', { providerId });
      }
    }
    calls.push({ tool, args });
  }
  return calls;
}

function mentionedTools(userText, tools) {
  const found = [];
  for (const tool of tools) {
    const pattern = new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(tool.name)}($|[^A-Za-z0-9_-])`, 'i');
    if (pattern.test(userText)) found.push(tool);
  }
  return found;
}

function plainTextFor(request, userText) {
  const summary = String(userText ?? '').trim().replace(/\s+/g, ' ').slice(0, 400);
  if (summary) return `mock(${request.model}): ${summary}`;
  return `mock(${request.model}): (no user text; messages=${request.messages.length})`;
}

function toolResultContent(request) {
  // Tool results belong to the most recent assistant message that issued tool calls.
  // Prompt Runtime appends a visible L5 dynamic-context user message after history,
  // so collection must not require the last message to be a tool message.
  let callIndex = -1;
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index];
    if (message.role === 'assistant' && Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
      callIndex = index;
      break;
    }
  }
  if (callIndex === -1) return null;
  const toolNamesById = new Map();
  for (const call of request.messages[callIndex].toolCalls) toolNamesById.set(call.id, call.name);
  const results = [];
  for (let index = callIndex + 1; index < request.messages.length; index += 1) {
    const message = request.messages[index];
    // A later assistant reply means these tool results were already consumed.
    if (message.role === 'assistant') return null;
    if (message.role === 'tool' && toolNamesById.has(message.toolCallId)) results.push(message);
  }
  if (results.length === 0) return null;
  const pieces = results.map(message => {
    const name = toolNamesById.get(message.toolCallId) ?? message.name ?? 'unknown_tool';
    const failed = toolResultFailed(message.content);
    const summary = String(message.content ?? '').trim().replace(/\s+/g, ' ').slice(0, 160) || '(empty)';
    return `${name}(${message.toolCallId})=${failed ? 'failed' : 'ok'}: ${summary}`;
  });
  return `mock: tool results -> ${pieces.join(' | ')}`;
}

/**
 * @param {{
 *   id?: string, delayMs?: number, scenario?: string|null,
 *   transientFailures?: number, transientCode?: string,
 *   usage?: object, onCall?: Function, toolCallName?: string,
 *   toolCallArguments?: object, capabilities?: { tools?: boolean }
 * }} [options]
 */
export function createMockProvider(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) configError('options');
  const id = options.id ?? 'mock';
  if (!isProviderId(id)) configError('id');
  const supportedTools = options.capabilities && typeof options.capabilities === 'object'
    ? options.capabilities.tools
    : true;
  if (typeof supportedTools !== 'boolean') configError('capabilities.tools', id);
  if (options.capabilities && typeof options.capabilities === 'object' && options.capabilities.streaming === true) {
    configError('capabilities.streaming', id);
  }
  const baseDelayMs = options.delayMs === undefined ? 0 : nonNegativeInt(options.delayMs, 'delayMs', id);
  const defaultScenario = options.scenario ?? null;
  if (defaultScenario !== null && (typeof defaultScenario !== 'string' || !SCENARIOS.has(defaultScenario))) {
    configError('scenario', id);
  }
  const transientFailures = options.transientFailures === undefined
    ? 0
    : nonNegativeInt(options.transientFailures, 'transientFailures', id, 1000);
  const transientCode = options.transientCode ?? 'PROVIDER_ERROR';
  if (!TRANSIENT_CODES.has(transientCode)) configError('transientCode', id);
  let optionsUsage = null;
  if (options.usage !== undefined && options.usage !== null) {
    optionsUsage = normalizeMockUsage(options.usage);
    if (!optionsUsage) configError('usage', id);
    optionsUsage = Object.freeze({ ...optionsUsage });
  }
  if (options.onCall !== undefined && typeof options.onCall !== 'function') configError('onCall', id);
  let toolCallName = null;
  if (options.toolCallName !== undefined && options.toolCallName !== null) {
    if (!isToolName(options.toolCallName)) configError('toolCallName', id);
    toolCallName = options.toolCallName;
  }
  let toolCallArguments = null;
  if (options.toolCallArguments !== undefined && options.toolCallArguments !== null) {
    if (!isPlainObject(options.toolCallArguments)) configError('toolCallArguments', id);
    toolCallArguments = cloneJsonValue(options.toolCallArguments, 'toolCallArguments');
  }

  let sequence = 0;
  let responseSequence = 0;
  let callCounter = 0;
  let transientRemaining = transientFailures;
  let transientOnceUsed = false;

  function usageForResponse() {
    return optionsUsage
      ? { ...optionsUsage }
      : { inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' };
  }

  function makeResponse(request, { content, toolCalls = [], stopReason, usage } = {}) {
    const calls = toolCalls || [];
    return {
      id: `mock-${++responseSequence}`,
      providerId: id,
      model: request.model,
      content,
      toolCalls: calls,
      usage: usage ?? usageForResponse(),
      stopReason: stopReason ?? (calls.length > 0 ? 'tool_calls' : 'stop'),
      mock: true
    };
  }

  function makeToolCalls(callSeq, selection) {
    const base = callCounter + 1;
    callCounter += selection.length;
    return selection.map((entry, index) => ({
      id: `mock-call-${callSeq}-${base + index}`,
      name: entry.tool.name,
      arguments: entry.args
    }));
  }

  function selectionForTool(tool, args) {
    return { tool, args: args ?? {} };
  }

  function selectForcedSingle(request, directive, tools) {
    const toolMap = new Map(tools.map(tool => [tool.name, tool]));
    const forcedName = directive.toolName
      ?? toolCallName
      ?? (request.toolChoice && typeof request.toolChoice === 'object' ? request.toolChoice.name : undefined);
    let tool;
    if (forcedName) {
      tool = toolMap.get(forcedName);
      if (!tool) invalid('tools', id);
    } else {
      if (tools.length === 0) invalid('tools', id);
      tool = tools[0];
    }
    if (directive.toolArguments) {
      return [selectionForTool(tool, cloneJsonValue(directive.toolArguments, 'metadata.mock.toolArguments'))];
    }
    if (toolCallArguments && (!forcedName || forcedName === tool.name)) {
      return [selectionForTool(tool, cloneJsonValue(toolCallArguments, 'toolCallArguments'))];
    }
    return [selectionForTool(tool, generateArguments(tool, lastUserText(request)))];
  }

  function selectForcedMulti(request, directive, tools) {
    if (tools.length === 0) invalid('tools', id);
    const toolMap = new Map(tools.map(tool => [tool.name, tool]));
    let chosen;
    if (directive.toolNames) {
      chosen = directive.toolNames.map(name => toolMap.get(name));
      if (chosen.some(tool => !tool)) invalid('tools', id);
    } else {
      chosen = tools.slice(0, 2);
    }
    if (chosen.length === 0) invalid('tools', id);
    return chosen.map(tool => selectionForTool(tool, generateArguments(tool, lastUserText(request))));
  }

  function lastUserText(request) {
    for (let index = request.messages.length - 1; index >= 0; index -= 1) {
      if (request.messages[index].role === 'user') return request.messages[index].content;
    }
    return '';
  }

  function autoResponse(request, directive) {
    const userText = lastUserText(request);
    const tools = request.tools;
    const fromResults = toolResultContent(request);
    if (fromResults !== null) {
      return makeResponse(request, { content: fromResults, toolCalls: [], stopReason: 'stop' });
    }
    if (request.toolChoice === 'none' || tools.length === 0) {
      return makeResponse(request, { content: plainTextFor(request, userText) });
    }
    const toolMap = new Map(tools.map(tool => [tool.name, tool]));

    const parsedDirectives = parseToolDirectives(userText, toolMap, id);
    if (parsedDirectives.length > 0) {
      const calls = makeToolCalls(sequence, parsedDirectives.map(entry => selectionForTool(entry.tool, entry.args)));
      return makeResponse(request, { content: '', toolCalls: calls, stopReason: 'tool_calls' });
    }
    if (request.toolChoice && typeof request.toolChoice === 'object') {
      const tool = toolMap.get(request.toolChoice.name);
      if (!tool) invalid('toolChoice', id);
      const selection = [selectionForTool(tool, generateArguments(tool, userText))];
      return makeResponse(request, { content: '', toolCalls: makeToolCalls(sequence, selection), stopReason: 'tool_calls' });
    }
    const mentioned = mentionedTools(userText, tools);
    let selection;
    if (mentioned.length > 0) {
      selection = mentioned.map(tool => selectionForTool(tool, generateArguments(tool, userText)));
    } else {
      // Default when tools are offered: call the first exposed tool. toolChoice:'required'
      // behaves the same; callers can force text with toolChoice:'none' or scenario:'text'.
      selection = [selectionForTool(tools[0], generateArguments(tools[0], userText))];
    }
    return makeResponse(request, {
      content: '', toolCalls: makeToolCalls(sequence, selection), stopReason: 'tool_calls'
    });
  }

  async function complete(rawRequest, context = {}) {
    const request = normalizeModelRequest(rawRequest, { providerId: id });
    const ctx = context && typeof context === 'object' ? context : {};
    const signal = ctx.signal ?? request.signal ?? null;
    if (signal !== null && signal !== undefined && !isSignalLike(signal)) {
      invalid('signal', id);
    }
    const directive = readDirective(request.metadata, id);
    let scenario = directive.scenario ?? defaultScenario ?? 'auto';
    const delayMs = directive.delayMs ?? baseDelayMs;

    sequence += 1;
    const callSequence = sequence;
    throwIfAborted(signal, id);
    if (typeof options.onCall === 'function') options.onCall(request, { call: callSequence });
    await abortableDelay(scenario === 'timeout' && delayMs === 0 ? DEFAULT_TIMEOUT_DELAY_MS : delayMs, signal, id);

    if (scenario === 'timeout') throw new ModelError('TIMEOUT', { providerId: id });
    if (scenario === 'cancel') throw abortError(id);
    if (scenario === 'invalid-request') throw new ModelError('INVALID_REQUEST', { providerId: id });

    if (transientRemaining > 0) {
      transientRemaining -= 1;
      if (scenario === 'transient') transientOnceUsed = true;
      throw new ModelError(transientCode, { providerId: id });
    }
    if (scenario === 'transient') {
      if (!transientOnceUsed) {
        transientOnceUsed = true;
        throw new ModelError(transientCode, { providerId: id });
      }
      scenario = 'auto';
    }
    if (scenario === 'provider-error') throw new ModelError('PROVIDER_ERROR', { providerId: id });
    if (scenario === 'rate-limit') throw new ModelError('RATE_LIMITED', { providerId: id });
    if (scenario === 'network-error') throw new ModelError('NETWORK_ERROR', { providerId: id });
    if (scenario === 'malformed' || scenario === 'invalid-arguments') {
      throw new ModelError('MALFORMED_RESPONSE', { providerId: id });
    }
    if (scenario === 'empty') {
      return makeResponse(request, { content: '', toolCalls: [], stopReason: 'stop' });
    }
    if (scenario === 'over-budget') {
      return makeResponse(request, {
        content: plainTextFor(request, lastUserText(request)),
        toolCalls: [],
        stopReason: 'stop',
        usage: { ...OVER_BUDGET_USAGE }
      });
    }
    if (scenario === 'text') {
      return makeResponse(request, { content: plainTextFor(request, lastUserText(request)) });
    }
    if (scenario === 'tool-call') {
      if (request.toolChoice === 'none') {
        const fromResults = toolResultContent(request);
        if (fromResults !== null) {
          return makeResponse(request, { content: fromResults, toolCalls: [], stopReason: 'stop' });
        }
        invalid('toolChoice', id);
      }
      const selection = selectForcedSingle(request, directive, request.tools);
      return makeResponse(request, { content: '', toolCalls: makeToolCalls(callSequence, selection), stopReason: 'tool_calls' });
    }
    if (scenario === 'multi-tool') {
      if (request.toolChoice === 'none') {
        const fromResults = toolResultContent(request);
        if (fromResults !== null) {
          return makeResponse(request, { content: fromResults, toolCalls: [], stopReason: 'stop' });
        }
        invalid('toolChoice', id);
      }
      const selection = selectForcedMulti(request, directive, request.tools);
      return makeResponse(request, { content: '', toolCalls: makeToolCalls(callSequence, selection), stopReason: 'tool_calls' });
    }
    return autoResponse(request, directive);
  }

  const provider = {
    id,
    kind: 'mock',
    capabilities: Object.freeze({ tools: supportedTools, streaming: false }),
    complete
  };
  return Object.freeze(provider);
}

export { generateArguments, toolResultFailed, OVER_BUDGET_USAGE };
