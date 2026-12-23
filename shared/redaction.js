// Single source for sensitive-field classification and metadata/redaction
// declaration lists. Field allowlists at each output boundary remain boundary-
// specific; they import these primitives instead of re-copying patterns.
// Pure declarations/helpers only: no I/O, no runtime imports.

export const CONFIG_SECRET_KEY_PATTERN_SOURCE =
  '(apikey|api_key|accesstoken|access_token|githubtoken|communitykey|cookie|secret|password|privatekey|private_key|^token$)';
export const CONFIG_SECRET_KEY_PATTERN_FLAGS = 'i';
export const CONFIG_SECRET_KEY_EXCLUDE_SOURCE = 'from$';
export const CONFIG_SECRET_KEY_EXCLUDE_FLAGS = 'i';
export const CONFIG_DERIVED_FLAG_PATTERN_SOURCE = '^has[A-Z][A-Za-z0-9]*$';
export const SECRET_CONTAINER_KEYS = Object.freeze(['dshProviderKeys']);

export const CONFIG_SECRET_KEY_PATTERN = new RegExp(CONFIG_SECRET_KEY_PATTERN_SOURCE, CONFIG_SECRET_KEY_PATTERN_FLAGS);
export const CONFIG_SECRET_KEY_EXCLUDE = new RegExp(CONFIG_SECRET_KEY_EXCLUDE_SOURCE, CONFIG_SECRET_KEY_EXCLUDE_FLAGS);
export const CONFIG_DERIVED_FLAG_PATTERN = new RegExp(CONFIG_DERIVED_FLAG_PATTERN_SOURCE);

export function isConfigSecretSourceKey(key) {
  return CONFIG_SECRET_KEY_EXCLUDE.test(String(key ?? ''));
}
export function isConfigDerivedFlagKey(key) {
  return CONFIG_DERIVED_FLAG_PATTERN.test(String(key ?? ''));
}
export function isConfigSecretKeyName(key) {
  const name = String(key ?? '');
  if (isConfigDerivedFlagKey(name)) return false;
  if (isConfigSecretSourceKey(name)) return false;
  return CONFIG_SECRET_KEY_PATTERN.test(name);
}
export function isSecretContainerKey(key) {
  return SECRET_CONTAINER_KEYS.includes(String(key ?? ''));
}

// Observability logger metadata projection allowlist.
export const LOG_METADATA_FIELDS = Object.freeze([
  'purposeId', 'status', 'outcome', 'stage', 'consumer', 'operationId', 'phase',
  'logical', 'artifactCleanup', 'code', 'durationMs', 'count', 'attempt',
  'httpStatus', 'enabled', 'enforced', 'verdict'
]);
export const LOG_METADATA_STRING_SOURCE = '^[\\w./:-]{1,160}$';
export const LOG_METADATA_STRING_FLAGS = '';
export const LOG_ERROR_CODE_SOURCE = '^[A-Z_0-9]{1,40}$';
export const LOG_ERROR_CODE_FLAGS = '';

// Lineage/audit detail redaction key matcher (retained as its own boundary rule
// because audit keys are broader than config keys).
export const LINEAGE_AUDIT_SECRET_KEY_SOURCE =
  '^(api[_-]?key|secret|secrets|password|passwd|token|authorization|cookie|credential|private[_-]?key|access[_-]?token|refresh[_-]?token|.*[_-](key|secret|token|password))$';
export const LINEAGE_AUDIT_SECRET_KEY_FLAGS = 'i';
export const LINEAGE_AUDIT_REDACTED_VALUE = '[redacted]';

// Notification model-log response metadata whitelist.
export const NOTIFICATION_FINISH_REASONS = Object.freeze([
  'stop', 'length', 'tool_calls', 'content_filter', 'insufficient_system_resource'
]);
export const NOTIFICATION_USAGE_KEYS = Object.freeze([
  'prompt_tokens', 'completion_tokens', 'total_tokens',
  'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens'
]);

// Shared secret-text redaction primitives used by task-bridge and future
// output boundaries. Each rule is declarative (source/flags/replacement).
// Rules are bounded so nested JSON/error logs keep their surrounding fields;
// quoted values retain their quote characters while the value is replaced.
export const SENSITIVE_TEXT_RULES = Object.freeze([
  Object.freeze({ id: 'bearer', source: '\\bBearer\\s+[^\\s"\',;}\\]]+', flags: 'gi', replacement: 'Bearer [redacted]' }),
  Object.freeze({ id: 'sk-token', source: '\\bsk-[a-zA-Z0-9_-]{8,}', flags: 'gi', replacement: '[redacted]' }),
  Object.freeze({
    id: 'cookie-authorization',
    source: '(\\b(?:cookie|set-cookie|authorization)\\s*["\']?\\s*[:=]\\s*)(["\']?)([^\\n\\r,}]+?)\\2(?=$|[\\n\\r,}])',
    flags: 'gi',
    replacement: '$1$2[redacted]$2'
  }),
  Object.freeze({
    id: 'key-value',
    source: "((?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|auth[ _-]?token|token|secret|password|passwd|pwd|credentials?|auth(?:orization)?|密码)\\s*[\"']?\\s*[:=：]\\s*)(?![\"'])[^\\s,;，；\"'}]+",
    flags: 'gi',
    replacement: '$1[redacted]'
  }),
  Object.freeze({
    id: 'key-value-quoted',
    source: "((?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|auth[ _-]?token|token|secret|password|passwd|pwd|credentials?|auth(?:orization)?|密码)\\s*[\"']?\\s*[:=：]\\s*)([\"'])((?:\\\\.|[^\\n])*?)\\2",
    flags: 'gi',
    replacement: '$1$2[redacted]$2'
  })
]);
export const SENSITIVE_TEXT_PLACEHOLDER = '[redacted]';

// Compile once at module load (the old implementation built new RegExp
// objects on every call). `detect` is a separate non-global instance so
// hasSensitiveText never mutates shared lastIndex state.
const COMPILED_SENSITIVE_RULES = SENSITIVE_TEXT_RULES.map(rule => {
  const flags = rule.flags.includes('g') ? rule.flags : `${rule.flags}g`;
  return Object.freeze({
    ...rule,
    pattern: new RegExp(rule.source, flags),
    detect: new RegExp(rule.source, rule.flags.replace(/g/g, ''))
  });
});

const REPLACEMENT_CACHE = new Map();
function replacementFor(rule, mark) {
  if (mark === SENSITIVE_TEXT_PLACEHOLDER) return rule.replacement;
  const key = `${rule.id}\u0000${mark}`;
  let value = REPLACEMENT_CACHE.get(key);
  if (value === undefined) {
    value = rule.replacement.split(SENSITIVE_TEXT_PLACEHOLDER).join(mark);
    if (REPLACEMENT_CACHE.size >= 64) REPLACEMENT_CACHE.clear();
    REPLACEMENT_CACHE.set(key, value);
  }
  return value;
}

/**
 * Apply the shared sensitive-text rules without per-boundary regex copies.
 * `secrets` are literal values to mask first; `placeholder` lets a boundary keep
 * its established marker while the patterns stay single-sourced here.
 */
export function redactSensitiveText(value, { secrets = [], maxLength = Infinity, placeholder = SENSITIVE_TEXT_PLACEHOLDER } = {}) {
  const mark = String(placeholder || SENSITIVE_TEXT_PLACEHOLDER);
  let text = String(value ?? '');
  for (const raw of Array.isArray(secrets) ? secrets : [secrets]) {
    const secret = String(raw ?? '');
    if (secret.length >= 6) text = text.split(secret).join(mark);
  }
  for (const rule of COMPILED_SENSITIVE_RULES) {
    const replacement = replacementFor(rule, mark);
    rule.pattern.lastIndex = 0;
    text = text.replace(rule.pattern, replacement);
  }
  if (Number.isFinite(maxLength)) return text.slice(0, Math.max(1, Number(maxLength) || 1));
  return text;
}

/**
 * Boolean sensor for boundaries that deliberately reject/withhold content
 * containing credentials instead of replacing text. Boundary-specific extra
 * classes (private keys, gh/AKIA/xox, URL credentials, ...) can be OR-ed
 * around this shared contract.
 */
export function hasSensitiveText(value, { secrets = [] } = {}) {
  const text = String(value ?? '');
  for (const raw of Array.isArray(secrets) ? secrets : [secrets]) {
    const secret = String(raw ?? '');
    if (secret.length >= 6 && text.includes(secret)) return true;
  }
  for (const rule of COMPILED_SENSITIVE_RULES) {
    rule.detect.lastIndex = 0;
    if (rule.detect.test(text)) return true;
  }
  return false;
}

/**
 * Source-reference redaction: keep only scheme+host or a plain identifier;
 * strip query/credentials/overlong fragments. Shared by media source specs
 * (default 200 chars) and vision observability (160 chars).
 */
export function sanitizeSourceReference(value, { maxChars = 200 } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^data:/i.test(raw)) return 'data:<inline>';
  try {
    if (/^https?:\/\//i.test(raw)) {
      const url = new URL(raw);
      return `${url.protocol}//${url.host}/…`.slice(0, maxChars);
    }
  } catch { /* invalid URL falls through to generic clipping */ }
  // Strip only real query/fragment suffixes (`?...` / `&...`), keeping
  // internal fragment identifiers like `message:12#3`.
  return raw.replace(/(?:\?[^\s]*|&[^\s]*)$/, '').slice(0, maxChars);
}
