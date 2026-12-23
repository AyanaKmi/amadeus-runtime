// Exact local Chat Completions capability; no discovery, credentials or I/O.
import { getDeepSeekCatalog } from './deepseek-capabilities.js';
export function outputLimitSupport(api = {}) {
  const unknown = { status: 'INDETERMINATE', reason: 'OUTPUT_LIMIT_CAPABILITY_UNKNOWN', protocol: 'chat-completions' };
  let url;
  try { url = new URL(api.baseUrl); } catch { return unknown; }
  if (url.origin !== 'https://api.deepseek.com' || url.username || url.password || url.search || url.hash
    || !['', '/', '/v1', '/v1/'].includes(url.pathname)) return unknown;
  const catalog = getDeepSeekCatalog(), model = catalog.models.find(m => m.id === api.model);
  const protocol = model?.protocols.find(p => p.id === 'chat-completions');
  const field = protocol?.parameters.find(p => p.name === 'max_tokens');
  if (protocol?.support.status !== 'supported' || !Number.isSafeInteger(field?.constraints.min)
    || !Number.isSafeInteger(field?.constraints.max) || model?.limits.maxOutputTokens.status !== 'supported'
    || !Number.isSafeInteger(model.limits.maxOutputTokens.value) || field.constraints.min < 1
    || Math.min(field.constraints.max, model.limits.maxOutputTokens.value) < field.constraints.min) return unknown;
  return { status: 'SUPPORTED', reason: 'EXACT_DEEPSEEK_CHAT_OUTPUT_LIMIT', protocol: 'chat-completions',
    wireField: 'max_tokens', min: field.constraints.min, max: Math.min(field.constraints.max, model.limits.maxOutputTokens.value),
    verifiedOn: catalog.verifiedOn, sourceRefs: field.sourceRefs,
    semantics: 'GENERATED_TOKENS_INCLUDING_REASONING_NOT_THINKING_BUDGET', providerAdoption: 'UNKNOWN' };
}
export const hasManagedOutputLimit = c => c?.callSiteId === 'chat-agent-completion'
  && c.operations?.some(o => o.fieldId === 'chat.output-limit' && o.op === 'SET');
export function resolveManagedOutputLimit(candidate, snapshot) {
  const support = outputLimitSupport(snapshot?.api);
  const op = candidate?.operations?.find(o => o.fieldId === 'chat.output-limit');
  if (!op || op.op === 'INHERIT') return { status: 'NOT_APPLICABLE', mode: 'INHERIT', source: 'DOMAIN_CALLER_OR_PROVIDER_DEFAULT',
    value: null, reason: 'NO_LEGACY_CONFIG_READER_CALLER_OR_OMITTED', support };
  const rejected = (status, reason) => ({ status, reason, mode: 'SET', source: 'CALL_SITE_OVERRIDE', value: null, support });
  if (candidate.callSiteId !== 'chat-agent-completion' || op.op !== 'SET' || !Number.isSafeInteger(op.value) || op.value < 1)
    return rejected('INVALID', 'OUTPUT_LIMIT_INTEGER_REQUIRED');
  if (support.status !== 'SUPPORTED') return rejected('INDETERMINATE', support.reason);
  if (op.value > support.max) return rejected('INVALID', 'OUTPUT_LIMIT_OUT_OF_RANGE');
  return { status: 'VALID', mode: 'SET', source: 'CALL_SITE_OVERRIDE', value: op.value, support,
    reason: 'MANAGED_OUTPUT_CEILING_CALLER_CAN_LOWER' };
}
/**
 * Resolve the managed Chat output ceiling against an optional caller limit.
 * The caller may omit (0) or pass a safe positive integer and can only lower
 * the ceiling. `ceiling === undefined` keeps the inherited caller/provider default.
 */
export function resolveManagedOutputTokens(maxTokens = 0, ceiling) {
  if (ceiling === undefined) return { valid: true, managed: false, maxTokens: null };
  if (maxTokens !== 0 && (!Number.isSafeInteger(maxTokens) || maxTokens < 1))
    return { valid: false, managed: true, maxTokens: null, reason: 'MANAGED_OUTPUT_CALLER_LIMIT_INVALID' };
  return { valid: true, managed: true, maxTokens: maxTokens > 0 ? Math.min(maxTokens, ceiling) : ceiling };
}
export function outputLimitWireMatches(body, maximum, expected) {
  return Number.isSafeInteger(body.max_tokens) && body.max_tokens >= 1 && body.max_tokens <= maximum
    && (expected === undefined || body.max_tokens === expected)
    && !Object.hasOwn(body, 'max_completion_tokens') && !Object.hasOwn(body, 'max_output_tokens');
}
export function outputLimitRuntimeFailure(candidate, cfg, facts) {
  if (!hasManagedOutputLimit(candidate)) return null;
  const pid = cfg?.api?.provider;
  if (pid && candidate.binding?.op !== 'SET') {
    const providers = cfg.providers?.filter(p => p?.id === pid);
    if (providers?.length !== 1 || providers[0].api !== 'openai' || !Array.isArray(providers[0].models)
      || providers[0].models.filter(m => m === cfg.api.model).length !== 1) return 'OUTPUT_LIMIT_PROVIDER_MODEL_UNCONFIRMED';
  }
  if (!facts || !['endpointPickers', 'requestTransforms'].every(k => facts[k] === 0)) return 'OUTPUT_LIMIT_STATIC_ROUTING_UNCONFIRMED';
  const fallback = cfg?.api?.fallbackModels;
  if (fallback != null && (!Array.isArray(fallback) || fallback.some(f => !f || typeof f.model !== 'string' || f.model.trim()))) return 'OUTPUT_LIMIT_FALLBACK_UNSUPPORTED';
  if (cfg?.api?.visionModel || cfg?.api?.videoModel) return 'OUTPUT_LIMIT_MODAL_ROUTING_UNSUPPORTED';
  return null;
}
