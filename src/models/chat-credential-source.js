// Pure Legacy credential / endpoint binding authority.
// Single source of truth for Provider key precedence and Provider→baseURL binding.
const MASK = '******';

function credentialValue(raw) {
  const value = String(raw ?? '').trim();
  return !value || value === MASK ? '' : value;
}

function providersOf(cfg) {
  return Array.isArray(cfg?.providers) ? cfg.providers : [];
}

/** Resolve a single provider's own credential (dshProviderKeys[id] > provider.apiKey). */
export function resolveProviderCredentialSource(cfg, providerOrId, { rejectAllStars = false } = {}) {
  const id = typeof providerOrId === 'string'
    ? providerOrId.trim()
    : String(providerOrId?.id ?? '').trim();
  if (!id) return { apiKey: '', source: 'MISSING' };
  const usable = (value) => {
    const key = credentialValue(value);
    return key && !(rejectAllStars && /^\*+$/.test(key)) ? key : '';
  };
  const dshKey = usable(cfg?.dshProviderKeys?.[id]);
  if (dshKey) return { apiKey: dshKey, source: 'DSH_PROVIDER_KEYS' };
  const provider = typeof providerOrId === 'object' && providerOrId && typeof providerOrId === 'object'
    ? providerOrId
    : providersOf(cfg).find(item => item && item.id === id);
  const legacyKey = usable(provider?.apiKey);
  if (legacyKey) return { apiKey: legacyKey, source: 'PROVIDER_LEGACY_KEY' };
  return { apiKey: '', source: 'MISSING' };
}

// Pure Legacy primary credential selection. No endpoint authorization is granted here.
export function resolveChatCredentialSource(cfg) {
  const pid = String(cfg?.api?.provider ?? '').trim();
  if (pid) {
    const fromProvider = resolveProviderCredentialSource(cfg, pid);
    if (fromProvider.apiKey) return fromProvider;
  }
  const direct = credentialValue(cfg?.api?.apiKey);
  return { apiKey: direct, source: direct ? 'LEGACY_API_KEY' : 'MISSING' };
}

export function resolveApiKey(cfg) {
  return resolveChatCredentialSource(cfg).apiKey;
}

/** Find the uniquely bound provider with a baseURL; ambiguous/unknown returns null. */
export function resolveBoundProvider(cfg, providerId) {
  const pid = String(providerId ?? '').trim();
  if (!pid) return null;
  const matches = providersOf(cfg).filter(item => item && String(item.id ?? '') === pid);
  if (matches.length !== 1) return null;
  const provider = matches[0];
  const baseUrl = String(provider.baseURL ?? '').trim();
  return baseUrl ? { provider, providerId: pid, baseUrl } : null;
}

/**
 * Effective API for chat/structured calls: resolved credential + selected Provider's
 * baseURL binding. A Provider-derived key is never paired with an unbound baseUrl:
 * if the selected Provider is missing/ambiguous/has no baseURL, the key is cleared
 * (fail closed) instead of sending it to a legacy api.baseUrl.
 */
export function effectiveApi(cfg = {}) {
  const api = { ...(cfg?.api ?? {}), apiKey: resolveApiKey(cfg) };
  const pid = String(cfg?.api?.provider ?? '').trim();
  if (!pid) return api;
  const bound = resolveBoundProvider(cfg, pid);
  if (bound) {
    api.baseUrl = bound.baseUrl;
    return api;
  }
  const selected = resolveChatCredentialSource(cfg);
  if (selected.source === 'DSH_PROVIDER_KEYS' || selected.source === 'PROVIDER_LEGACY_KEY') api.apiKey = '';
  return api;
}

/** Re-bind a caller-supplied api object to the selected Provider's saved baseURL if present. */
export function bindApiToProvider(api, cfg = {}) {
  if (!api || typeof api !== 'object') return api;
  const pid = String(api.provider ?? '').trim();
  if (!pid) return api;
  const bound = resolveBoundProvider(cfg, pid);
  if (bound) return { ...api, baseUrl: bound.baseUrl };
  const providerCredential = resolveProviderCredentialSource(cfg, pid);
  if (providerCredential.apiKey && String(api.apiKey ?? '').trim() === providerCredential.apiKey) {
    return { ...api, apiKey: '' };
  }
  return api;
}

/** Resolve a fallback provider endpoint (baseUrl + unified credential precedence). */
export function resolveProviderEndpoint(providerId, cfg = {}) {
  const bound = resolveBoundProvider(cfg, providerId);
  if (!bound) return null;
  const credential = resolveProviderCredentialSource(cfg, bound.provider);
  return { baseUrl: bound.baseUrl, apiKey: credential.apiKey };
}

/**
 * Merge a per-request API override on top of the effective Provider-bound API
 * without letting a Provider-derived key travel to an unbound/attacker baseUrl.
 */
export function mergeEffectiveApiOverride(cfg = {}, override = null) {
  const base = effectiveApi(cfg);
  if (!override || typeof override !== 'object') return base;
  const merged = { ...base, ...override };
  if (override.provider !== undefined) {
    const pid = String(override.provider ?? '').trim();
    const bound = pid ? resolveBoundProvider(cfg, pid) : null;
    if (!bound) {
      merged.apiKey = '';
    } else {
      merged.baseUrl = bound.baseUrl;
      if (override.apiKey === undefined) {
        merged.apiKey = resolveProviderCredentialSource(cfg, bound.provider).apiKey || base.apiKey;
      }
    }
  } else if (override.baseUrl !== undefined && String(override.baseUrl) !== String(base.baseUrl ?? '')
    && (override.apiKey === undefined || String(override.apiKey) === String(base.apiKey))) {
    const source = resolveChatCredentialSource(cfg).source;
    if (source === 'DSH_PROVIDER_KEYS' || source === 'PROVIDER_LEGACY_KEY') merged.apiKey = '';
  }
  return merged;
}
