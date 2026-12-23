// Tool Runtime error codes and error type.

export const TOOL_ERROR_CODE = Object.freeze({
  INVALID_DEFINITION: 'TOOL_INVALID_DEFINITION',
  INVALID_NAME: 'TOOL_INVALID_NAME',
  ALREADY_EXISTS: 'TOOL_ALREADY_EXISTS',
  NOT_FOUND: 'TOOL_NOT_FOUND',
  INVALID_SCHEMA: 'TOOL_INVALID_SCHEMA',
  UNSUPPORTED_SCHEMA: 'TOOL_UNSUPPORTED_SCHEMA',
  INVALID_POLICY: 'TOOL_INVALID_POLICY',
  INVALID_ARGUMENT: 'TOOL_INVALID_ARGUMENT',
  INVALID_EXECUTOR_CONFIG: 'TOOL_INVALID_EXECUTOR_CONFIG',
  UNKNOWN: 'TOOL_UNKNOWN',
  UNTRUSTED: 'TOOL_UNTRUSTED',
  INVALID_CALL: 'TOOL_INVALID_CALL',
  INVALID_JSON: 'TOOL_INVALID_JSON',
  INVALID_ARGUMENTS: 'TOOL_INVALID_ARGUMENTS',
  ARGUMENTS_TOO_LARGE: 'TOOL_ARGUMENTS_TOO_LARGE',
  ARGUMENTS_TOO_COMPLEX: 'TOOL_ARGUMENTS_TOO_COMPLEX',
  POLICY_DENIED: 'TOOL_POLICY_DENIED',
  POLICY_ERROR: 'TOOL_POLICY_ERROR',
  APPROVAL_UNAVAILABLE: 'TOOL_APPROVAL_UNAVAILABLE',
  APPROVAL_DENIED: 'TOOL_APPROVAL_DENIED',
  APPROVAL_ERROR: 'TOOL_APPROVAL_ERROR',
  APPROVAL_BINDING_MISMATCH: 'TOOL_APPROVAL_BINDING_MISMATCH',
  APPROVAL_REUSED: 'TOOL_APPROVAL_REUSED',
  TIMEOUT: 'TOOL_TIMEOUT',
  CANCELLED: 'TOOL_CANCELLED',
  RUN_FINISHED: 'TOOL_RUN_FINISHED',
  HANDLER_ERROR: 'TOOL_HANDLER_ERROR',
  RESULT_ERROR: 'TOOL_RESULT_ERROR',
  INTERNAL_ERROR: 'TOOL_INTERNAL_ERROR'
});

export class ToolError extends Error {
  constructor(code = TOOL_ERROR_CODE.INTERNAL_ERROR, message = code, options = {}) {
    super(String(message ?? code));
    this.name = 'ToolError';
    this.code = typeof code === 'string' && code ? code : TOOL_ERROR_CODE.INTERNAL_ERROR;
    if (options && typeof options === 'object') {
      if (options.retryable === true) this.retryable = true;
      if (options.details !== undefined) this.details = options.details;
    }
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      retryable: this.retryable === true
    };
  }
}

export function isToolError(value) {
  return value instanceof ToolError;
}

export function normalizeErrorCode(value) {
  if (typeof value !== 'string') return null;
  return /^[A-Z0-9_]{1,64}$/.test(value) ? value : null;
}
