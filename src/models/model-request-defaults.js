// Pure model-request defaults and parameter normalization authority.
// No configuration storage, credential, transport or runtime I/O access.
// Request builders pass explicit api fields/arguments instead of reading global config here.
import { MODELS_DEFAULTS } from '../../shared/config-enums.js';

// Persisted Chat defaults stay single-sourced from the shared models defaults.
export const DEFAULT_CHAT_TEMPERATURE = MODELS_DEFAULTS.api.temperature;
export const DEFAULT_CHAT_TIMEOUT_MS = MODELS_DEFAULTS.api.timeoutMs;
export const MIN_CHAT_TIMEOUT_MS = 5000;

// Prompt-profile API override fields accepted by chat-api-override.js.
export const CHAT_API_OVERRIDE_KEYS = Object.freeze([
  'temperature', 'thinkingMode', 'thinkingEffort', 'thinkingBudget', 'timeoutMs'
]);

/**
 * Chat temperature: an explicit call argument wins; saved api.temperature
 * falls back to the default only when nullish, so numeric zero is preserved.
 */
export function resolveChatTemperature(apiTemperature, explicitTemperature = null) {
  return explicitTemperature === null ? (apiTemperature ?? DEFAULT_CHAT_TEMPERATURE) : explicitTemperature;
}

/** Chat client timer budget: floor at 5s; missing/zero/non-numeric falls back to the default. */
export function resolveChatTimeoutMs(apiTimeoutMs) {
  return Math.max(MIN_CHAT_TIMEOUT_MS, Number(apiTimeoutMs) || DEFAULT_CHAT_TIMEOUT_MS);
}
