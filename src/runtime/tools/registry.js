// Tool definition registry.
//
// Separation of concerns:
//   · display/list: registered definitions (trusted or not);
//   · model exposure: projectModelDefinitions() exposes only trusted definitions
//     and only the model-facing {name, description, parameters} projection;
//   · execution authorization: the executor accepts only trusted definitions AND
//     still asks the policy port. Registering a tool is never authorization.
//
// Trust is set only by the caller of register(definition, { trusted: true }).
// A definition's own `trusted` field is ignored by register(); constructor
// `definitions` entries may use wrapper objects `{ definition, trusted, replace }`.
import { ToolError, TOOL_ERROR_CODE as E } from './errors.js';
import { normalizeSchema } from './schema.js';
import { TOOL_SIDE_EFFECTS, DEFAULT_TOOL_SIDE_EFFECT } from './policy.js';
import { isPlainObject, deepFreeze } from './util.js';

export const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const BOOLEAN_FIELDS = ['parallel', 'dedupe', 'cache', 'retryable', 'requiresApproval'];
const MAX_TIMEOUT_MS = 600000;

function metadataOf(metadata) {
  if (metadata === undefined) return Object.freeze({});
  if (!isPlainObject(metadata)) throw new ToolError(E.INVALID_DEFINITION, 'tool metadata must be a plain object');
  let cloned;
  try {
    cloned = JSON.parse(JSON.stringify(metadata));
  } catch {
    throw new ToolError(E.INVALID_DEFINITION, 'tool metadata must be JSON-serializable');
  }
  return deepFreeze(cloned);
}

function createStoredDefinition(definition, trusted) {
  if (!isPlainObject(definition)) throw new ToolError(E.INVALID_DEFINITION, 'tool definition must be a plain object');
  const name = definition.name;
  if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
    throw new ToolError(E.INVALID_NAME, 'tool name must match [a-zA-Z0-9_-]{1,64}');
  }
  if (typeof definition.handler !== 'function') {
    throw new ToolError(E.INVALID_DEFINITION, `tool ${name} handler must be a function`);
  }
  const description = definition.description === undefined ? '' : definition.description;
  if (typeof description !== 'string') {
    throw new ToolError(E.INVALID_DEFINITION, `tool ${name} description must be a string`);
  }
  const parameters = normalizeSchema(
    definition.parameters === undefined
      ? { type: 'object', properties: {}, additionalProperties: false }
      : definition.parameters
  );
  const sideEffect = definition.sideEffect === undefined ? DEFAULT_TOOL_SIDE_EFFECT : definition.sideEffect;
  if (!TOOL_SIDE_EFFECTS.includes(sideEffect)) {
    throw new ToolError(E.INVALID_DEFINITION, `tool ${name} has an invalid sideEffect`);
  }
  const booleans = {};
  for (const field of BOOLEAN_FIELDS) {
    const value = definition[field];
    if (value !== undefined && typeof value !== 'boolean') {
      throw new ToolError(E.INVALID_DEFINITION, `tool ${name} ${field} must be a boolean`);
    }
    booleans[field] = value === true;
  }
  const timeoutMs = definition.timeoutMs === undefined ? 0 : definition.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ToolError(E.INVALID_DEFINITION, `tool ${name} timeoutMs must be an integer between 0 and ${MAX_TIMEOUT_MS}`);
  }
  const stored = {
    name,
    description,
    parameters,
    handler: definition.handler,
    sideEffect,
    trusted: trusted === true,
    parallel: booleans.parallel,
    dedupe: booleans.dedupe,
    cache: booleans.cache,
    retryable: booleans.retryable,
    timeoutMs,
    requiresApproval: booleans.requiresApproval,
    metadata: metadataOf(definition.metadata)
  };
  return Object.freeze(stored);
}

/**
 * Create a tool registry.
 * @param {{definitions?: Array}} [options]
 */
export function createToolRegistry(options = {}) {
  const input = options === undefined || options === null ? {} : options;
  if (!isPlainObject(input)) throw new ToolError(E.INVALID_ARGUMENT, 'registry options must be an object');
  const initial = input.definitions === undefined ? [] : input.definitions;
  if (!Array.isArray(initial)) throw new ToolError(E.INVALID_ARGUMENT, 'definitions must be an array');

  const entries = new Map();
  const revisions = new Map();
  let revision = 0;

  const registry = {
    get revision() { return revision; },

    register(definition, registerOptions = {}) {
      const opts = registerOptions === undefined || registerOptions === null ? {} : registerOptions;
      if (!isPlainObject(opts)) throw new ToolError(E.INVALID_ARGUMENT, 'register options must be an object');
      if (opts.trusted !== undefined && typeof opts.trusted !== 'boolean') {
        throw new ToolError(E.INVALID_ARGUMENT, 'register trusted must be a boolean');
      }
      if (opts.replace !== undefined && typeof opts.replace !== 'boolean') {
        throw new ToolError(E.INVALID_ARGUMENT, 'register replace must be a boolean');
      }
      const name = definition && typeof definition === 'object' ? definition.name : undefined;
      if (typeof name === 'string' && entries.has(name) && opts.replace !== true) {
        throw new ToolError(E.ALREADY_EXISTS, `tool ${name} is already registered`);
      }
      const stored = createStoredDefinition(definition, opts.trusted === true);
      revision += 1;
      entries.set(stored.name, stored);
      revisions.set(stored.name, revision);
      return stored;
    },

    get(name) {
      if (typeof name !== 'string') return null;
      return entries.get(name) ?? null;
    },

    has(name) {
      return typeof name === 'string' && entries.has(name);
    },

    list() {
      return [...entries.values()];
    },

    remove(name) {
      if (typeof name !== 'string' || !entries.has(name)) return false;
      entries.delete(name);
      revisions.delete(name);
      revision += 1;
      return true;
    },

    revisionOf(name) {
      if (typeof name !== 'string') return 0;
      return revisions.get(name) ?? 0;
    },

    clear() {
      const count = entries.size;
      entries.clear();
      revisions.clear();
      revision += 1;
      return count;
    },

    /**
     * Model-facing projection. Untrusted definitions are never projected.
     * `allow` (array or {allow}) narrows the visible set; omission exposes all
     * trusted definitions. An explicit empty array exposes none.
     */
    projectModelDefinitions(projectOptions = {}) {
      let allow;
      if (Array.isArray(projectOptions)) {
        allow = projectOptions;
      } else {
        const opts = projectOptions === undefined || projectOptions === null ? {} : projectOptions;
        if (!isPlainObject(opts)) throw new ToolError(E.INVALID_ARGUMENT, 'projection options must be an object');
        allow = opts.allow;
      }
      if (allow !== undefined && !Array.isArray(allow)) {
        throw new ToolError(E.INVALID_ARGUMENT, 'projection allow must be an array');
      }
      const allowSet = allow === undefined ? null : new Set(allow.filter((item) => typeof item === 'string'));
      const visible = [];
      for (const definition of entries.values()) {
        if (definition.trusted !== true) continue;
        if (allowSet !== null && !allowSet.has(definition.name)) continue;
        visible.push(Object.freeze({
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters
        }));
      }
      return visible;
    }
  };

  // Constructor definitions are registered untrusted unless wrapped as
  // { definition, trusted, replace }. This keeps the default fail-closed.
  for (const item of initial) {
    if (item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'definition')) {
      registry.register(item.definition, { trusted: item.trusted === true, replace: item.replace === true });
    } else {
      registry.register(item, { trusted: false });
    }
  }

  return Object.freeze(registry);
}
