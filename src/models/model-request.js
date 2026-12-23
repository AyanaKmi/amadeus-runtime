// 纯函数：OpenAI 兼容 Chat Completions 请求准备与参数规范化。
//
// 边界：
//   · 不读取任何全局配置/环境变量，不持有密钥、不做网络或日志；
//   · 不拥有输出预算策略（DeepSeek 保底、Managed 覆盖/校验由 output-budget.js /
//     managed-output-limit.js 与调用方负责），只接收已解析好的 token 上限；
//   · 不重复实现 thinking 方言/降级判据或 image compat 缓存转换，复用
//     thinking.js；image-compat.js 负责状态化 GIF 转换并复用本模块的纯判据/扫描；
//   · 所有函数不修改调用方传入的请求体、messages、tools 或参数对象。

import {
  buildThinkingParams,
  looksLikeThinkingRejection,
  resolveThinkingRequest,
  stripThinkingParams,
  THINKING_BODY_KEYS
} from './thinking.js';
import { DEFAULT_CHAT_TEMPERATURE, resolveChatTemperature } from './model-request-defaults.js';
import { normalizeOutputTokenLimit } from './output-budget.js';

export { normalizeOutputTokenLimit } from './output-budget.js';
export const DEFAULT_REQUEST_TEMPERATURE = DEFAULT_CHAT_TEMPERATURE;
export const OUTPUT_TOKEN_WIRE_FIELDS = Object.freeze(['max_tokens', 'max_completion_tokens', 'max_output_tokens']);

/** 请求体 JSON 快照（与 llm.js post() 的历史往返语义一致，用于隔离嵌套对象）。 */
export function cloneJsonBody(body) {
  const serialized = JSON.stringify(body);
  return serialized === undefined ? undefined : JSON.parse(serialized);
}

/** 校验 Provider 输出上限字段名；省略时默认 max_tokens。 */
export function resolveOutputTokenWireField(wireField = 'max_tokens') {
  if (wireField === null || wireField === undefined) return 'max_tokens';
  if (!OUTPUT_TOKEN_WIRE_FIELDS.includes(wireField)) throw new TypeError('UNSUPPORTED_OUTPUT_TOKEN_WIRE_FIELD');
  return wireField;
}

/**
 * 接入已解析好的输出上限到请求体。返回浅拷贝；会清除其他输出上限字段，
 * 避免同一请求同时出现 max_tokens 与 max_completion_tokens。
 */
export function applyOutputTokenLimit(body = {}, maxTokens, { wireField = 'max_tokens' } = {}) {
  const next = { ...(body && typeof body === 'object' ? body : {}) };
  const field = resolveOutputTokenWireField(wireField);
  for (const key of OUTPUT_TOKEN_WIRE_FIELDS) delete next[key];
  const tokens = normalizeOutputTokenLimit(maxTokens);
  if (tokens > 0) next[field] = tokens;
  return next;
}

/**
 * 解析本次请求温度：显式非 null 值优先，否则回落到 fallbackTemperature（默认 0.8）；
 * 非有限值返回 null（省略 temperature 字段）。0 是合法显式值，不会被默认值覆盖。
 */
export function resolveRequestTemperature({ temperature = null, fallbackTemperature = DEFAULT_REQUEST_TEMPERATURE } = {}) {
  const selected = resolveChatTemperature(fallbackTemperature, temperature === undefined ? null : temperature);
  if (selected === null || selected === undefined) return null;
  const n = Number(selected);
  return Number.isFinite(n) ? n : null;
}

/** 把解析后的温度写入请求体副本；null 表示省略（并移除副本里已有 temperature）。 */
export function applyRequestTemperature(body = {}, { temperature = null, fallbackTemperature = DEFAULT_REQUEST_TEMPERATURE } = {}) {
  const next = { ...(body && typeof body === 'object' ? body : {}) };
  const value = resolveRequestTemperature({ temperature, fallbackTemperature });
  if (value === null) delete next.temperature;
  else next.temperature = value;
  return next;
}

/**
 * 构造 Chat Completions 基础请求体，保持既有 wire 字段顺序：
 * model, messages, stream, [tools, tool_choice], [输出上限字段], [temperature], [response_format]。
 */
export function buildChatRequestBody({
  model,
  messages,
  stream = false,
  tools = null,
  toolChoice = 'auto',
  temperature = null,
  fallbackTemperature = DEFAULT_REQUEST_TEMPERATURE,
  maxTokens = 0,
  outputWireField = 'max_tokens',
  responseFormat = null
} = {}) {
  let body = { model, messages, stream: Boolean(stream) };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = toolChoice;
  }
  body = applyOutputTokenLimit(body, maxTokens, { wireField: outputWireField });
  body = applyRequestTemperature(body, { temperature, fallbackTemperature });
  if (responseFormat !== null && responseFormat !== undefined) body.response_format = responseFormat;
  return body;
}

/** 思考档位与请求体参数互斥时移除 temperature，记录被移除的原值供降级还原。 */
export function removeIncompatibleTemperature(body = {}, omitTemperature = false) {
  const next = { ...(body && typeof body === 'object' ? body : {}) };
  let removedTemperature;
  if (omitTemperature && next.temperature !== undefined) {
    removedTemperature = next.temperature;
    delete next.temperature;
  }
  return { body: next, removedTemperature };
}

/**
 * 合并参数补丁到请求体副本（params 深拷贝隔离，避免请求体后续改写污染调用方 mapping）。
 * 同时处理“与参数互斥的 temperature”。
 */
export function applyParameterPatch(body = {}, { params = null, omitTemperature = false } = {}) {
  const next = { ...(body && typeof body === 'object' ? body : {}) };
  if (params && typeof params === 'object' && Object.keys(params).length) {
    Object.assign(next, cloneJsonBody(params));
  }
  return removeIncompatibleTemperature(next, omitTemperature);
}

/** 解析本次请求的思考意图与 wire 参数（纯显式输入，不读配置）。 */
export function resolveRequestThinking({ api = {}, context = {}, nativeEffort = false } = {}) {
  const request = resolveThinkingRequest(api, context);
  const built = buildThinkingParams({ effort: request.effort, dialect: request.dialect, budget: request.budget, nativeEffort });
  return { request, built };
}

/** 构造并应用思考方言参数；返回新请求体、被移除的温度与构建结果。 */
export function applyThinkingParameters(body = {}, thinking = {}) {
  const built = buildThinkingParams(thinking);
  if (!built.applied) {
    return {
      body: { ...(body && typeof body === 'object' ? body : {}) },
      removedTemperature: undefined,
      params: built.params,
      omitTemperature: built.omitTemperature,
      applied: false
    };
  }
  const applied = applyParameterPatch(body, { params: built.params, omitTemperature: built.omitTemperature });
  return {
    body: applied.body,
    removedTemperature: applied.removedTemperature,
    params: built.params,
    omitTemperature: built.omitTemperature,
    applied: true
  };
}

/**
 * 组合准备一次无状态 Chat 请求：基础字段 + 已解析温度 + 已解析输出上限 + 可选思考参数。
 * thinking 为显式思考参数（如 resolveThinkingRequest 的结果 + nativeEffort），不是全局配置。
 */
export function prepareChatRequest({
  model,
  messages,
  stream = false,
  tools = null,
  toolChoice = 'auto',
  temperature = null,
  fallbackTemperature = DEFAULT_REQUEST_TEMPERATURE,
  maxTokens = 0,
  outputWireField = 'max_tokens',
  responseFormat = null,
  thinking = null
} = {}) {
  let body = buildChatRequestBody({
    model, messages, stream, tools, toolChoice, temperature, fallbackTemperature,
    maxTokens, outputWireField, responseFormat
  });
  let removedTemperature;
  let thinkingResult = null;
  if (thinking) {
    const applied = applyThinkingParameters(body, thinking);
    body = applied.body;
    removedTemperature = applied.removedTemperature;
    thinkingResult = {
      params: applied.params,
      omitTemperature: applied.omitTemperature,
      applied: applied.applied
    };
  }
  return { body, removedTemperature, thinking: thinkingResult };
}

/** 列出 messages 中所有图片/视频媒体部件（只读扫描，不读取/解析 data URL 内容）。 */
export function collectMessageMediaParts(messages = [], { types = ['image_url', 'video_url'] } = {}) {
  const out = [];
  const allowed = Array.isArray(types) ? new Set(types) : new Set(['image_url', 'video_url']);
  const list = Array.isArray(messages) ? messages : [];
  for (let messageIndex = 0; messageIndex < list.length; messageIndex += 1) {
    const content = list[messageIndex]?.content;
    if (!Array.isArray(content)) continue;
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      const part = content[partIndex];
      const type = part?.type;
      if (!allowed.has(type)) continue;
      if (type !== 'image_url' && type !== 'video_url') continue;
      const rawUrl = type === 'image_url'
        ? part?.image_url?.url
        : (typeof part?.video_url === 'string' ? part.video_url : part?.video_url?.url);
      out.push({ messageIndex, partIndex, type, url: typeof rawUrl === 'string' ? rawUrl : '' });
    }
  }
  return out;
}

/** 检测 messages 是否包含图片/视频模态（语义与 llm.js specializedModelFor 的扫描一致）。 */
export function detectMessageModalities(messages = []) {
  let hasImage = false;
  let hasVideo = false;
  for (const part of collectMessageMediaParts(messages)) {
    if (part.type === 'image_url') hasImage = true;
    else if (part.type === 'video_url') hasVideo = true;
  }
  return { hasImage, hasVideo };
}

/**
 * 按模态选择专用模型：视频优先（videoModel 非空）；图片或视频回落已解析且可用的
 * visionModel（调用方负责 vision-routing 门控）；无媒体或未配置返回空串。
 */
export function resolveSpecializedModel({ messages = [], videoModel = '', visionModel = '' } = {}) {
  const { hasImage, hasVideo } = detectMessageModalities(messages);
  if (hasVideo) {
    const video = String(videoModel ?? '').trim();
    if (video) return video;
  }
  if (hasImage || hasVideo) return String(visionModel ?? '').trim();
  return '';
}

/** 错误文本/状态是否指向图片或媒体格式被拒（400/415/422）。 */
export function looksLikeImageRejection(status, errorText) {
  if (![400, 415, 422].includes(Number(status))) return false;
  const text = String(errorText ?? '').trim();
  if (!text) return false;
  if (!/(image|gif|图片|图像|image_url|media[ _-]?type|mime|content[ _-]?type)/i.test(text)) return false;
  return /(unsupported|not support|invalid|unable|decode|format|type|无法|不支持|格式|类型|解码)/i.test(text);
}

/** 网关拒绝思考参数时给出摘除字段的降级建议；无思考字段或非拒绝文本时返回 null。 */
export function planThinkingParameterDegrade({ body = {}, errorText = '', status = null } = {}) {
  if (status !== null && ![400, 415, 422].includes(Number(status))) return null;
  if (!looksLikeThinkingRejection(errorText)) return null;
  const keys = THINKING_BODY_KEYS.filter((key) => Object.hasOwn(body || {}, key));
  if (!keys.length) return null;
  return {
    kind: 'parameter-degrade',
    body: stripThinkingParams(body),
    removedKeys: keys,
    reason: `网关不支持思考参数（${keys.join('/')}），已去掉后重试`
  };
}

/**
 * 内置网关拒绝降级规划：先思考参数降级，再图片兼容信号。
 * image-compat 分支只返回信号；异步转换/缓存仍由 image-compat.js 执行，
 * 转换失败（返回 null）时调用方继续询问 Skill 顾问。
 */
export function planBuiltinGatewayRetry({ body = {}, status = 0, errorText = '' } = {}) {
  if (![400, 415, 422].includes(Number(status))) return null;
  const thinking = planThinkingParameterDegrade({ body, errorText });
  if (thinking) return thinking;
  if (looksLikeImageRejection(status, errorText)) return { kind: 'image-compat', status: Number(status) };
  return null;
}
