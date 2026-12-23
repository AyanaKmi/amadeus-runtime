// Existing single-attempt structured transport behind the adapter contract.
// Non-migrated adapters stay explicit: calling them fails instead of silently wiring.
import { requestStructuredJson } from '../../../models/structured-json.js';
import { transportFetch } from '../../transport.js';

export const ADAPTER_NOT_MIGRATED = 'ADAPTER_NOT_MIGRATED';
export const STRUCTURED_JSON = 'structured-json';

export const structuredJsonAdapter = Object.freeze({
  id: STRUCTURED_JSON,
  async execute(task, { api, system, input, budget, prefix, signal, diagnosticBody = false, beforeRequest = null }) {
    let meta = null;
    const value = await requestStructuredJson({
      api, system, input, signal, prefix, purposeId: task.purposeId,
      maxTokens: budget.effective.maxTokens, maxResponseBytes: budget.effective.maxResponseBytes,
      outputBudgetApplied: true,
      diagnosticBody, beforeRequest, onResponseMeta: next => { meta = next; }
    }, (url, options) => transportFetch(url, options, task?.transport ?? null));
    return { value, model: value.model, usage: value.usage, trace: value.trace,
      responseBytes: meta?.responseBytes ?? null, finishReason: meta?.finishReason ?? null };
  }
});

export function adapterNotMigrated(id) {
  return Object.freeze({
    id: String(id),
    async execute() { throw Object.assign(Error(ADAPTER_NOT_MIGRATED), { code: ADAPTER_NOT_MIGRATED, phase: 'request' }); }
  });
}
