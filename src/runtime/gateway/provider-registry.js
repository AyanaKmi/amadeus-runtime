// Explicit Provider Registry.
//
// Lifecycle: register -> get/list -> remove/clear/close. Removing/replacing/clearing
// retires a provider through its optional close()/dispose() hook (errors are ignored so
// cleanup never masks the registry result). A closed registry rejects new registrations
// and no longer resolves providers.
import { ModelError } from './errors.js';
import { isPlainObject, isProviderId } from './request.js';

const KIND_RE = /^[a-z][a-z0-9-]{0,31}$/;

function configError(field, providerId = null) {
  throw new ModelError('CONFIG_ERROR', { field, providerId });
}

function notFound(id) {
  throw new ModelError('PROVIDER_NOT_FOUND', { providerId: isProviderId(id) ? id : null });
}

function validateProvider(id, provider) {
  if (!isProviderId(id)) configError('providerId');
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) configError('provider', id);
  if (provider.id !== id) configError('provider.id', id);
  if (typeof provider.kind !== 'string' || !KIND_RE.test(provider.kind)) configError('provider.kind', id);
  const capabilities = provider.capabilities;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    configError('provider.capabilities', id);
  }
  if (typeof capabilities.tools !== 'boolean') configError('provider.capabilities.tools', id);
  if (capabilities.streaming !== false) configError('provider.capabilities.streaming', id);
  if (typeof provider.complete !== 'function') configError('provider.complete', id);
  return provider;
}

function retire(provider) {
  if (!provider || typeof provider !== 'object') return;
  for (const hook of ['close', 'dispose']) {
    if (typeof provider[hook] === 'function') {
      try { provider[hook](); } catch { /* cleanup must not mask registry operations */ }
      return;
    }
  }
}

/**
 * @param {{ providers?: Array<object>|Record<string, object> }} [options]
 */
export function createProviderRegistry(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new ModelError('CONFIG_ERROR', { field: 'options' });
  }
  const entries = new Map();
  let closed = false;

  function register(id, provider, registerOptions = {}) {
    if (closed) configError('registry.closed', isProviderId(id) ? id : null);
    if (registerOptions !== undefined && registerOptions !== null && !isPlainObject(registerOptions)) {
      configError('options', isProviderId(id) ? id : null);
    }
    validateProvider(id, provider);
    const replace = registerOptions?.replace === true;
    if (entries.has(id)) {
      if (!replace) throw new ModelError('PROVIDER_EXISTS', { providerId: id });
      const previous = entries.get(id);
      entries.delete(id);
      if (previous !== provider) retire(previous);
    }
    entries.set(id, provider);
    return provider;
  }

  function get(id) {
    if (!isProviderId(id) || !entries.has(id)) notFound(id);
    return entries.get(id);
  }

  function has(id) {
    return isProviderId(id) && entries.has(id);
  }

  function list() {
    return [...entries.values()];
  }

  function remove(id) {
    if (!isProviderId(id) || !entries.has(id)) notFound(id);
    const provider = entries.get(id);
    entries.delete(id);
    retire(provider);
    return true;
  }

  function clear() {
    const providers = [...new Set(entries.values())];
    entries.clear();
    for (const provider of providers) retire(provider);
    return providers.length;
  }

  function close() {
    if (closed) return;
    closed = true;
    clear();
  }

  const registry = {
    register,
    get,
    has,
    list,
    remove,
    clear,
    close,
    get closed() { return closed; }
  };

  const provided = options.providers;
  if (provided !== undefined && provided !== null) {
    if (Array.isArray(provided)) {
      for (const provider of provided) {
        register(provider?.id, provider);
      }
    } else if (isPlainObject(provided)) {
      for (const [id, provider] of Object.entries(provided)) register(id, provider);
    } else {
      configError('providers');
    }
  }

  return Object.freeze(registry);
}
