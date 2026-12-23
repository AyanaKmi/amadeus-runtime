// Model Gateway public entry (MVP).
// Provider-neutral gateway + explicit provider registry + deterministic Mock Provider
// and a minimal OpenAI-compatible Chat Completions HTTP Provider.
export { createModelGateway } from './gateway.js';
export { createProviderRegistry } from './provider-registry.js';
export { createMockProvider } from './mock-provider.js';
export { createOpenAICompatibleProvider } from './openai-compatible-provider.js';
export {
  ModelError,
  MODEL_ERROR_CODES,
  ERROR_META,
  RETRYABLE_ERROR_CODES,
  SAFE_PROVIDER_CODES,
  mapHttpStatus,
  asModelError
} from './errors.js';
export { normalizeModelRequest } from './request.js';
export { normalizeUsage, normalizeToolCalls, normalizeModelResponse, responseByteSize } from './response.js';
export { normalizeBaseUrl, chatCompletionsUrl } from './endpoint.js';
