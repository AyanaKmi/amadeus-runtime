// Static provider declaration catalog: provider-specific differences only.
// Pure data and pure functions: no configuration reads, credentials, I/O,
// timers or network. Provider identity and credentials remain owned by
// providers[] / dshProviderKeys; this module only declares endpoint defaults,
// sparse vision overrides, credential env aliases and optional same-protocol
// request adapters keyed by provider id. New providers append descriptor data
// instead of adding parallel provider checks.
import { modelIdKeys, normalizeVisionVerdict } from './model-capabilities.js';

const freeze = value => {
  if (Array.isArray(value)) return Object.freeze(value.map(freeze));
  if (value && typeof value === 'object') {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, freeze(item)])));
  }
  return value;
};

const normalizeId = value => String(value ?? '').trim().toLowerCase();

// Provider-specific overrides of model-level vision docs. A note-only override
// inherits the model doc verdict; a decisive verdict overrides the model doc.
const rawDescriptors = {
  'opencode-go': {
    displayName: 'OpenCode Go',
    baseUrlDefault: 'https://opencode.ai/zen/go/v1',
    visionOverrides: {
      'deepseek-v4-pro': {
        verdict: 'no-vision',
        note: 'DeepSeek V4 Pro 官方能力清单未包含图片输入；V4 系列官方视觉模型是独立的 deepseek-v4-flash-vision-exp。OpenCode Go 上游亦拒绝图片请求（探测 400）。来源：api-docs.deepseek.com、在线探测'
      }
    }
  },
  openrouter: {
    displayName: 'OpenRouter',
    baseUrlDefault: 'https://openrouter.ai/api/v1'
  },
  nvidia: {
    displayName: 'NVIDIA NIM',
    baseUrlDefault: 'https://integrate.api.nvidia.com/v1'
  },
  'qwen-token-plan-cn': {
    displayName: 'Qwen Token Plan',
    baseUrlDefault: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
  },
  xiaomi: {
    displayName: 'Xiaomi MiMo',
    baseUrlDefault: 'https://api.xiaomimimo.com/v1'
  },
  'xiaomi-token-plan-cn': {
    displayName: 'Xiaomi MiMo Token Plan',
    baseUrlDefault: 'https://token-plan-cn.xiaomimimo.com/v1',
    visionOverrides: {
      'mimo-v2.5-pro': {
        note: 'MiMo-V2.5-Pro 无原生视觉（GitHub XiaomiMiMo/MiMo-Code#309：pro image:false）；Token Plan 网关亦返回 "No endpoints found that support image input"。来源：github.com/XiaomiMiMo/MiMo-Code/issues/309'
      }
    }
  },
  a6apiforclaude: {
    visionOverrides: {
      'claude-fable-5': {
        verdict: 'vision',
        note: 'Claude Fable 5 支持视觉（图表/PDF/图片理解）。注意：A6API 的 anthropic 协议转换可能不透传图片，实际使用请验证。来源：anthropic.com/claude/fable、platform.claude.com/docs 视觉'
      }
    }
  },
  'local-8787': {
    visionOverrides: {
      'hy4-preview': {
        verdict: 'no-vision',
        note: '混元 Hy4 preview 为语言模型，不具备原生多模态；本机网关探测接受图片可能来自网关转接，效果不保证。来源：凤凰网 Hy4 preview 报道、workbuddy.cn 更新日志'
      }
    }
  }
};

const descriptors = {};
for (const [id, raw] of Object.entries(rawDescriptors)) {
  const providerId = raw.providerId || id;
  const descriptor = {
    providerId,
    displayName: raw.displayName || providerId,
    protocol: raw.protocol || 'chat-completions',
    ...(raw.baseUrlDefault ? { baseUrlDefault: raw.baseUrlDefault } : {}),
    ...(raw.visionOverrides ? { visionOverrides: raw.visionOverrides } : {}),
    ...(raw.requestAdapter ? {
      requestAdapter: {
        providerId,
        protocol: raw.requestAdapter.protocol || raw.protocol || 'chat-completions',
        ...raw.requestAdapter
      }
    } : {})
  };
  descriptors[normalizeId(providerId)] = freeze(descriptor);
}
freeze(descriptors);

const CREDENTIAL_ENV_ALIASES = freeze({
  A6API_API_KEY: ['A6API_API_KEY', 'A6API_APIKEY']
});

export const PROVIDER_VISION_OVERRIDES = freeze(Object.fromEntries(
  Object.values(descriptors).flatMap(descriptor => Object.entries(descriptor.visionOverrides || {}).map(([modelId, entry]) => {
    const normalized = { ...entry };
    if (Object.hasOwn(normalized, 'verdict')) normalized.verdict = normalizeVisionVerdict(normalized.verdict);
    return [`${descriptor.providerId}|||${modelId}`, normalized];
  }))
));

function descriptorFor(providerOrId) {
  const id = normalizeId(typeof providerOrId === 'object' && providerOrId
    ? providerOrId.adapter || providerOrId.id : providerOrId);
  return Object.prototype.hasOwnProperty.call(descriptors, id) ? descriptors[id] : null;
}

function findVisionOverride(descriptor, modelId) {
  const overrides = descriptor?.visionOverrides;
  const targetKeys = modelIdKeys(modelId);
  if (!overrides || !targetKeys.length) return null;
  const found = Object.entries(overrides).find(([model]) => modelIdKeys(model).some(key => targetKeys.includes(key)));
  return found ? found[1] : null;
}

/** Sparse provider-specific doc override; note-only entries inherit model docs. */
export function providerVisionDocOverride(providerId, modelId) {
  const descriptor = descriptorFor(providerId);
  const override = findVisionOverride(descriptor, modelId);
  if (!override) return null;
  const result = { ...override };
  if (Object.hasOwn(result, 'verdict')) result.verdict = normalizeVisionVerdict(result.verdict);
  return result;
}

/** Request adapter descriptor for same-protocol provider differences, or null. */
export function getProviderRequestAdapter(providerOrId) {
  const descriptor = descriptorFor(providerOrId);
  return descriptor?.requestAdapter || null;
}

/**
 * Apply a provider's same-protocol request differences to one physical attempt.
 * Provider headers are returned separately and must be merged before auth headers;
 * reserved credential headers are rejected later by the shared executor.
 */
export function applyProviderRequestAdapter(providerOrId, { body, api = null, model = '', headers = {} } = {}) {
  const adapter = providerOrId && typeof providerOrId === 'object'
    && (typeof providerOrId.adaptRequest === 'function' || providerOrId.headers && typeof providerOrId.headers === 'object')
    ? providerOrId : getProviderRequestAdapter(providerOrId);
  const callerHeaders = headers && typeof headers === 'object' ? headers : {};
  if (!adapter) return { body, headers: callerHeaders, hasBodyTransform: false };
  const adapted = typeof adapter.adaptRequest === 'function'
    ? adapter.adaptRequest({ body, api, model: model || body?.model || '', headers: callerHeaders })
    : null;
  const nextBody = adapted?.body && typeof adapted.body === 'object' ? adapted.body : body;
  const adapterHeaders = {
    ...(adapter.headers && typeof adapter.headers === 'object' ? adapter.headers : {}),
    ...(adapted?.headers && typeof adapted.headers === 'object' ? adapted.headers : {}),
    ...callerHeaders
  };
  for (const name of Object.keys(adapterHeaders)) {
    if (['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'x-auth-token', 'cookie'].includes(name.toLowerCase())) {
      throw Object.assign(new Error('provider-adapter-auth-header-reserved'), { code: 'MODEL_AUTH_HEADER_RESERVED' });
    }
  }
  return {
    body: nextBody,
    headers: adapterHeaders,
    hasBodyTransform: typeof adapter.adaptRequest === 'function'
  };
}

export function providerBaseUrlDefault(providerId) {
  return descriptorFor(providerId)?.baseUrlDefault || '';
}

export function providerCredentialEnvNames(envName) {
  const name = String(envName ?? '').trim();
  if (!name) return [];
  const aliases = CREDENTIAL_ENV_ALIASES[name];
  return aliases ? [...aliases] : [name];
}

/** DSH provider endpoint normalization shared with config import. */
export function normalizeProviderBaseUrl(raw, { anthropicOrigin = false, wasAnthropic = false, providerId = '' } = {}) {
  let url = String(raw || '').trim();
  if (!url) url = providerBaseUrlDefault(providerId);
  if (!url) return '';
  if ((anthropicOrigin || wasAnthropic) && !/\/v1\/?$/.test(url)) url = url.replace(/\/+$/, '') + '/v1';
  return url.replace(/\/+$/, '');
}
