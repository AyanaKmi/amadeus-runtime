// Narrow MCP execution governance kernel: argument preflight -> injected policy
// -> invoke -> governed untrusted result (envelope/pagination/truncation/
// instruction-like warning).
//
// Dependency direction is one-way: execution.js depends only on the low-level
// result-governance module and injected callbacks. It must never import
// runtime/mcp-runtime.js, capabilities/mcp/tools.js or bot/chat/tools.js.

import { governMcpResult, governMcpFailure } from './result-governance.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Deterministic argument preflight against the sanitized JSON Schema subset.
 * Runtime/callers can use this before crossing the process boundary; it never
 * mutates arguments and returns bounded path/code pairs.
 */
export function validateToolArguments(schema, args = {}) {
  const errors = [];
  const push = (path, code, message) => {
    if (errors.length < 32) errors.push({ path, code, message });
  };
  const value = args === undefined || args === null ? {} : args;
  if (!isPlainObject(value)) {
    return { ok: false, errors: [{ path: '$', code: 'type', message: '参数必须是 JSON 对象' }] };
  }
  const check = (s, val, path) => {
    if (!isPlainObject(s)) return;
    const type = s.type;
    if (type === 'object') {
      if (!isPlainObject(val)) { push(path, 'type', '应为 object'); return; }
      const props = s.properties ?? {};
      for (const req of Array.isArray(s.required) ? s.required : []) {
        if (!Object.prototype.hasOwnProperty.call(val, req)) push(`${path}.${req}`, 'required', '缺少必填参数');
      }
      for (const [key, child] of Object.entries(val)) {
        if (Object.prototype.hasOwnProperty.call(props, key)) {
          check(props[key], child, `${path}.${key}`);
        } else if (s.additionalProperties === false) {
          push(`${path}.${key}`, 'additional-property', '不允许额外参数');
        } else if (isPlainObject(s.additionalProperties)) {
          check(s.additionalProperties, child, `${path}.${key}`);
        }
      }
      return;
    }
    if (type === 'array') {
      if (!Array.isArray(val)) { push(path, 'type', '应为 array'); return; }
      if (Number.isFinite(s.minItems) && val.length < s.minItems) push(path, 'minItems', `项数应 >= ${s.minItems}`);
      if (Number.isFinite(s.maxItems) && val.length > s.maxItems) push(path, 'maxItems', `项数应 <= ${s.maxItems}`);
      if (s.items) val.forEach((item, index) => check(s.items, item, `${path}[${index}]`));
      return;
    }
    if (type === 'string') {
      if (typeof val !== 'string') { push(path, 'type', '应为 string'); return; }
      if (Number.isFinite(s.minLength) && val.length < s.minLength) push(path, 'minLength', `长度应 >= ${s.minLength}`);
      if (Number.isFinite(s.maxLength) && val.length > s.maxLength) push(path, 'maxLength', `长度应 <= ${s.maxLength}`);
    } else if (type === 'number' || type === 'integer') {
      if (typeof val !== 'number' || !Number.isFinite(val) || (type === 'integer' && !Number.isInteger(val))) {
        push(path, 'type', `应为 ${type}`);
        return;
      }
      if (Number.isFinite(s.minimum) && val < s.minimum) push(path, 'minimum', `应 >= ${s.minimum}`);
      if (Number.isFinite(s.maximum) && val > s.maximum) push(path, 'maximum', `应 <= ${s.maximum}`);
    } else if (type === 'boolean') {
      if (typeof val !== 'boolean') push(path, 'type', '应为 boolean');
    } else if (type === 'null') {
      if (val !== null) push(path, 'type', '应为 null');
    }
    if (Array.isArray(s.enum) && !s.enum.includes(val)) push(path, 'enum', `应为 ${s.enum.map(String).join('/')}`);
  };
  check(schema, value, '$');
  return { ok: errors.length === 0, errors };
}

function boundedDetail(value, max = 300) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

/**
 * Execute one governed MCP call. All manager/config/connection checks live in
 * the injected `policy` callback; transport invocation lives in `invoke`.
 * Result governance is never bypassed.
 */
export async function executeMcpTool({
  schema = null,
  args = {},
  policy = null,
  invoke = null,
  resultOptions = {},
  onRejected = null
} = {}) {
  const resolveOptions = (meta = {}) => {
    const base = typeof resultOptions === 'function' ? resultOptions(meta) : resultOptions;
    return {
      ...(base && typeof base === 'object' ? base : {}),
      ...(meta && typeof meta === 'object' ? meta : {})
    };
  };
  const failure = (code, message, meta = {}) => {
    const options = resolveOptions(meta);
    try { onRejected?.(code, message, options); } catch { /* observation must not change fail-closed */ }
    return governMcpFailure(code, message, options);
  };

  // 1) parameter preflight is unconditional whenever a schema is available.
  // The caller option that used to disable it is intentionally removed.
  if (schema && typeof schema === 'object') {
    const validation = validateToolArguments(schema, args ?? {});
    if (!validation.ok) {
      const detail = boundedDetail(JSON.stringify(validation.errors), 300);
      return failure('mcp-invalid-arguments', `参数校验失败：${detail}`);
    }
  }

  // 2) policy (closed/config/disabled/connection/snapshot checks)
  let decision;
  try {
    decision = typeof policy === 'function' ? await policy({ args: args ?? {} }) : (policy ?? { ok: true });
  } catch (error) {
    const code = typeof error?.code === 'string' && error.code ? error.code : 'mcp-tool-error';
    return failure(code, boundedDetail(error?.message ?? error, 300));
  }
  if (decision && decision.ok === false) {
    return failure(
      decision.code ?? 'mcp-tool-error',
      decision.message ?? decision.detail ?? 'MCP 工具调用被策略拒绝',
      decision.meta ?? {}
    );
  }

  // 3) invoke remote capability (errors become governed failures, never raw)
  if (typeof invoke !== 'function') return failure('mcp-tool-error', 'MCP 工具执行入口不可用');
  let raw;
  try {
    raw = await invoke({ args: args ?? {}, decision });
  } catch (error) {
    raw = error;
  }
  // 4) result governance (untrusted envelope + pagination/truncation/warnings)
  return governMcpResult(raw, resolveOptions(decision?.meta ?? {}));
}

export default executeMcpTool;
