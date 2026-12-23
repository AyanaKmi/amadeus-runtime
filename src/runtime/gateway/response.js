// Model Gateway response normalization.
//
// ModelResponse contract:
//   { id, providerId, model, content, toolCalls:[{id,name,arguments}],
//     usage:{ inputTokens:number|null, outputTokens:number|null, totalTokens:number|null,
//             source:'provider'|'missing' },
//     stopReason:string, mock?:true }
//
// Missing usage stays null with source:'missing'; values are never fabricated.
// Unknown provider-specific response fields are not exposed.
import { randomUUID } from 'node:crypto';
import { ModelError, CONTROL } from './errors.js';
import { TOOL_NAME_RE, cloneJsonValue, isPlainObject } from './request.js';

const MAX_TOOL_CALLS = 128;
const MAX_RESPONSE_ID_CHARS = 128;
const STOP_REASON_RE = /^[A-Za-z0-9_.-]{1,40}$/;

function malformed(providerId) {
  throw new ModelError('MALFORMED_RESPONSE', { providerId });
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Normalize a provider-neutral usage projection. */
export function normalizeUsage(raw) {
  const missing = () => ({ inputTokens: null, outputTokens: null, totalTokens: null, source: 'missing' });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return missing();
  const inputTokens = tokenCount(raw.inputTokens);
  const outputTokens = tokenCount(raw.outputTokens);
  const totalTokens = tokenCount(raw.totalTokens);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return missing();
  return { inputTokens, outputTokens, totalTokens, source: 'provider' };
}

/** Validate and copy tool calls from a ModelResponse. */
export function normalizeToolCalls(rawCalls, { providerId = null } = {}) {
  if (rawCalls === undefined || rawCalls === null) return [];
  if (!Array.isArray(rawCalls) || rawCalls.length > MAX_TOOL_CALLS) malformed(providerId);
  return rawCalls.map(call => {
    if (!isPlainObject(call)) malformed(providerId);
    if (typeof call.id !== 'string' || !call.id.trim() || call.id.length > 128 || CONTROL.test(call.id)) {
      malformed(providerId);
    }
    if (typeof call.name !== 'string' || !TOOL_NAME_RE.test(call.name)) malformed(providerId);
    if (!isPlainObject(call.arguments)) malformed(providerId);
    return {
      id: call.id,
      name: call.name,
      arguments: cloneJsonValue(call.arguments, 'response.toolCalls.arguments')
    };
  });
}

/**
 * Validate/normalize a raw ModelResponse from any provider.
 * @param {any} raw
 * @param {{ providerId: string, request: { model: string }, mock?: boolean }} context
 */
export function normalizeModelResponse(raw, { providerId, request, mock = false } = {}) {
  if (!isPlainObject(raw)) malformed(providerId);
  const toolCalls = normalizeToolCalls(raw.toolCalls, { providerId });

  let content;
  if (typeof raw.content === 'string') {
    content = raw.content;
  } else if ((raw.content === null || raw.content === undefined) && toolCalls.length > 0) {
    content = '';
  } else {
    malformed(providerId);
  }

  const usage = normalizeUsage(raw.usage);

  let id;
  if (typeof raw.id === 'string') {
    const text = raw.id.trim();
    if (text && text.length <= MAX_RESPONSE_ID_CHARS && !CONTROL.test(text)) id = text;
  }
  if (!id) id = `resp-${randomUUID()}`;

  let model;
  if (typeof raw.model === 'string') {
    const text = raw.model.trim();
    if (text && text.length <= 160 && !CONTROL.test(text)) model = text;
  }
  if (!model) model = request?.model ?? '';

  let stopReason;
  if (typeof raw.stopReason === 'string' && STOP_REASON_RE.test(raw.stopReason)) {
    stopReason = raw.stopReason;
  } else {
    stopReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
  }

  const isMock = mock === true || raw.mock === true;
  return {
    id,
    providerId: providerId ?? raw.providerId ?? null,
    model,
    content,
    toolCalls,
    usage,
    stopReason,
    ...(isMock ? { mock: true } : {})
  };
}

/** Approximate normalized response size in UTF-8 bytes (used for gateway budget checks). */
export function responseByteSize(response) {
  const text = JSON.stringify({ content: response.content, toolCalls: response.toolCalls });
  return new TextEncoder().encode(text).length;
}

export { malformed };
