// Minimal in-memory result cache for explicitly cacheable read-only tools.
// The executor owns the scope key (Run + Session + optional identity domain) and
// only asks this port to store a composite key -> content mapping.
import { ToolError, TOOL_ERROR_CODE as E } from './errors.js';
import { isPlainObject } from './util.js';

export function createToolCache(options = {}) {
  const input = options === undefined || options === null ? {} : options;
  if (!isPlainObject(input)) throw new ToolError(E.INVALID_ARGUMENT, 'cache options must be an object');
  const maxEntries = input.maxEntries === undefined ? 64 : input.maxEntries;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new ToolError(E.INVALID_ARGUMENT, 'cache maxEntries must be a positive integer');
  }
  const maxContentChars = input.maxContentChars === undefined ? 200000 : input.maxContentChars;
  if (!Number.isSafeInteger(maxContentChars) || maxContentChars < 0) {
    throw new ToolError(E.INVALID_ARGUMENT, 'cache maxContentChars must be a non-negative integer');
  }
  const ttlMs = input.ttlMs === undefined ? 0 : input.ttlMs;
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 0) {
    throw new ToolError(E.INVALID_ARGUMENT, 'cache ttlMs must be a non-negative number');
  }
  const now = input.now === undefined ? () => Date.now() : input.now;
  if (typeof now !== 'function') throw new ToolError(E.INVALID_ARGUMENT, 'cache now must be a function');

  const entries = new Map();
  let revision = 0;

  function get(key) {
    if (typeof key !== 'string' || !key) return null;
    const entry = entries.get(key);
    if (!entry) return null;
    if (ttlMs > 0 && now() - entry.createdAt > ttlMs) {
      entries.delete(key);
      return null;
    }
    // Refresh LRU position.
    entries.delete(key);
    entries.set(key, entry);
    return entry.content;
  }

  function set(key, payload) {
    if (typeof key !== 'string' || !key) return false;
    let content;
    let scope = null;
    if (typeof payload === 'string') {
      content = payload;
    } else if (payload && typeof payload === 'object') {
      content = payload.content;
      scope = typeof payload.scope === 'string' ? payload.scope : null;
    } else {
      return false;
    }
    if (typeof content !== 'string' || content.length > maxContentChars) return false;
    entries.delete(key);
    entries.set(key, { content, scope, createdAt: now() });
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
    }
    return true;
  }

  function clearScope(scope) {
    if (typeof scope !== 'string' || !scope) return 0;
    let removed = 0;
    for (const [key, entry] of [...entries]) {
      if (entry.scope === scope) {
        entries.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) revision += 1;
    return removed;
  }

  function clear() {
    entries.clear();
    revision += 1;
  }

  return Object.freeze({
    get,
    set,
    clearScope,
    clear,
    get size() { return entries.size; },
    get revision() { return revision; }
  });
}
