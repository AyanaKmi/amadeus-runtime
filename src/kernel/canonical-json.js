// canonical-json/v1 — strict, single-form JSON canonicalization kernel.
//
// Contract (frozen in T06-B INTERFACE-FREEZE §1.1 / T06-A KERNEL-DESIGN §2):
// - Accepts strict JSON data only: null, boolean, well-formed UTF-16 string
//   without lone surrogates, finite number (safe integer or finite fraction
//   whose integer value is within MAX_SAFE_INTEGER), dense array with no extra
//   own properties, or plain object (Object.prototype or null prototype, own
//   enumerable data string-keyed properties only).
// - Object keys sort by UTF-16 code units (same as JS default Array.sort and
//   RFC 8785 JCS). Strings use minimal JSON escaping; non-ASCII is emitted
//   literally. Output has no whitespace/BOM.
// - Numbers use ECMAScript Number::toString formatting (via JSON.stringify on
//   finite numbers); -0 becomes 0; NaN/Infinity/unsafe integers are rejected.
// - Non-JSON JS values (undefined, bigint, symbol, function, Date, Buffer,
//   Map, Set, class instances), accessors/getters, sparse arrays, extra array
//   properties, cycles, lone surrogates, and excessive depth/nodes/string
//   length are rejected without invoking getters or toJSON.
// - String/key limits are counted in UTF-16 code units (JS String.length).
//   maxNodes counts JSON value occurrences only (root + array elements +
//   object property values); object keys are not counted as nodes.
// - Zero imports, zero third-party dependencies, no business/IO access.

export const CANONICAL_JSON_VERSION = 'canonical-json/v1';

// Fixed v1 acceptance bounds. They never alter serialized bytes for accepted
// values; they are not alternative serialization modes.
export const CANONICAL_JSON_LIMITS = Object.freeze({
  maxDepth: 64,
  maxNodes: 1_000_000,
  maxStringLength: 16_777_216,
});

export class CanonicalJsonError extends TypeError {
  constructor(code, message, path = '$') {
    super(`${code} at ${path}: ${message}`);
    this.name = 'CanonicalJsonError';
    this.code = code;
    this.path = path;
  }
}

function escapePathKey(key) {
  // Diagnostics only; keep path compact and safe.
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `.${key}`
    : `[${JSON.stringify(key)}]`;
}

const SURROGATE_RE = /[\ud800-\udfff]/;

function assertWellFormedSurrogates(value, path) {
  if (!SURROGATE_RE.test(value)) return;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      throw new CanonicalJsonError('LONE_SURROGATE', 'unpaired high surrogate', path);
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new CanonicalJsonError('LONE_SURROGATE', 'unpaired low surrogate', path);
    }
  }
}

function encodeString(value, path) {
  assertWellFormedSurrogates(value, path);
  // For well-formed strings, Node's JSON.stringify string quoting matches
  // canonical-json/v1 (minimal escaping, lowercase \u00xx, literal non-ASCII).
  return JSON.stringify(value);
}

function encodeNumber(value, path) {
  if (!Number.isFinite(value)) {
    throw new CanonicalJsonError('NON_FINITE_NUMBER', String(value), path);
  }
  if (value === 0) return '0'; // normalizes -0
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new CanonicalJsonError('UNSAFE_INTEGER', String(value), path);
  }
  // ECMAScript Number::toString / shortest round-trip form.
  return JSON.stringify(value);
}

function compareUtf16(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

export function canonicalJson(root) {
  const { maxDepth, maxNodes, maxStringLength } = CANONICAL_JSON_LIMITS;
  const active = new Set();
  let nodes = 0;

  function encode(value, depth, path) {
    nodes += 1;
    if (nodes > maxNodes) {
      throw new CanonicalJsonError('MAX_NODES_EXCEEDED', `more than ${maxNodes} nodes`, path);
    }
    if (depth > maxDepth) {
      throw new CanonicalJsonError('MAX_DEPTH_EXCEEDED', `depth exceeds ${maxDepth}`, path);
    }
    if (value === null) return 'null';
    const type = typeof value;
    if (type === 'boolean') return value ? 'true' : 'false';
    if (type === 'string') {
      // JS String.length is UTF-16 code units (e.g. '😀'.length === 2).
      if (value.length > maxStringLength) {
        throw new CanonicalJsonError('MAX_STRING_LENGTH_EXCEEDED',
          `string exceeds ${maxStringLength} UTF-16 code units`, path);
      }
      return encodeString(value, path);
    }
    if (type === 'number') return encodeNumber(value, path);
    if (type === 'undefined') {
      throw new CanonicalJsonError('UNDEFINED_NOT_JSON', 'undefined is not a JSON value', path);
    }
    if (type !== 'object') {
      throw new CanonicalJsonError('UNSUPPORTED_TYPE', `${type} is not a JSON value`, path);
    }
    if (active.has(value)) {
      throw new CanonicalJsonError('CYCLIC_REFERENCE', 'circular reference', path);
    }

    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new CanonicalJsonError('UNSUPPORTED_TYPE', 'array subclass/prototype is not supported', path);
      }
      if (Object.getOwnPropertySymbols(value).length > 0) {
        throw new CanonicalJsonError('SYMBOL_KEY', 'symbol-keyed array property', path);
      }
      const ownNames = Object.getOwnPropertyNames(value);
      if (ownNames.length !== value.length + 1) {
        // Either holes or extra string properties; describe holes first.
        for (let i = 0; i < value.length; i += 1) {
          if (!Object.hasOwn(value, i)) {
            throw new CanonicalJsonError('SPARSE_ARRAY', `missing index ${i}`, `${path}[${i}]`);
          }
        }
        throw new CanonicalJsonError('EXTRA_ARRAY_PROPERTY', 'array has extra own properties', path);
      }
      active.add(value);
      const parts = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(value, String(i));
        if (!desc) {
          active.delete(value);
          throw new CanonicalJsonError('SPARSE_ARRAY', `missing index ${i}`, `${path}[${i}]`);
        }
        if (!Object.hasOwn(desc, 'value')) {
          active.delete(value);
          throw new CanonicalJsonError('ACCESSOR_PROPERTY', 'getter/setter on array index', `${path}[${i}]`);
        }
        if (!desc.enumerable) {
          active.delete(value);
          throw new CanonicalJsonError('NON_ENUMERABLE_PROPERTY', 'non-enumerable array index', `${path}[${i}]`);
        }
        parts[i] = encode(desc.value, depth + 1, `${path}[${i}]`);
      }
      active.delete(value);
      return `[${parts.join(',')}]`;
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonicalJsonError('UNSUPPORTED_TYPE', 'non-plain object/class instance', path);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new CanonicalJsonError('SYMBOL_KEY', 'symbol-keyed object property', path);
    }
    const keys = Object.getOwnPropertyNames(value);
    const entries = [];
    for (const key of keys) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) continue;
      if (!Object.hasOwn(desc, 'value')) {
        throw new CanonicalJsonError('ACCESSOR_PROPERTY', 'getter/setter property', `${path}${escapePathKey(key)}`);
      }
      if (!desc.enumerable) {
        throw new CanonicalJsonError('NON_ENUMERABLE_PROPERTY', 'non-enumerable property', `${path}${escapePathKey(key)}`);
      }
      if (key.length > maxStringLength) {
        throw new CanonicalJsonError('MAX_STRING_LENGTH_EXCEEDED',
          `key exceeds ${maxStringLength} UTF-16 code units`, path);
      }
      // Validate key encoding before sorting so lone-surrogate keys fail consistently.
      const encodedKey = encodeString(key, `${path}${escapePathKey(key)}`);
      entries.push({ key, encodedKey, value: desc.value });
    }
    entries.sort((a, b) => compareUtf16(a.key, b.key));
    active.add(value);
    const parts = new Array(entries.length);
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      parts[i] = `${entry.encodedKey}:${encode(entry.value, depth + 1, `${path}${escapePathKey(entry.key)}`)}`;
    }
    active.delete(value);
    return `{${parts.join(',')}}`;
  }

  return encode(root, 0, '$');
}

export function canonicalJsonBytes(value) {
  return Buffer.from(canonicalJson(value), 'utf8');
}
