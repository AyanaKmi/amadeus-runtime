export const ERROR_CODES = Object.freeze({
  EMBEDDING_DISABLED: 'EMBEDDING_DISABLED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_MODEL: 'INVALID_MODEL',
  EMPTY_INPUT: 'EMPTY_INPUT',
  INPUT_TOO_LONG: 'INPUT_TOO_LONG',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  MODEL_RUNTIME_MISSING: 'MODEL_RUNTIME_MISSING',
  MODEL_LOAD_FAILED: 'MODEL_LOAD_FAILED',
  MODEL_OUTPUT_INVALID: 'MODEL_OUTPUT_INVALID',
  INSTALL_FAILED: 'INSTALL_FAILED',
  UNINSTALL_REFUSED: 'UNINSTALL_REFUSED',
  WORKER_START_FAILED: 'WORKER_START_FAILED',
  WORKER_CRASHED: 'WORKER_CRASHED',
  WORKER_UNAVAILABLE: 'WORKER_UNAVAILABLE',
  WORKER_PROTOCOL_ERROR: 'WORKER_PROTOCOL_ERROR',
  QUEUE_FULL: 'QUEUE_FULL',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  DISPOSED: 'DISPOSED',
  UNKNOWN_METHOD: 'UNKNOWN_METHOD',
  INVALID_JSON: 'INVALID_JSON',
  INTERNAL: 'INTERNAL',
});

export class EmbeddingError extends Error {
  constructor(code, message, details = undefined) {
    super(String(message ?? code));
    this.name = 'EmbeddingError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function toErrorPayload(error) {
  if (error instanceof EmbeddingError) {
    const payload = { code: error.code, message: error.message };
    if (error.details !== undefined) payload.details = error.details;
    return payload;
  }
  return {
    code: ERROR_CODES.INTERNAL,
    message: String(error?.message ?? error).slice(0, 500),
  };
}

export function fromErrorPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return new EmbeddingError(ERROR_CODES.INTERNAL, 'worker returned an invalid error payload');
  }
  return new EmbeddingError(
    payload.code || ERROR_CODES.INTERNAL,
    payload.message || payload.code || 'worker error',
    payload.details,
  );
}
