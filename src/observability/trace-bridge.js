// Thin trace seam for low-level modules (for example SkillManager hooks) that
// must not import the host trace/config store just to emit optional diagnostics.
//
// Ownership model:
// - Process-level default: `registerTraceSpanProvider(provider)` installs the
//   default provider for this process. `observability/trace.js` calls this at
//   import time with `traceSpan`; existing callers keep working unchanged. The
//   registration returns a handle whose `release()` clears only its own entry.
// - Scoped binding: `withTraceSpanProvider(providerOrHandle, fn)` binds a
//   provider (or provider handle) to an async call chain via AsyncLocalStorage.
//   Parallel instances/requests in the same process stay isolated; nested
//   scopes override and restore automatically.
// - Release semantics: `handle.release()` is idempotent and only disables the
//   entry it owns. A stale handle release never clears a newer registration.
//   Inside a scope whose entry was released, emissions are no-ops and never
//   fall back to the process default (or a newer instance's provider).
// - Diagnostics are strictly optional: provider/provider-resolution errors,
//   non-function returns and end-function throws are swallowed and never change
//   business return values or thrown errors.
import { AsyncLocalStorage } from 'node:async_hooks';

const noop = () => {};
const scopes = new AsyncLocalStorage();
const entriesByHandle = new WeakMap();
let defaultEntry = null;

function createEntry(provider) {
  return { provider: typeof provider === 'function' ? provider : null, active: true };
}

function releaseEntry(entry) {
  if (!entry || !entry.active) return false;
  entry.active = false;
  entry.provider = null;
  if (defaultEntry === entry) defaultEntry = null;
  return true;
}

function createHandle(entry) {
  const handle = Object.freeze({
    get active() { return Boolean(entry?.active); },
    release() { return releaseEntry(entry); },
  });
  entriesByHandle.set(handle, entry);
  return handle;
}

// Shared released handle for no-op registrations; mapped to a disabled entry.
const inertHandle = Object.freeze({
  get active() { return false; },
  release() { return false; },
});
entriesByHandle.set(inertHandle, null);

function expectedEntry(options) {
  if (options === undefined || options === null) return { provided: false, entry: null };
  const raw = typeof options === 'object' && !entriesByHandle.has(options) && Object.hasOwn(options, 'expected')
    ? options.expected
    : options;
  if (raw === undefined || raw === null) return { provided: false, entry: null };
  return { provided: true, entry: entriesByHandle.has(raw) ? entriesByHandle.get(raw) : null };
}

/**
 * Create a provider handle that can be bound to async scopes via
 * `withTraceSpanProvider(handle, fn)` and released independently. It does not
 * install a process default. Invalid providers yield an inert handle.
 */
export function createTraceSpanProvider(provider) {
  if (typeof provider !== 'function') return inertHandle;
  return createHandle(createEntry(provider));
}

/**
 * Install (or, with a null provider, conditionally clear) the process-level
 * default provider. Returns a handle that owns this specific registration.
 *
 * Compatibility cleanup: `registerTraceSpanProvider(null)` is safe and does
 * not clear a registration it does not own. To clear a specific registration,
 * pass its handle as `options.expected` (or call `handle.release()`).
 * `registerTraceSpanProvider(provider, { expected })` also refuses to replace a
 * default that is no longer owned by `expected`.
 */
export function registerTraceSpanProvider(provider, options = null) {
  const expected = expectedEntry(options);
  if (expected.provided && (expected.entry === null || defaultEntry !== expected.entry)) return inertHandle;
  if (typeof provider !== 'function') {
    if (!expected.provided) return inertHandle;
    const owned = expected.entry;
    releaseEntry(owned);
    return inertHandle;
  }
  const entry = createEntry(provider);
  defaultEntry = entry;
  return createHandle(entry);
}

/**
 * Bind a provider for the duration of `fn` (including its async continuations,
 * timers and nested calls). `providerOrHandle` may be a provider function, a
 * handle from `createTraceSpanProvider`/`registerTraceSpanProvider`, or nullish
 * to explicitly disable tracing inside the scope without falling back to the
 * process default.
 */
export function withTraceSpanProvider(providerOrHandle, fn) {
  let entry = null;
  if (typeof providerOrHandle === 'function') {
    entry = createEntry(providerOrHandle);
  } else if (providerOrHandle && typeof providerOrHandle === 'object' && entriesByHandle.has(providerOrHandle)) {
    entry = entriesByHandle.get(providerOrHandle);
  }
  return scopes.run(entry, fn);
}

function resolveEntry() {
  const scoped = scopes.getStore();
  return scoped !== undefined ? scoped : defaultEntry;
}

/**
 * Emit one optional trace span. Always returns a callable end function; never
 * throws and never propagates provider/end failures to the caller.
 */
export function emitTraceSpan(stage, meta = {}) {
  try {
    const entry = resolveEntry();
    if (!entry || entry.active !== true) return noop;
    const provider = entry.provider;
    if (typeof provider !== 'function') return noop;
    let end;
    try {
      end = provider(stage, meta);
    } catch {
      return noop;
    }
    if (typeof end !== 'function') return noop;
    return (...args) => {
      try { end(...args); } catch { /* end diagnostics cannot affect business */ }
    };
  } catch {
    return noop;
  }
}
