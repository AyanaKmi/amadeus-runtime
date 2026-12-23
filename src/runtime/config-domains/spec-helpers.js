// Pure helpers for declarative configuration domain specs.
// Domain spec modules export plain data + optional pure validateExtra functions;
// src/runtime/config-descriptors.js is the single composition/builder/registry entry.
// This module must stay free of runtime/config.js imports (no reverse dependencies).

const FIELD_TYPES = new Set(['boolean', 'integer', 'number', 'string', 'enum', 'list', 'object']);

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function inferType(value) {
  if (Array.isArray(value)) return 'list';
  if (isPlainObject(value)) return 'object';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'string') return 'string';
  return 'object';
}

/**
 * Derive one field definition per formal default leaf (or per explicit container).
 * This keeps descriptor field tables and descriptor defaults on one data source.
 *
 * @param {object} defaults
 * @param {object} [options]
 * @param {Record<string, object>} [options.overrides] path -> field metadata overrides
 * @param {string[]} [options.containers] paths validated/normalized as whole objects
 */
export function buildFields(defaults, { overrides = {}, containers = [] } = {}) {
  if (!isPlainObject(defaults)) throw new TypeError('domain defaults must be an object');
  const containerSet = new Set(containers);
  const remainingOverrides = new Map(Object.entries(overrides));
  const fields = [];

  const push = (path, value, override) => {
    if (override && override.type) remainingOverrides.delete(path);
    else if (override) remainingOverrides.delete(path);
    const baseType = override?.type ?? inferType(value);
    if (!FIELD_TYPES.has(baseType)) throw new TypeError(`invalid descriptor field override for ${path}: ${baseType}`);
    const field = { path, type: baseType, default: value };
    if (baseType === 'string' && override?.trim === undefined) field.trim = false;
    if (override) {
      for (const [key, val] of Object.entries(override)) field[key] = val;
      // Keep default from the domain defaults object (single source).
      field.default = value;
    }
    if (field.type === 'enum' && (!Array.isArray(field.values) || !field.values.length)) {
      throw new TypeError(`enum field ${path} requires values`);
    }
    if (value === null && !field.nullable) {
      throw new TypeError(`nullable field ${path} requires an explicit nullable/type override`);
    }
    fields.push(Object.freeze(field));
  };

  const walk = (node, prefix) => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      const override = overrides[path];
      if (containerSet.has(path)) {
        push(path, value, override ?? { type: 'object' });
        continue;
      }
      if (value === null) {
        if (!override) throw new TypeError(`nullable field ${path} requires an explicit override`);
        push(path, value, override);
        continue;
      }
      if (Array.isArray(value)) {
        push(path, value, override);
        continue;
      }
      if (isPlainObject(value)) {
        if (Object.keys(value).length === 0) {
          push(path, value, override);
          continue;
        }
        if (override) {
          // Container override for a non-empty object.
          push(path, value, override);
          continue;
        }
        walk(value, path);
        continue;
      }
      push(path, value, override);
    }
  };

  walk(defaults, '');
  for (const path of remainingOverrides.keys()) {
    throw new TypeError(`descriptor override references unknown default path: ${path}`);
  }
  return Object.freeze(fields);
}

export { isPlainObject };
