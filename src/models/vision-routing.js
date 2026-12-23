// 视觉路由一致性（V1.5）：工具门控、提示词与真实请求必须根据**同一个**模型结论。
//
// 背景：图片请求会由 llm.js 按 api.visionModel 切到专用视觉模型，但此前
// context-builder / prompt / API availability 只看主模型 verdict。主模型是纯文本、
// 但配置了视觉专用模型时，看图工具会被移除；反过来，visionModel 本身不支持图片
// 也从未校验。本模块把「这次请求实际会用哪个模型看图片」收敛成一个纯函数。
import { getConfig } from './model-environment.js';
import { lookupVisionDoc } from './model-vision-docs.js';
import {
  declaredProviderVisionVerdict, normalizeVisionVerdict, resolveVisionCapability
} from './model-capabilities.js';

const UNKNOWN = 'unknown';

function verdictOf(providerId, modelId, lookup) {
  try {
    return normalizeVisionVerdict(lookup(providerId, modelId));
  } catch {
    return UNKNOWN;
  }
}

function providerEntry(config, providerId) {
  const pid = String(providerId ?? '').trim();
  if (!pid) return null;
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const matches = providers.filter(provider => String(provider?.id ?? '').trim() === pid);
  return matches.length === 1 ? matches[0] : null;
}

function savedProbeVerdict(config, providerId, modelId) {
  const key = `${providerId || ''}|||${modelId || ''}`;
  return config?.modelVision?.[key]?.verdict;
}

function defaultCapabilityVerdict(config, providerId, modelId) {
  const declared = declaredProviderVisionVerdict(providerEntry(config, providerId), modelId);
  const probe = savedProbeVerdict(config, providerId, modelId);
  const docs = lookupVisionDoc(providerId, modelId)?.verdict;
  return resolveVisionCapability({ probeVerdict: probe, declaredVerdict: declared, docsVerdict: docs }).verdict;
}

/**
 * 解析图片请求的实际路由。
 *
 * 规则（保守，不把 unknown 当成 no-vision）：
 *   · api.vision=false 是总开关，直接关闭；
 *   · api.visionModel 只有在「已配置且视觉结论不为 no-vision」时才生效；
 *   · 默认视觉结论优先级：持久化探测结果 > provider 显式声明 > 内置资料 > unknown；
 *   · 专用模型不可用时退回主模型，不把配置错误变成硬失败；
 *   · 最终只看实际承接图片的模型 verdict，unknown 不关闭能力。
 *
 * @param {object} [config] 配置快照；缺省读当前配置
 * @param {{verdictOf?: (providerId:string, modelId:string) => string}} [options] 测试注入
 */
export function resolveVisionRoute(config = getConfig(), { verdictOf: lookup = null } = {}) {
  const api = config?.api || {};
  const masterEnabled = api.vision !== false;
  const mainModel = String(api.model || '').trim();
  const configuredVisionModel = String(api.visionModel || '').trim();
  const lookupVerdict = typeof lookup === 'function'
    ? (providerId, modelId) => verdictOf(providerId, modelId, lookup)
    : (providerId, modelId) => verdictOf(providerId, modelId, defaultCapabilityVerdict.bind(null, config));
  const mainVerdict = lookupVerdict(api.provider, mainModel);
  const configuredVerdict = configuredVisionModel
    ? lookupVerdict(api.provider, configuredVisionModel)
    : null;
  // 专用模型被明确判为 no-vision 时忽略它：否则用户一旦填错，所有图片请求都会 400。
  const configuredUsable = Boolean(configuredVisionModel) && configuredVerdict !== 'no-vision';
  const routeModel = configuredUsable ? configuredVisionModel : mainModel;
  const routeVerdict = configuredUsable ? configuredVerdict : mainVerdict;
  const enabled = masterEnabled && routeVerdict !== 'no-vision';
  return {
    enabled,
    masterEnabled,
    mainModel: mainModel || null,
    mainVerdict,
    configuredVisionModel: configuredVisionModel || null,
    configuredVisionModelUsable: configuredUsable,
    routeModel: routeModel || null,
    routeVerdict,
    reason: !masterEnabled ? 'vision-disabled'
      : routeVerdict === 'no-vision' ? 'route-model-no-vision'
        : configuredUsable && configuredVisionModel !== mainModel ? 'specialized-vision-model'
          : 'main-model',
  };
}

/** 供 llm.js 使用：只有专用视觉模型可用时才返回它，否则返回空（继续用主模型）。 */
export function resolveVisionModel(config = getConfig(), options = {}) {
  const route = resolveVisionRoute(config, options);
  return route.configuredVisionModelUsable ? route.routeModel : '';
}
