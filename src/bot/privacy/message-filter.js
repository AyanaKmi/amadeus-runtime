export const validIgnoredPrefix = value => typeof value === 'string' && value.length >= 1 && value.length <= 32
  && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value) && !/\[CQ:/i.test(value);
export const validIgnoredPrefixes = value => Array.isArray(value) && value.length <= 20
  && value.every(validIgnoredPrefix) && new Set(value).size === value.length;
export function matchesIgnoredPrefix(settings, text) {
  return settings?.messageFilterEnabled === true && typeof text === 'string'
    && (settings.ignoredPrefixes ?? []).some(prefix => text.trimStart().startsWith(prefix));
}
