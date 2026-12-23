// Endpoint policy for the OpenAI-compatible provider.
// Reuses the public provider-binding endpoint identity and trusted-transport rules
// (HTTPS or loopback only) instead of introducing a second URL policy.
import { ModelError } from './errors.js';
import { providerTestEndpointIdentity, isTrustedTransport } from '../../models/provider-test-binding.js';

/** @returns {string} normalized endpoint identity (origin + path, no trailing slash). */
export function normalizeBaseUrl(value, { providerId = null } = {}) {
  try {
    const identity = providerTestEndpointIdentity(value);
    if (!isTrustedTransport(identity)) throw new Error('transport');
    return identity;
  } catch {
    throw new ModelError('CONFIG_ERROR', { providerId, field: 'baseUrl' });
  }
}

/** Build the Chat Completions endpoint from a base URL (idempotent when already included). */
export function chatCompletionsUrl(value, { providerId = null } = {}) {
  const identity = normalizeBaseUrl(value, { providerId });
  return identity.endsWith('/chat/completions') ? identity : `${identity}/chat/completions`;
}
