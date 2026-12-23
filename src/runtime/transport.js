// L2 network boundary port. Default is global fetch unless a mock/instance
// transport is bound. Isolation is explicit per model environment or request;
// the historical module-level setter remains a lower-priority test default.
import { AsyncLocalStorage } from 'node:async_hooks';

let defaultTransport = null;
const transportContext = new AsyncLocalStorage();

function asTransport(impl) {
  return typeof impl === 'function' ? impl : null;
}

/** Historical test seam: installs the process default transport. */
export function setTransport(impl) {
  defaultTransport = asTransport(impl);
}

/** Historical test seam: clears only the process default transport. */
export function resetTransport() {
  defaultTransport = null;
}

export function getDefaultTransport() {
  return defaultTransport;
}

/**
 * Resolve transport with priority:
 * explicit argument -> active environment/request context -> process default -> global fetch.
 */
export function resolveTransport(explicit = null) {
  const scoped = transportContext.getStore()?.transport;
  return asTransport(explicit) || asTransport(scoped) || asTransport(defaultTransport) || null;
}

/**
 * Run an async/sync operation with an isolated transport binding.
 * The AsyncLocalStorage context follows awaits, retries, fallbacks and timers.
 */
export function withTransport(impl, fn) {
  if (typeof fn !== 'function') throw new TypeError('withTransport requires a function');
  const transport = asTransport(impl);
  // Always enter an explicit context (even with null) so a nested unbound
  // environment does not accidentally inherit an outer environment transport.
  return transportContext.run({ transport }, fn);
}

export const runWithTransport = withTransport;

export function transportFetch(url, options, override = undefined) {
  let explicit = asTransport(override);
  let finalOptions = options;
  if (options && typeof options === 'object'
    && Object.prototype.hasOwnProperty.call(options, 'transport')
    && typeof options.transport === 'function') {
    const { transport, ...rest } = options;
    if (!explicit) explicit = transport;
    finalOptions = rest;
  }
  const impl = resolveTransport(explicit) || globalThis.fetch;
  if (impl === globalThis.fetch) return globalThis.fetch(url, finalOptions);
  return impl(url, finalOptions);
}

function environmentTransportOption(environment, args) {
  const base = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  if (environment.transport) base.transport = environment.transport;
  return base;
}

let registeredModelClient = null;

/**
 * Register the shared model client (called once by src/models/llm.js at module
 * evaluation). Environment methods stay thin transport-bound wrappers around
 * the authoritative llm.js implementation without a transport->llm import cycle.
 */
export function registerModelClient(client) {
  if (!client || typeof client.chatCompletion !== 'function') return false;
  registeredModelClient = client;
  return true;
}

function requireModelClient() {
  if (!registeredModelClient) {
    const error = new Error('MODEL_CLIENT_NOT_LOADED');
    error.code = 'MODEL_CLIENT_NOT_LOADED';
    throw error;
  }
  return registeredModelClient;
}

/**
 * Create an isolated model environment bound to its own transport.
 * The returned methods execute through the shared model client (src/models/llm.js)
 * under an AsyncLocalStorage binding, and also pass the transport explicitly so
 * retries, degradation and provider fallback cannot switch to another environment.
 */
export function createModelEnvironment(options = {}) {
  const normalized = typeof options === 'function' ? { transport: options } : (options || {});
  const bound = asTransport(normalized.transport);
  let closed = false;
  const environment = {
    name: String(normalized.name || ''),
    transport: bound,
    get closed() { return closed; },
    transportFetch(url, requestOptions, override = undefined) {
      return transportFetch(url, requestOptions, override ?? bound ?? undefined);
    },
    withTransport(fn) {
      return withTransport(bound, fn);
    },
    run(fn) {
      return withTransport(bound, fn);
    },
    bind(fn) {
      if (typeof fn !== 'function') throw new TypeError('bind requires a function');
      return (...args) => withTransport(bound, () => fn(...args));
    },
    async chatCompletion(args = {}) {
      if (closed) throw Object.assign(new Error('MODEL_ENVIRONMENT_CLOSED'), { code: 'MODEL_ENVIRONMENT_CLOSED' });
      const llm = requireModelClient();
      return withTransport(bound, () => llm.chatCompletion(environmentTransportOption(environment, args)));
    },
    async chatCompletionWithRetry(args = {}, retries = 2) {
      if (closed) throw Object.assign(new Error('MODEL_ENVIRONMENT_CLOSED'), { code: 'MODEL_ENVIRONMENT_CLOSED' });
      const llm = requireModelClient();
      return withTransport(bound, () => llm.chatCompletionWithRetry(environmentTransportOption(environment, args), retries));
    },
    async listModels(args = {}) {
      if (closed) throw Object.assign(new Error('MODEL_ENVIRONMENT_CLOSED'), { code: 'MODEL_ENVIRONMENT_CLOSED' });
      const llm = requireModelClient();
      const input = args && typeof args === 'object' ? { ...args } : {};
      if (bound) input.transport = bound;
      return withTransport(bound, () => llm.listModels(input));
    },
    /** Releasing one environment never clears another environment or global default. */
    close() {
      closed = true;
      return { ok: true, released: true };
    },
    dispose() {
      return this.close();
    },
  };
  if (typeof normalized.onClose === 'function') {
    const originalClose = environment.close;
    environment.close = () => {
      const result = originalClose.call(environment);
      try { normalized.onClose(); } catch { /* observer isolation */ }
      return result;
    };
  }
  return Object.freeze(environment);
}
