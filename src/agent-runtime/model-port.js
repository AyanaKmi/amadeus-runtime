// Independent agent-runtime model port: normalizes responses into a safe
// canonical shape and executes explicit single-attempt chat requests through
// the shared model core. No configuration reads, no global credentials, no
// retry/fallback and no raw envelope passthrough.
import { prepareChatRequest } from '../models/model-request.js';
import { executeChatCompletion } from '../models/model-executor.js';
import { normalizeProtocolToolCalls } from './message-protocol.js';

/**
 * @typedef {Object} ToolCall
 * @property {string} id Canonical unique call id within an assistant batch.
 * @property {'function'} type
 * @property {{ name: string, arguments: string }} function
 */

/**
 * @typedef {Object} Usage
 * @property {number|null} promptTokens
 * @property {number|null} completionTokens
 * @property {number|null} totalTokens
 * @property {number|null} cachedTokens
 */

/**
 * @typedef {Object} ModelResult
 * @property {string|null} content
 * @property {ToolCall[]} toolCalls
 * @property {string|null} finishReason
 * @property {string} [model]
 * @property {Usage|null} usage
 */

/**
 * @typedef {Object} ModelRequest
 * @property {Array<object>} messages
 * @property {Array<object>} [tools]
 * @property {string|null} [toolChoice]
 * @property {number|null} [temperature]
 * @property {number} [maxTokens]
 * @property {AbortSignal|null} [signal]
 */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainObject(value) {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string') return value;
  }
  return null;
}

function finiteNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeUsage(usage) {
  if (!isRecord(usage)) return null;
  const cachedRaw = usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens
    ?? usage.cached_tokens
    ?? usage.cachedTokens;
  return {
    promptTokens: finiteNumberOrNull(usage.promptTokens ?? usage.prompt_tokens),
    completionTokens: finiteNumberOrNull(usage.completionTokens ?? usage.completion_tokens),
    totalTokens: finiteNumberOrNull(usage.totalTokens ?? usage.total_tokens),
    cachedTokens: finiteNumberOrNull(cachedRaw)
  };
}

/**
 * Reduce a canonical or OpenAI-like model response to the safe canonical shape.
 * Only content, tool calls, finish reason, optional model and mapped usage leave
 * this boundary; raw envelopes, headers, reasoning and secrets never do.
 * @param {unknown} raw
 * @returns {ModelResult}
 */
export function normalizeModelResponse(raw) {
  const src = isRecord(raw) ? raw : {};
  const message = isRecord(src.message) ? src.message : null;
  const choice = Array.isArray(src.choices) && isRecord(src.choices[0]) ? src.choices[0] : null;
  const choiceMessage = choice && isRecord(choice.message) ? choice.message : null;

  const content = firstString(
    message?.content,
    choiceMessage?.content,
    src.content
  );
  const callCandidates = [
    message?.tool_calls,
    message?.toolCalls,
    choiceMessage?.tool_calls,
    choiceMessage?.toolCalls,
    src.toolCalls,
    src.tool_calls
  ];
  const rawToolCalls = callCandidates.find(list => Array.isArray(list) && list.length > 0) ?? [];
  const finishReason = firstString(
    src.finishReason,
    src.finish_reason,
    src.choice?.finish_reason,
    choice?.finish_reason
  );
  const model = firstString(src.model, isRecord(src.raw) ? src.raw.model : undefined);
  const usageSource = isRecord(src.usage) ? src.usage
    : isRecord(src.raw) && isRecord(src.raw.usage) ? src.raw.usage : null;

  const result = {
    content,
    toolCalls: normalizeProtocolToolCalls(rawToolCalls, { skipMalformed: true }),
    finishReason
  };
  if (model) result.model = model;
  result.usage = normalizeUsage(usageSource);
  return result;
}

/**
 * Create an explicit single-attempt model port. All connection/credential
 * values come from the caller via options; nothing is read from environment,
 * configuration modules or globals.
 */
export function createModelPort(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('MODEL_PORT_OPTIONS_INVALID');
  }
  const opts = options;

  return async function complete(request = /** @type {ModelRequest} */ ({})) {
    if (!isPlainObject(request)) {
      throw new TypeError('MODEL_PORT_REQUEST_INVALID');
    }
    const model = request.model !== undefined ? request.model : opts.model;
    const tools = request.tools !== undefined ? request.tools : null;
    const toolChoice = request.toolChoice !== undefined ? request.toolChoice : opts.toolChoice;
    const temperature = request.temperature !== undefined ? request.temperature : opts.temperature;
    const maxTokens = request.maxTokens !== undefined ? request.maxTokens : opts.maxTokens;

    const { body } = prepareChatRequest({
      model,
      messages: request.messages,
      stream: false,
      tools,
      toolChoice,
      temperature,
      maxTokens,
      outputWireField: opts.outputWireField,
      responseFormat: opts.responseFormat,
      thinking: opts.thinking
    });

    const result = await executeChatCompletion({
      endpoint: opts.endpoint,
      baseUrl: opts.baseUrl,
      path: opts.path,
      model,
      apiKey: opts.apiKey,
      auth: opts.auth,
      headers: opts.headers,
      transport: opts.transport,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
      responseTimeouts: opts.responseTimeouts,
      maxResponseBytes: opts.maxResponseBytes,
      secrets: opts.secrets,
      body,
      signal: request.signal
    });
    return normalizeModelResponse(result);
  };
}
