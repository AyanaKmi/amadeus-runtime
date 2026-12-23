// Pure interpretation of model result metadata for persisted domain jobs.
// Transport, provider selection and token budgets stay outside domain services.
export const MODEL_NAME_PATTERN = /^[\w./:-]{1,120}$/;
export const MODEL_USAGE_KEYS = Object.freeze(['prompt_tokens', 'completion_tokens', 'total_tokens']);

export function normalizeModelName(model) {
  return typeof model === 'string' && MODEL_NAME_PATTERN.test(model) ? model : 'unknown';
}

export function normalizeModelUsage(usage) {
  const out = {};
  for (const key of MODEL_USAGE_KEYS) {
    const value = usage?.[key];
    out[key] = Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  return out;
}

export function normalizeModelMetadata(result) {
  return { model: normalizeModelName(result?.model), usage: normalizeModelUsage(result?.usage) };
}
