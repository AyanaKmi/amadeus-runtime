// Minimal OpenAI-compatible Chat Completions HTTP provider.
//
// Scope:
//   • POST <baseUrl>/chat/completions with stream:false;
//   • system/user/assistant/tool messages, tools, tool_choice, tool_calls,
//     tool_call_id, model, max_tokens, temperature;
//   • AbortSignal + provider-level timeout; redirects are never followed;
//   • standard usage normalization only (prompt_tokens/completion_tokens/total_tokens);
//   • HTTP 401/403/429/4xx/5xx and malformed JSON / malformed tool arguments are
//     normalized into ModelError without copying response bodies or credentials.
// Credentials come only from the gateway-passed credential or an explicitly injected
// credential port; this module never reads process.env.
import { ModelError, CONTROL, mapHttpStatus, providerCodeFromBody } from './errors.js';
import {
  cloneJsonValue, isPlainObject, isProviderId, isSignalLike, normalizeModelRequest, TOOL_NAME_RE
} from './request.js';
import { normalizeModelResponse, normalizeUsage } from './response.js';
import { normalizeBaseUrl, chatCompletionsUrl } from './endpoint.js';
import { MAX_RESPONSE_BYTES_CEILING } from '../model-execution/budget-profiles.js';
import { transportFetch } from '../transport.js';
import { executeModelRequest } from '../../models/model-executor.js';

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 600000;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const STOP_REASON_RE = /^[A-Za-z0-9_.-]{1,40}$/;

function configError(field, providerId = null) {
  throw new ModelError('CONFIG_ERROR', { field, providerId });
}

function invalid(field, providerId) {
  throw new ModelError('INVALID_REQUEST', { providerId, field });
}

function malformed(providerId) {
  throw new ModelError('MALFORMED_RESPONSE', { providerId });
}

function usableKey(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 8192 || CONTROL.test(trimmed)) return '';
  return trimmed;
}

function withoutSecret(value, secret) {
  if (typeof value !== 'string') return null;
  return secret && value.includes(secret) ? null : value;
}

function requestIdFrom(headers) {
  try {
    const value = headers.get('x-request-id');
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return text.length <= 64 && REQUEST_ID_RE.test(text) ? text : null;
  } catch {
    return null;
  }
}

function retryAfterFrom(headers) {
  try {
    const value = headers.get('retry-after');
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!/^\d{1,3}$/.test(text)) return null;
    return Math.min(60000, Number(text) * 1000);
  } catch {
    return null;
  }
}

function mapExecutionError(error, { providerId, externalSignal }) {
  if (error instanceof ModelError) return error;
  if (externalSignal?.aborted) return new ModelError('CANCELLED', { providerId });
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'MODEL_RESPONSE_TOO_LARGE' || /response-too-large/i.test(code)) {
    return new ModelError('BUDGET_EXHAUSTED', { providerId, field: 'responseBytes' });
  }
  if (error?.timeoutKind || /TIMEOUT/.test(code)) return new ModelError('TIMEOUT', { providerId });
  if (error?.cancelled === true || error?.name === 'AbortError' || /CANCEL/.test(code)) {
    return new ModelError('CANCELLED', { providerId });
  }
  if (error?.code === 'MODEL_ENDPOINT_INVALID' || error?.code === 'MODEL_ENDPOINT_UNTRUSTED'
    || error?.code === 'MODEL_NOT_CONFIGURED' || error?.code === 'MODEL_REQUEST_BODY_INVALID'
    || error?.code === 'MODEL_REQUEST_HEADERS_INVALID' || error?.code === 'MODEL_REQUEST_HEADER_INVALID'
    || error?.code === 'MODEL_TIMEOUT_INVALID' || error?.code === 'MODEL_TRANSPORT_INVALID') {
    return new ModelError('CONFIG_ERROR', { providerId });
  }
  return new ModelError('NETWORK_ERROR', { providerId });
}

function openAiUsage(raw) {
  if (!isPlainObject(raw)) return normalizeUsage(null);
  const pick = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const inputTokens = pick(raw.prompt_tokens);
  const outputTokens = pick(raw.completion_tokens);
  const totalTokens = pick(raw.total_tokens);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return normalizeUsage(null);
  return { inputTokens, outputTokens, totalTokens, source: 'provider' };
}

function serializeToolChoice(choice) {
  if (choice === 'auto' || choice === 'none' || choice === 'required') return choice;
  return { type: 'function', function: { name: choice.name } };
}

function serializeMessage(message) {
  if (message.role === 'assistant') {
    const out = { role: 'assistant', content: message.content };
    if (message.name !== undefined) out.name = message.name;
    if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
      out.tool_calls = message.toolCalls.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) }
      }));
    }
    return out;
  }
  if (message.role === 'tool') {
    const out = { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    if (message.name !== undefined) out.name = message.name;
    return out;
  }
  const out = { role: message.role, content: message.content };
  if (message.name !== undefined) out.name = message.name;
  return out;
}

function buildRequestBody(request) {
  const body = {
    model: request.model,
    messages: request.messages.map(serializeMessage),
    stream: false
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        parameters: tool.parameters
      }
    }));
  }
  if (request.toolChoice !== undefined) body.tool_choice = serializeToolChoice(request.toolChoice);
  if (request.maxOutputTokens !== undefined) body.max_tokens = request.maxOutputTokens;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  return body;
}

function parseToolCalls(rawCalls, providerId) {
  if (rawCalls === undefined || rawCalls === null) return [];
  if (!Array.isArray(rawCalls)) malformed(providerId);
  return rawCalls.map(call => {
    if (!isPlainObject(call)) malformed(providerId);
    if (call.type !== undefined && call.type !== 'function') malformed(providerId);
    const fn = call.function;
    if (!isPlainObject(fn)) malformed(providerId);
    if (typeof call.id !== 'string' || !call.id.trim() || call.id.length > 128 || CONTROL.test(call.id)) {
      malformed(providerId);
    }
    if (typeof fn.name !== 'string' || !TOOL_NAME_RE.test(fn.name)) malformed(providerId);
    let parsedArgs;
    if (typeof fn.arguments === 'string') {
      try {
        parsedArgs = JSON.parse(fn.arguments);
      } catch {
        malformed(providerId);
      }
    } else if (isPlainObject(fn.arguments)) {
      parsedArgs = fn.arguments;
    } else {
      malformed(providerId);
    }
    if (!isPlainObject(parsedArgs)) malformed(providerId);
    return {
      id: call.id,
      name: fn.name,
      arguments: cloneJsonValue(parsedArgs, 'response.toolCalls.arguments')
    };
  });
}

function parseChatCompletion(body, providerId) {
  if (!isPlainObject(body)) malformed(providerId);
  if (!Array.isArray(body.choices) || body.choices.length === 0) malformed(providerId);
  const choice = body.choices[0];
  if (!isPlainObject(choice)) malformed(providerId);
  const message = choice.message;
  if (!isPlainObject(message)) malformed(providerId);

  let content;
  if (typeof message.content === 'string') content = message.content;
  else if (message.content === null || message.content === undefined) content = '';
  else malformed(providerId);

  const toolCalls = parseToolCalls(message.tool_calls, providerId);

  let id;
  if (typeof body.id === 'string') {
    const text = body.id.trim();
    if (text && text.length <= 128 && !CONTROL.test(text)) id = text;
  }
  let model;
  if (typeof body.model === 'string') {
    const text = body.model.trim();
    if (text && text.length <= 160 && !CONTROL.test(text)) model = text;
  }
  let stopReason;
  if (typeof choice.finish_reason === 'string' && STOP_REASON_RE.test(choice.finish_reason)) {
    stopReason = choice.finish_reason;
  }
  return {
    id,
    content,
    toolCalls,
    usage: openAiUsage(body.usage),
    stopReason: stopReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    model: model ?? undefined
  };
}

/**
 * @param {{
 *   id?: string, baseUrl?: string, timeoutMs?: number, maxResponseBytes?: number,
 *   credentialPort?: { resolve: Function }, credentials?: { resolve: Function }
 * }} [options]
 */
export function createOpenAICompatibleProvider(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) configError('options');
  const id = options.id ?? 'openai-compatible';
  if (!isProviderId(id)) configError('id');
  let configuredBaseUrl = null;
  if (options.baseUrl !== undefined && options.baseUrl !== null) {
    configuredBaseUrl = normalizeBaseUrl(options.baseUrl, { providerId: id });
  }
  const rawPort = options.credentialPort ?? options.credentials ?? null;
  if (rawPort !== null && (typeof rawPort !== 'object' || typeof rawPort.resolve !== 'function')) {
    configError('credentialPort', id);
  }
  const credentialPort = rawPort;
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
    configError('timeoutMs', id);
  }
  const maxResponseBytes = options.maxResponseBytes === undefined
    ? MAX_RESPONSE_BYTES_CEILING
    : options.maxResponseBytes;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > MAX_RESPONSE_BYTES_CEILING) {
    configError('maxResponseBytes', id);
  }

  async function resolveApiKey(context, baseUrl, model) {
    if (context && typeof context === 'object' && context.credential !== undefined && context.credential !== null) {
      const key = usableKey(context.credential?.apiKey);
      if (key) return key;
    }
    if (credentialPort) {
      let credential;
      try {
        credential = await credentialPort.resolve({
          providerId: id,
          baseUrl,
          model
        });
      } catch (error) {
        if (error?.code === 'CREDENTIAL_MISSING') throw new ModelError('CREDENTIAL_MISSING', { providerId: id });
        throw new ModelError('CONFIG_ERROR', { providerId: id, field: 'credentials' });
      }
      const key = usableKey(credential?.apiKey);
      if (key) return key;
    }
    throw new ModelError('CREDENTIAL_MISSING', { providerId: id });
  }

  async function complete(rawRequest, context = {}) {
    if (context !== undefined && context !== null && (typeof context !== 'object' || Array.isArray(context))) {
      invalid('context', id);
    }
    const ctx = context && typeof context === 'object' ? context : {};
    const request = normalizeModelRequest(rawRequest, { providerId: id });

    let requestBaseUrl = null;
    if (request.baseUrl !== undefined) requestBaseUrl = normalizeBaseUrl(request.baseUrl, { providerId: id });
    if (configuredBaseUrl && requestBaseUrl && configuredBaseUrl !== requestBaseUrl) {
      configError('baseUrl', id);
    }
    const baseUrl = requestBaseUrl ?? configuredBaseUrl;
    if (!baseUrl) configError('baseUrl', id);
    const endpoint = chatCompletionsUrl(baseUrl, { providerId: id });

    if (ctx.signal !== undefined && ctx.signal !== null && !isSignalLike(ctx.signal)) {
      invalid('signal', id);
    }
    const externalSignal = ctx.signal ?? request.signal ?? null;
    if (externalSignal?.aborted) throw new ModelError('CANCELLED', { providerId: id });

    const apiKey = await resolveApiKey(ctx, baseUrl, request.model);
    const body = buildRequestBody(request);
    let responseMeta = { requestId: null, retryAfterMs: null };
    let result;
    try {
      result = await executeModelRequest({
        endpoint,
        path: '',
        model: request.model,
        apiKey,
        headers: { accept: 'application/json' },
        body,
        signal: externalSignal,
        timeoutMs,
        maxResponseBytes,
        readErrorBody: true,
        transport: transportFetch,
        onResponseHeaders: headers => {
          responseMeta = {
            requestId: withoutSecret(requestIdFrom(headers), apiKey),
            retryAfterMs: retryAfterFrom(headers)
          };
        }
      });
    } catch (error) {
      if (error?.code === 'MODEL_RESPONSE_TOO_LARGE'
        && Number.isInteger(error?.httpStatus) && error.httpStatus >= 300) {
        // Old provider truncated error bodies to 16KB and still mapped the HTTP status;
        // keep that boundary when the shared executor rejects an oversized error body.
        const mapped = mapHttpStatus(error.httpStatus);
        const errorOptions = {
          providerId: id,
          status: error.httpStatus,
          retryable: mapped.retryable,
          requestId: responseMeta.requestId
        };
        if (responseMeta.retryAfterMs !== null) errorOptions.retryAfterMs = responseMeta.retryAfterMs;
        throw new ModelError(mapped.code, errorOptions);
      }
      throw mapExecutionError(error, { providerId: id, externalSignal });
    }

    if (!result.ok) {
      let parsed = null;
      try {
        if (result.text) parsed = JSON.parse(result.text);
      } catch {
        parsed = null;
      }
      const mapped = mapHttpStatus(result.status);
      const errorOptions = {
        providerId: id,
        status: result.status,
        retryable: mapped.retryable,
        requestId: responseMeta.requestId,
        providerCode: providerCodeFromBody(parsed)
      };
      if (responseMeta.retryAfterMs !== null) errorOptions.retryAfterMs = responseMeta.retryAfterMs;
      throw new ModelError(mapped.code, errorOptions);
    }
    if (!result.bodyRead) {
      if (externalSignal?.aborted) throw new ModelError('CANCELLED', { providerId: id });
      throw new ModelError('MALFORMED_RESPONSE', { providerId: id });
    }
    const text = result.text;
    if (!text || !text.trim()) malformed(id);
    let parsedBody;
    try {
      parsedBody = JSON.parse(text);
    } catch {
      malformed(id);
    }
    const raw = parseChatCompletion(parsedBody, id);
    if (typeof raw.id === 'string' && raw.id.includes(apiKey)) delete raw.id;
    if (typeof raw.model === 'string' && raw.model.includes(apiKey)) raw.model = request.model;
    return normalizeModelResponse(raw, { providerId: id, request, mock: false });
  }

  const provider = {
    id,
    kind: 'openai-compatible',
    capabilities: Object.freeze({ tools: true, streaming: false }),
    baseUrl: configuredBaseUrl,
    complete
  };
  return Object.freeze(provider);
}
