// 控制台凭据写入策略（纯函数，无 IO）。
//
// 背景：Provider 专用接口（/api/providers/*）在安全审查完成前一律 423；设置页只能走
// 通用 POST /api/config。通用写口如果原样接受 api.baseUrl / api.apiKey，会出现两个问题：
//   1. 选中 Provider 时聊天实际用 dshProviderKeys[id]，UI 写入 api.apiKey 被静默遮蔽；
//   2. api.baseUrl 可被改到任意地址，而聊天仍带 Provider Key，形成跨 Endpoint 借 Key。
//
// 这里把「当前 Provider」作为绑定锚点：
//   - 端点由 Provider 的 baseURL 决定；改到其它地址直接 400，相同值视为无操作。
//   - 有 Provider 时 api.apiKey 解释为「该 Provider 的密钥」，写进 dshProviderKeys[id]；
//     显式空串表示清除；掩码 ****** 视为未修改。无 Provider 时保持 legacy 语义。
import { providerTestEndpointIdentity } from './provider-test-binding.js';

const text = (value) => String(value ?? '').trim();
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {object} patch 请求体（会被原地整理）
 * @param {object} config 当前配置快照
 * @returns {{patch: object} | {error: {code: string, message: string}}}
 */
export function applyCredentialWritePolicy(patch, config) {
  if (!isObject(patch) || !isObject(patch.api)) return { patch };
  const api = patch.api;
  const current = isObject(config) ? config : {};
  const providers = Array.isArray(patch.providers) ? patch.providers : (Array.isArray(current.providers) ? current.providers : []);
  const providerId = text(api.provider ?? current.api?.provider);
  if (!providerId) return { patch }; // Legacy 手动模式：api.baseUrl / api.apiKey 保持原语义

  const provider = providers.find((item) => isObject(item) && text(item.id) === providerId);
  const boundEndpoint = text(provider?.baseURL);

  if (Object.hasOwn(api, 'baseUrl')) {
    const wanted = text(api.baseUrl);
    if (boundEndpoint) {
      if (wanted && providerTestEndpointIdentity(wanted) !== providerTestEndpointIdentity(boundEndpoint)) {
        return { error: {
          code: 'ENDPOINT_BINDING_REQUIRED',
          message: '当前 Provider 已绑定端点，不能在设置里把 Base URL 改到其它地址；要换端点请更换 Provider（Provider 编辑仍由 423 安全策略封闭）。'
        } };
      }
      delete api.baseUrl; // 与 Provider 相同或空值：不是有效写入
    }
  }

  if (Object.hasOwn(api, 'apiKey')) {
    const key = text(api.apiKey);
    delete api.apiKey;
    if (key === '******') return { patch }; // 掩码回传：不覆盖已保存密钥
    const keys = isObject(patch.dshProviderKeys) ? { ...patch.dshProviderKeys } : {};
    // 空串表示显式清除；deepMerge 保留其它 Provider 的键。
    keys[providerId] = key;
    patch.dshProviderKeys = keys;
  }
  return { patch };
}
