// Pure input/binding policy shared by the management test route and static binding preview. No config reads,
// credential discovery, network, writes or changes to chat/fallback clients.
import { resolveProviderCredentialSource } from './chat-credential-source.js';
import { providerTestEndpointIdentity, isTrustedTransport } from './http-policy.js';
export { providerTestEndpointIdentity, isTrustedTransport };

const fail = (code = 'PROVIDER_TEST_BINDING_REQUIRED') => {
  throw Object.assign(Error(code === 'PROVIDER_TEST_INVALID_INPUT'
    ? '测试端点或模型格式无效；不允许凭据、查询参数或片段出现在端点中'
    : '测试密钥未提供，且无法确认唯一的已保存端点凭据绑定；请提供测试密钥或保存正确的 Provider 绑定'), { code });
};

const savedIdentity = value => {
  try { return providerTestEndpointIdentity(value); } catch { return null; }
};
const usableKey = value => typeof value === 'string' && value.trim() && !/^\*+$/.test(value.trim())
  && !/[\x00-\x1f\x7f]/.test(value.trim()) ? value.trim() : '';

export function resolveProviderTestInput(input, cfg = {}) {
  const baseUrl = providerTestEndpointIdentity(input?.baseUrl);
  if (typeof input?.model !== 'string' || !input.model.trim() || /[\x00-\x1f\x7f]/.test(input.model)) fail('PROVIDER_TEST_INVALID_INPUT');
  if (input.apiKey != null && typeof input.apiKey !== 'string') fail('PROVIDER_TEST_INVALID_INPUT');
  const explicit = usableKey(input.apiKey);
  if (typeof input.apiKey === 'string' && /[\x00-\x1f\x7f]/.test(input.apiKey.trim())) fail('PROVIDER_TEST_INVALID_INPUT');
  if (explicit) return { baseUrl, apiKey: explicit, model: input.model.trim() };

  const all = Array.isArray(cfg.providers) ? cfg.providers : [];
  const providerId = input.providerId == null ? '' : input.providerId;
  if (typeof providerId !== 'string') fail();
  let matches;
  if (providerId) {
    const byId = all.filter(p => p?.id === providerId);
    if (byId.length !== 1 || savedIdentity(byId[0].baseURL) !== baseUrl) fail();
    matches = byId;
  } else {
    matches = all.filter(p => p && savedIdentity(p.baseURL) === baseUrl);
    if (matches.length > 1) fail(); // Existing UI may omit ID; never guess among keys.
  }
  const provider = matches[0];
  if (provider && (typeof provider.id !== 'string' || !provider.id || all.filter(p => p?.id === provider.id).length !== 1)) fail();
  let apiKey = provider ? usableKey(resolveProviderCredentialSource(cfg, provider.id, { rejectAllStars: true }).apiKey) : '';
  // Legacy manual API is a saved endpoint/key binding too. If a provider is
  // selected, it must itself exist and bind this exact endpoint before fallback.
  if (!apiKey && savedIdentity(cfg.api?.baseUrl) === baseUrl) {
    const selected = cfg.api?.provider ?? '';
    if (typeof selected !== 'string') fail();
    if (!selected || provider && selected === provider.id) apiKey = usableKey(cfg.api?.apiKey);
  }
  if (!apiKey) fail();
  return { baseUrl, apiKey, model: input.model.trim() };
}
