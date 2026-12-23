// Runtime Credential Port — 公共契约。
// 来源类型：公开适配实现（复用 src/models/provider-test-binding.js 的端点规范化策略）。
//
// 设计边界：
//   · 最小凭据解析：显式注入 > 环境变量引用（默认 AMADEUS_API_KEY）> 缺失错误。
//   · Mock Provider 不需要凭据：providerId/mode 为 'mock' 时返回 source:'mock'，不读 env。
//   · 凭据值只存在于闭包与非枚举属性中：JSON.stringify、Object.keys、展开运算符都看不到
//     apiKey；错误对象只含固定 code / providerId / reference，不含值或长度。
//   · 不持久化、不写磁盘、不打印；不硬编码任何真实 key 格式，只做“非空字符串 + 无控制字符”
//     的最小可用性检查。
//   · 端点绑定：若构造时提供 baseUrl，则 resolve 必须传入同一规范化端点，避免把已保存 Key
//     用到另一个 baseUrl。
import { providerTestEndpointIdentity } from '../models/provider-test-binding.js';

export class CredentialError extends Error {
  constructor(code = 'CREDENTIAL_MISSING', { providerId = null, reference = null } = {}) {
    super(code);
    this.name = 'CredentialError';
    this.code = code;
    this.providerId = providerId;
    this.reference = reference;
  }

  toJSON() {
    return { name: this.name, code: this.code, providerId: this.providerId, reference: this.reference };
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,79}$/;

const bounded = (value, max = 80) => typeof value === 'string' ? value.slice(0, max) : null;

function usableKey(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 8192) return '';
  if (/^\*+$/.test(trimmed)) return '';
  if (CONTROL.test(trimmed)) return '';
  return trimmed;
}

function normalizeEndpoint(value) {
  try {
    return providerTestEndpointIdentity(value);
  } catch {
    return null;
  }
}

function makeCredential({ apiKey, source, reference, mock = false }) {
  const credential = mock ? { source, reference, mock: true } : { source, reference };
  if (!mock) {
    Object.defineProperty(credential, 'apiKey', {
      value: apiKey,
      enumerable: false,
      writable: false,
      configurable: false
    });
  }
  return Object.freeze(credential);
}

/**
 * 创建实例级 Credential Port。不读取全局配置、不落盘。
 * @param {{
 *   apiKey?: string|null,
 *   envVar?: string,
 *   env?: object,
 *   providerId?: string,
 *   baseUrl?: string|null,
 *   onSecret?: (secret: string) => void
 * }} [options]
 */
export function createCredentialPort(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new CredentialError('CREDENTIAL_INVALID', { reference: 'options' });
  }
  const env = options.env === undefined ? process.env : options.env;
  if (env === null || typeof env !== 'object') {
    throw new CredentialError('CREDENTIAL_INVALID', { reference: 'env' });
  }
  const envVar = options.envVar === undefined ? 'AMADEUS_API_KEY' : options.envVar;
  if (typeof envVar !== 'string' || !ENV_NAME.test(envVar)) {
    throw new CredentialError('CREDENTIAL_INVALID', { reference: 'envVar' });
  }
  const defaultProviderId = bounded(options.providerId ?? 'default', 64) || 'default';
  const envReference = `env:${envVar}`;
  const onSecret = typeof options.onSecret === 'function' ? options.onSecret : null;

  let boundIdentity = null;
  if (options.baseUrl !== undefined && options.baseUrl !== null) {
    if (typeof options.baseUrl !== 'string') {
      throw new CredentialError('CREDENTIAL_INVALID', { providerId: defaultProviderId, reference: 'baseUrl' });
    }
    boundIdentity = normalizeEndpoint(options.baseUrl);
    if (!boundIdentity) {
      throw new CredentialError('CREDENTIAL_BINDING_MISMATCH', { providerId: defaultProviderId, reference: 'baseUrl' });
    }
  }

  let explicit = '';
  if (options.apiKey !== undefined && options.apiKey !== null) {
    if (typeof options.apiKey !== 'string') {
      throw new CredentialError('CREDENTIAL_INVALID', { providerId: defaultProviderId, reference: 'port:explicit' });
    }
    if (CONTROL.test(options.apiKey.trim())) {
      throw new CredentialError('CREDENTIAL_INVALID', { providerId: defaultProviderId, reference: 'port:explicit' });
    }
    explicit = usableKey(options.apiKey);
    if (explicit) {
      try { onSecret?.(explicit); } catch { /* 日志脱敏注册失败不影响解析 */ }
    }
  }

  function register(secret) {
    if (!secret) return;
    try { onSecret?.(secret); } catch { /* ignore */ }
  }

  function readEnvKey(providerId) {
    const raw = Object.hasOwn(env, envVar) ? env[envVar] : undefined;
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (CONTROL.test(trimmed)) {
      throw new CredentialError('CREDENTIAL_INVALID', { providerId, reference: envReference });
    }
    const key = usableKey(raw);
    if (key) register(key);
    return key;
  }

  function isMock(providerId, mode) {
    return mode === 'mock' || providerId === 'mock';
  }

  function checkBinding(providerId, requestedBaseUrl) {
    if (!boundIdentity) return;
    const identity = typeof requestedBaseUrl === 'string' ? normalizeEndpoint(requestedBaseUrl) : null;
    if (!identity || identity !== boundIdentity) {
      throw new CredentialError('CREDENTIAL_BINDING_MISMATCH', {
        providerId,
        reference: explicit ? 'port:explicit' : envReference
      });
    }
  }

  const port = {
    /**
     * 解析一次请求使用的凭据。返回对象中 apiKey 非枚举；Mock 时不含 apiKey。
     * @param {{ providerId?: string, mode?: string|null, baseUrl?: string|null, model?: string|null }} [request]
     */
    async resolve(request = {}) {
      const providerId = bounded(request?.providerId ?? defaultProviderId, 64) || 'default';
      const mode = request?.mode ?? null;
      if (isMock(providerId, mode)) {
        return makeCredential({ source: 'mock', reference: null, mock: true });
      }
      checkBinding(providerId, request?.baseUrl ?? null);
      if (explicit) {
        return makeCredential({ apiKey: explicit, source: 'port', reference: 'port:explicit' });
      }
      const envKey = readEnvKey(providerId);
      if (envKey) {
        return makeCredential({ apiKey: envKey, source: 'env', reference: envReference });
      }
      throw new CredentialError('CREDENTIAL_MISSING', { providerId, reference: envReference });
    },

    /** 无值投影：用于配置/管理面展示“是否存在、来源、引用”，绝不返回值。 */
    describe(request = {}) {
      const providerId = bounded(request?.providerId ?? defaultProviderId, 64) || 'default';
      const mode = request?.mode ?? null;
      if (isMock(providerId, mode)) {
        return Object.freeze({ mock: true, configured: false, source: 'mock', reference: null });
      }
      if (explicit) {
        return Object.freeze({ mock: false, configured: true, source: 'port', reference: 'port:explicit' });
      }
      let present = false;
      try { present = Boolean(readEnvKey(providerId)); } catch { present = false; }
      return Object.freeze({
        mock: false,
        configured: present,
        source: present ? 'env' : 'none',
        reference: envReference
      });
    }
  };

  return Object.freeze(port);
}
