// Bounded execution failure: one code family, category, phase and retryability for
// Run/Failure. Category/phase/retryable come from the shared reason registry so the
// two tables cannot drift. Never carries prompts, message bodies or provider payloads;
// `detail` stays an enum object.
import { describeReason } from '../../diagnostics/reason-registry.js';

const bounded = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 160);

export class ModelExecutionError extends Error {
  constructor({ code, phase = null, retryable = null, detail = null, providerCode = null, traceId = null, cause = null } = {}) {
    const text = bounded(code) || 'unknown-failure';
    super(text, cause ? { cause } : undefined);
    this.name = 'ModelExecutionError';
    this.code = text;
    const reason = describeReason(text);
    this.category = reason?.category ?? 'unknown';
    this.phase = phase || reason?.phase || 'provider';
    this.failurePhase = this.phase;
    this.retryable = retryable === null ? (reason?.retryable ?? false) : retryable === true;
    if (detail && typeof detail === 'object') this.detail = Object.fromEntries(Object.entries(detail)
      .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)).slice(0, 8));
    if (providerCode) this.providerCode = bounded(providerCode);
    if (traceId) this.traceId = bounded(traceId);
  }
}

// Preserve the domain-visible code (`*-model-*` strings) so existing catch blocks
// keep their health labels and failure reasons instead of collapsing to one message.
export function toModelExecutionError(error, { phase = null } = {}) {
  if (error instanceof ModelExecutionError) return error;
  const code = bounded(error?.code && error.code !== 'ERR_ASSERTION' ? error.code : error?.message) || 'unknown-failure';
  const traceId = typeof error?.trace?.traceId === 'string' ? error.trace.traceId : null;
  const detail = error?.detail && typeof error.detail === 'object' ? error.detail : null;
  const converted = new ModelExecutionError({
    code,
    phase: phase || error?.phase || error?.failurePhase || null,
    retryable: typeof error?.retryable === 'boolean' ? error.retryable : null,
    detail, traceId, cause: error instanceof Error ? error : null
  });
  // 旧直连客户端会把请求/传输 trace 挂在错误上；保留引用，诊断写入不因此退化。
  if (error?.trace && typeof error.trace === 'object') converted.trace = error.trace;
  return converted;
}
