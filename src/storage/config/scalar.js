// Read-only primitive projection shared by JSON/SQLite config states.
// Traverses own properties only and never returns objects/arrays; no snapshot clone.
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isScalar = value => value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

// Dotted paths support backslash escapes (\. and \\) so literal keys containing dots
// can be read without cloning the whole config; plain paths keep the fast split('.') branch.
function splitConfigPath(path) {
  if (!path.includes('\\')) return path.split('.');
  const keys = [];
  let current = '';
  for (let i = 0; i < path.length; i += 1) {
    const ch = path[i];
    if (ch === '\\' && i + 1 < path.length) {
      current += path[i + 1];
      i += 1;
    } else if (ch === '.') {
      keys.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  keys.push(current);
  return keys;
}

export function readConfigScalar(source, dottedPath, fallback) {
  if (typeof dottedPath !== 'string' || !dottedPath) return fallback;
  let value = source;
  for (const key of splitConfigPath(dottedPath)) {
    if (FORBIDDEN_KEYS.has(key)) return fallback;
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key)) return fallback;
    value = value[key];
  }
  return isScalar(value) ? value : fallback;
}
