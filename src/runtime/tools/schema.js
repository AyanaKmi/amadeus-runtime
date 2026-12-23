// JSON Schema subset validation for tool arguments. No eval / no code generation.
//
// Supported: type (string or array), required, properties, enum, minimum, maximum,
// minLength, maxLength, items, minItems, maxItems, additionalProperties (boolean).
// Object schemas are strict by default: unknown keys are rejected unless
// additionalProperties is explicitly true.
import { ToolError, TOOL_ERROR_CODE as E } from './errors.js';
import { isPlainObject, deepFreeze, stableStringify } from './util.js';

const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const SCHEMA_KEYWORDS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'enum',
  'minimum', 'maximum', 'minLength', 'maxLength', 'items', 'minItems', 'maxItems',
  'description', 'title', 'default', 'examples'
]);
const MAX_SCHEMA_DEPTH = 16;

export const DEFAULT_ARGUMENT_LIMITS = Object.freeze({
  maxBytes: 64 * 1024,
  maxDepth: 8,
  maxNodes: 1000
});

function schemaFail(code, message) {
  throw new ToolError(code, message);
}

function normalizeEnumValue(value, path) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    schemaFail(E.INVALID_SCHEMA, `${path}: value is not JSON-compatible`);
  }
}

function normalizeNode(schema, path, depth) {
  if (!isPlainObject(schema)) schemaFail(E.INVALID_SCHEMA, `${path}: schema must be an object`);
  if (depth > MAX_SCHEMA_DEPTH) schemaFail(E.INVALID_SCHEMA, `${path}: schema nesting is too deep`);
  const out = {};
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYWORDS.has(key)) {
      schemaFail(E.UNSUPPORTED_SCHEMA, `${path}: unsupported schema keyword "${key}"`);
    }
    const value = schema[key];
    switch (key) {
      case 'type': {
        const list = Array.isArray(value) ? value : [value];
        if (list.length === 0) schemaFail(E.INVALID_SCHEMA, `${path}.type: must not be empty`);
        for (const item of list) {
          if (typeof item !== 'string' || !SCHEMA_TYPES.has(item)) {
            schemaFail(E.INVALID_SCHEMA, `${path}.type: unsupported type`);
          }
        }
        if (new Set(list).size !== list.length) schemaFail(E.INVALID_SCHEMA, `${path}.type: duplicate type`);
        out.type = Array.isArray(value) ? Object.freeze([...list]) : list[0];
        break;
      }
      case 'properties': {
        if (!isPlainObject(value)) schemaFail(E.INVALID_SCHEMA, `${path}.properties: must be an object`);
        const props = {};
        for (const propName of Object.keys(value)) {
          if (propName === '__proto__') schemaFail(E.INVALID_SCHEMA, `${path}.properties: forbidden property name`);
          const normalized = normalizeNode(value[propName], `${path}.properties.${propName}`, depth + 1);
          Object.defineProperty(props, propName, {
            value: normalized, enumerable: true, writable: true, configurable: true
          });
        }
        out.properties = props;
        break;
      }
      case 'required': {
        if (!Array.isArray(value)) schemaFail(E.INVALID_SCHEMA, `${path}.required: must be an array`);
        const seen = new Set();
        for (const item of value) {
          if (typeof item !== 'string' || !item) schemaFail(E.INVALID_SCHEMA, `${path}.required: entries must be strings`);
          if (seen.has(item)) schemaFail(E.INVALID_SCHEMA, `${path}.required: duplicate entry`);
          seen.add(item);
        }
        out.required = Object.freeze([...value]);
        break;
      }
      case 'additionalProperties': {
        if (typeof value !== 'boolean') {
          schemaFail(E.UNSUPPORTED_SCHEMA, `${path}.additionalProperties: only boolean is supported`);
        }
        out.additionalProperties = value;
        break;
      }
      case 'enum': {
        if (!Array.isArray(value) || value.length === 0) schemaFail(E.INVALID_SCHEMA, `${path}.enum: must be a non-empty array`);
        out.enum = Object.freeze(value.map((item, index) => normalizeEnumValue(item, `${path}.enum[${index}]`)));
        break;
      }
      case 'minimum':
      case 'maximum': {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          schemaFail(E.INVALID_SCHEMA, `${path}.${key}: must be a finite number`);
        }
        out[key] = value;
        break;
      }
      case 'minLength':
      case 'maxLength':
      case 'minItems':
      case 'maxItems': {
        if (!Number.isSafeInteger(value) || value < 0) {
          schemaFail(E.INVALID_SCHEMA, `${path}.${key}: must be a non-negative integer`);
        }
        out[key] = value;
        break;
      }
      case 'items': {
        out.items = normalizeNode(value, `${path}.items`, depth + 1);
        break;
      }
      case 'description':
      case 'title': {
        if (typeof value !== 'string') schemaFail(E.INVALID_SCHEMA, `${path}.${key}: must be a string`);
        out[key] = value;
        break;
      }
      case 'default':
      case 'examples': {
        out[key] = normalizeEnumValue(value, `${path}.${key}`);
        break;
      }
      default:
        break;
    }
  }
  if (typeof out.minimum === 'number' && typeof out.maximum === 'number' && out.minimum > out.maximum) {
    schemaFail(E.INVALID_SCHEMA, `${path}: minimum is greater than maximum`);
  }
  if (typeof out.minLength === 'number' && typeof out.maxLength === 'number' && out.minLength > out.maxLength) {
    schemaFail(E.INVALID_SCHEMA, `${path}: minLength is greater than maxLength`);
  }
  if (typeof out.minItems === 'number' && typeof out.maxItems === 'number' && out.minItems > out.maxItems) {
    schemaFail(E.INVALID_SCHEMA, `${path}: minItems is greater than maxItems`);
  }
  return deepFreeze(out);
}

/** Validate and deep-copy a tool parameters schema. Unknown keywords fail closed. */
export function normalizeSchema(schema) {
  return normalizeNode(schema, '$', 0);
}

function normalizeLimits(limits) {
  const input = limits === undefined ? {} : limits;
  if (!isPlainObject(input)) throw new ToolError(E.INVALID_ARGUMENT, 'argument limits must be an object');
  const maxBytes = input.maxBytes === undefined ? DEFAULT_ARGUMENT_LIMITS.maxBytes : input.maxBytes;
  const maxDepth = input.maxDepth === undefined ? DEFAULT_ARGUMENT_LIMITS.maxDepth : input.maxDepth;
  const maxNodes = input.maxNodes === undefined ? DEFAULT_ARGUMENT_LIMITS.maxNodes : input.maxNodes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new ToolError(E.INVALID_ARGUMENT, 'maxBytes must be positive');
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) throw new ToolError(E.INVALID_ARGUMENT, 'maxDepth must be non-negative');
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) throw new ToolError(E.INVALID_ARGUMENT, 'maxNodes must be positive');
  return { maxBytes, maxDepth, maxNodes };
}

function cloneJsonValue(value, state, depth) {
  state.nodes += 1;
  if (state.nodes > state.limits.maxNodes) {
    throw new ToolError(E.ARGUMENTS_TOO_COMPLEX, 'arguments exceed the node limit');
  }
  if (depth > state.limits.maxDepth) {
    throw new ToolError(E.ARGUMENTS_TOO_COMPLEX, 'arguments exceed the nesting limit');
  }
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new ToolError(E.INVALID_ARGUMENTS, 'arguments contain a non-finite number');
    return value;
  }
  if (type !== 'object') throw new ToolError(E.INVALID_ARGUMENTS, 'arguments contain a non-JSON value');
  if (Array.isArray(value)) {
    const out = [];
    for (let index = 0; index < value.length; index += 1) {
      out.push(cloneJsonValue(value[index], state, depth + 1));
    }
    return out;
  }
  if (!isPlainObject(value)) throw new ToolError(E.INVALID_ARGUMENTS, 'arguments contain a non-plain object');
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === '__proto__') throw new ToolError(E.INVALID_ARGUMENTS, 'arguments contain a forbidden key');
    Object.defineProperty(out, key, {
      value: cloneJsonValue(value[key], state, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out;
}

/**
 * Parse the raw ToolCall arguments (JSON string, plain object, or undefined)
 * into a deeply frozen plain object. Rejects invalid JSON, non-objects,
 * non-JSON values, oversized payloads, excessive nesting, and too many nodes.
 * @returns {{ok:true, value:object} | {ok:false, code:string, message:string}}
 */
export function parseToolArguments(raw, limits) {
  let normalizedLimits;
  try {
    normalizedLimits = normalizeLimits(limits);
  } catch (error) {
    return { ok: false, code: error?.code ?? E.INVALID_ARGUMENTS, message: error?.message ?? 'invalid argument limits' };
  }
  try {
    let parsed = raw;
    if (raw === undefined) {
      parsed = {};
    } else if (typeof raw === 'string') {
      if (Buffer.byteLength(raw, 'utf8') > normalizedLimits.maxBytes) {
        return { ok: false, code: E.ARGUMENTS_TOO_LARGE, message: 'arguments exceed the byte limit' };
      }
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { ok: false, code: E.INVALID_JSON, message: 'arguments are not valid JSON' };
      }
    } else if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: E.INVALID_ARGUMENTS, message: 'arguments must be a JSON object' };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, code: E.INVALID_ARGUMENTS, message: 'arguments must be a JSON object' };
    }
    const state = { nodes: 0, limits: normalizedLimits };
    const value = cloneJsonValue(parsed, state, 0);
    let bytes;
    try {
      bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
      return { ok: false, code: E.INVALID_ARGUMENTS, message: 'arguments are not serializable' };
    }
    if (bytes > normalizedLimits.maxBytes) {
      return { ok: false, code: E.ARGUMENTS_TOO_LARGE, message: 'arguments exceed the byte limit' };
    }
    return { ok: true, value: deepFreeze(value) };
  } catch (error) {
    if (error instanceof ToolError) return { ok: false, code: error.code, message: error.message };
    return { ok: false, code: E.INVALID_ARGUMENTS, message: 'arguments could not be parsed' };
  }
}

function matchesType(type, value) {
  switch (type) {
    case 'object': return isPlainObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return false;
  }
}

function pushError(errors, path, keyword, message) {
  errors.push(Object.freeze({ path, keyword, message }));
}

function validateNode(schema, value, path, errors) {
  if (!schema) return;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(type, value))) {
      pushError(errors, path, 'type', `expected ${types.join(' | ')}`);
      return;
    }
  }
  if (schema.enum !== undefined) {
    const serialized = stableStringify(value);
    if (!schema.enum.some((item) => stableStringify(item) === serialized)) {
      pushError(errors, path, 'enum', 'value is not one of the allowed values');
    }
  }
  if (typeof value === 'string') {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      pushError(errors, path, 'minLength', `must have at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      pushError(errors, path, 'maxLength', `must have at most ${schema.maxLength} characters`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      pushError(errors, path, 'minimum', `must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      pushError(errors, path, 'maximum', `must be <= ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      pushError(errors, path, 'minItems', `must have at least ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      pushError(errors, path, 'maxItems', `must have at most ${schema.maxItems} items`);
    }
    if (schema.items) {
      for (let index = 0; index < value.length; index += 1) {
        validateNode(schema.items, value[index], `${path}[${index}]`, errors);
      }
    }
  }
  if (isPlainObject(value)) {
    if (schema.required !== undefined) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          pushError(errors, `${path}.${key}`, 'required', 'is required');
        }
      }
    }
    const properties = schema.properties || {};
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        validateNode(properties[key], value[key], `${path}.${key}`, errors);
      } else if (schema.additionalProperties !== true) {
        pushError(errors, `${path}.${key}`, 'additionalProperties', 'is not allowed');
      }
    }
  }
}

/** Validate an already-parsed argument object against a normalized schema. */
export function validateArguments(schema, value) {
  const errors = [];
  validateNode(schema, value, '$', errors);
  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
}

/** Short, value-free description of validation errors for model-facing results. */
export function describeValidationErrors(errors, max = 3) {
  const list = Array.isArray(errors) ? errors : [];
  if (list.length === 0) return 'arguments failed schema validation';
  const head = list.slice(0, max).map((error) => `${error.path}: ${error.keyword}`).join('; ');
  return list.length > max ? `${head}; (+${list.length - max} more)` : head;
}
