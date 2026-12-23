import { traceWithBody } from '../observability/diagnostic-policy.js';
import { getConfig, getClientIdentity, getSessionPrefix, transportFetch } from './model-environment.js';
import { observeModelCall, observeModelAttempt, noteModelResponse } from '../observability/model-request.js';
import { withDeepSeekOutputFloor, withResponseByteFloor } from './output-budget.js';
import { bindApiToProvider } from './chat-credential-source.js';
import {
  executeModelRequest, parseChatCompletionText, parseStructuredJsonChoice, resolveTrustedModelEndpoint
} from './model-executor.js';

function safeResponseModel(rawModel, fallbackModel, apiKey) {
  if (typeof rawModel !== 'string') return fallbackModel;
  const text = rawModel.slice(0, 120);
  if (typeof apiKey === 'string' && apiKey && text.includes(apiKey)) return fallbackModel;
  return text;
}

function prefixedError(message, { status = null } = {}) {
  const error = Error(message);
  error.code = message;
  if (Number.isInteger(status)) { error.status = status; error.httpStatus = status; }
  return error;
}

function mapRequestError(error, prefix, signal) {
  if (signal?.aborted || error?.cancelled === true || error?.name === 'AbortError') return error;
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code.startsWith(`${prefix}-model-`)) return error;
  switch (code) {
    case 'MODEL_RESPONSE_TOO_LARGE': return prefixedError(`${prefix}-model-response-too-large`);
    case 'MODEL_RESPONSE_EMPTY': return prefixedError(`${prefix}-model-empty`);
    case 'MODEL_RESPONSE_INVALID_JSON': return prefixedError(`${prefix}-model-invalid-json`);
    case 'MODEL_RESPONSE_LENGTH': return prefixedError(`${prefix}-model-length`);
    case 'MODEL_RESPONSE_CONTRACT':
    case 'MODEL_RESPONSE_MISSING_CHOICES': return prefixedError(`${prefix}-model-contract`);
    default: return error;
  }
}

// Bounded, tool-free, single-attempt transport shared by background analysis clients.
export async function requestStructuredJson(args, fetchImpl = transportFetch) {
  return args.purposeId ? observeModelCall(args.purposeId, () => requestStructuredJsonOnce(args, fetchImpl), { signal: args.signal })
    : requestStructuredJsonOnce(args, fetchImpl);
}
async function requestStructuredJsonOnce({ api, system, input, signal, prefix = 'structured', maxTokens = 3000, maxResponseBytes = 65536, diagnosticBody = false, purposeId, beforeRequest, onResponseMeta, outputBudgetApplied = false }, fetchImpl) {
  // Defense in depth for callers that pass raw config.api: bind selected Provider baseURL
  // and never send a Provider-derived key to an unrelated api.baseUrl.
  const resolvedApi = bindApiToProvider(api, getConfig());
  const resolvedEndpoint = resolveTrustedModelEndpoint(resolvedApi?.baseUrl);
  if (!resolvedEndpoint.ok || typeof resolvedApi?.model !== 'string' || !resolvedApi.model.trim()) {
    throw prefixedError(`${prefix}-model-not-configured`);
  }
  // Model-execution adapters pass a budget already resolved by budget-resolver
  // (which applied the DeepSeek floor once); direct callers still get the floor here.
  const outputTokens = outputBudgetApplied === true ? maxTokens : withDeepSeekOutputFloor(resolvedApi.model, maxTokens);
  // 20K 输出保底必须同步抬高读取上限，否则合法长响应会被字节上限判死。
  const responseBytes = withResponseByteFloor(outputTokens, maxResponseBytes);
  const started = performance.now();
  const trace = { prefix, startedAt: new Date().toISOString(), request: { model: resolvedApi.model, maxTokens: outputTokens,
    ...(diagnosticBody === true ? { system, input } : {}) }, response: null, error: null };
  const finishTrace = () => {
    trace.endedAt = new Date().toISOString(); trace.durationMs = Math.round(performance.now() - started);
    try {
      const projected = traceWithBody(trace, diagnosticBody === true);
      // Body capture must not make diagnostics unbounded, even before storage.
      return Buffer.byteLength(JSON.stringify(projected)) <= 160000 ? projected : traceWithBody(trace, false);
    } catch { return traceWithBody(trace, false); }
  };
  const body = { model: resolvedApi.model, stream: false, temperature: 0, max_tokens: outputTokens,
    response_format: { type: 'json_object' }, messages: [
      { role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }
    ] };
  const auth = {
    opencodeSession: `${getSessionPrefix()}-structured-${process.pid}`,
    userAgent: getClientIdentity()
  };
  try {
    let attemptId;
    const send = async (ids = {}) => {
      const assertSend = await beforeRequest?.();
      if (typeof assertSend === 'function') assertSend();
      attemptId = ids.attemptId;
      return executeModelRequest({
        baseUrl: resolvedApi.baseUrl, apiKey: resolvedApi.apiKey, model: resolvedApi.model,
        auth, body, signal, maxResponseBytes: responseBytes, readErrorBody: false, transport: fetchImpl
      });
    };
    const response = await (purposeId ? observeModelAttempt({ model: resolvedApi.model, endpoint: resolvedApi.baseUrl, signal,
      maxTokens: outputTokens, temperature: 0, toolCount: 0, completionBoundary: 'response-headers' }, send) : send());
    trace.response = { httpStatus: response.status };
    if (!response.ok) throw prefixedError(`${prefix}-model-http-error`, { status: response.status });
    if (!response.bodyRead) throw prefixedError(`${prefix}-model-empty`);
    const parsed = parseChatCompletionText(response.text, {
      contentType: response.contentType, secrets: [resolvedApi.apiKey], requireChoice: false, status: response.status
    });
    const raw = parsed.raw;
    const choice = parsed.choice;
    const responseModel = safeResponseModel(raw?.model, resolvedApi.model, resolvedApi.apiKey);
    try {
      onResponseMeta?.({ responseBytes: response.responseBytes, finishReason: parsed.finishReason, httpStatus: response.status });
    } catch { /* optional bounded metadata */ }
    if (purposeId) noteModelResponse({ attemptId, model: resolvedApi.model, responseModel, usage: raw?.usage });
    trace.response = { httpStatus: response.status, finishReason: parsed.finishReason,
      ...(diagnosticBody === true ? { content: choice?.message?.content ?? '' } : {}), usage: parsed.usage ?? null, model: responseModel };
    const result = parseStructuredJsonChoice(choice);
    const usage = {};
    for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) usage[key] = Number.isSafeInteger(raw?.usage?.[key]) && raw.usage[key] >= 0 ? raw.usage[key] : null;
    trace.response.resultType = 'json-object';
    return { ...result, model: responseModel, usage, trace: finishTrace() };
  } catch (error) {
    const mapped = mapRequestError(error, prefix, signal);
    if (mapped !== error && Number.isInteger(error?.httpStatus)) {
      try { mapped.status = error.httpStatus; mapped.httpStatus = error.httpStatus; } catch { /* immutable error */ }
      if (!trace.response) trace.response = { httpStatus: error.httpStatus };
    }
    trace.error = 'model-request-failed';
    mapped.trace = finishTrace();
    throw mapped;
  }
}
