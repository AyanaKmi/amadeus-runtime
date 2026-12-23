// Optional diagnostics only. Never use these records as evidence or task state.
export const DIAGNOSTIC_LIMITS = Object.freeze({ recordBytes: 200000, files: 256, directoryBytes: 32 * 1048576 });
export function diagnosticErrorCode(error) {
  try { return typeof error?.code === 'string' && /^[A-Z_0-9]{1,40}$/.test(error.code) ? error.code : 'operation-failed'; }
  catch { return 'operation-failed'; }
}
export function diagnosticPolicy(input = {}) {
  return { body: input?.body === true, retentionHours: Number.isSafeInteger(input?.retentionHours)
    ? Math.min(168, Math.max(1, input.retentionHours)) : 24 };
}
export function validateDiagnosticSettings(input) {
  if (input === undefined) return;
  const bad = () => { throw Object.assign(Error('诊断配置无效'), { expose: true, status: 400 }); };
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad();
  for (const [purpose, value] of Object.entries(input)) {
    if (!['growthTrace', 'notificationModel'].includes(purpose) || !value || typeof value !== 'object' || Array.isArray(value)) bad();
    for (const [key, v] of Object.entries(value)) {
      if (key === 'body' && typeof v === 'boolean') continue;
      if (key === 'retentionHours' && Number.isSafeInteger(v) && v >= 1 && v <= 168) continue;
      bad();
    }
  }
}
export const safeModel = value => typeof value === 'string' && /^[\w./:-]{1,120}$/.test(value) ? value : 'unknown';
export function diagnosticUsage(value) {
  const usage = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    usage[key] = Number.isSafeInteger(value?.[key]) && value[key] >= 0 ? value[key] : null;
  }
  return usage;
}
const finishReasons = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'insufficient_system_resource']);
export function traceMetadata(trace = {}) {
  const number = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  const date = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(s) ? s : undefined;
  return {
    prefix: typeof trace.prefix === 'string' && /^[a-z-]{1,60}$/.test(trace.prefix) ? trace.prefix : 'structured',
    startedAt: date(trace.startedAt), endedAt: date(trace.endedAt), durationMs: number(trace.durationMs),
    request: { model: safeModel(trace.request?.model), maxTokens: number(trace.request?.maxTokens) },
    response: trace.response ? { httpStatus: number(trace.response.httpStatus),
      finishReason: finishReasons.has(trace.response.finishReason) ? trace.response.finishReason : 'unknown',
      model: safeModel(trace.response.model), usage: diagnosticUsage(trace.response.usage),
      resultType: trace.response.resultType === 'json-object' ? 'json-object' : 'unknown' } : null,
    error: trace.error ? 'model-request-failed' : null
  };
}
// Copy body only at a purpose's explicit boundary; never spread caller trace objects.
export function traceWithBody(trace, enabled) {
  const result = traceMetadata(trace);
  if (enabled) {
    if (typeof trace.request?.system === 'string') result.request.system = trace.request.system;
    if (trace.request?.input !== undefined) result.request.input = trace.request.input;
    if (result.response && typeof trace.response?.content === 'string') result.response.content = trace.response.content;
  }
  return result;
}
