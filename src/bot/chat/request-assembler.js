import { describeObservation, noteObservation } from '../../observability/operation-context.js';
import { estimateTokens } from '../prompt/assemble/budget.js';
export { estimateWireInput } from '../prompt/assemble/budget.js';
import { toOpenAiTools } from './tools.js';
import { repeatedSubmissionStats } from '../../observability/vision-input.js';
import { getConfig } from '../../models/model-environment.js';
import { resolveModelPrice as defaultResolveModelPrice } from '../../models/model-prices.js';

export function assistantProtocolMessage(entry, response) {
  const message = { role: entry.role, content: entry.content, tool_calls: entry.tool_calls };
  // Native DeepSeek requires reasoning continuity on tool turns.
  if (response.managedConfigReceipt?.thinkingDialect === 'deepseek'
    && response.managedConfigReceipt?.thinkingWire?.representation === 'ENABLED'
    && typeof response.message.reasoning_content === 'string') {
    message.reasoning_content = response.message.reasoning_content;
  }
  return message;
}

export function assembleRequest({ plan, runId, requestId, assemblyId, initialAssemblyId, round,
  continuationOfRequestId, inputResults = [], messages = plan?.messages ?? [], initialTools, updatedToolDefs,
  modelBinding, parameters = {}, layerRevision }) {
  const tools = updatedToolDefs ? toOpenAiTools(updatedToolDefs) : initialTools;
  return {
    runId, assemblyId, initialAssemblyId, requestId, round,
    phase: round === 0 ? 'initial' : 'continuation',
    continuationOfRequestId,
    inputToolResultIds: inputResults.map(result => result.toolResultId),
    inputToolExecutionIds: [...new Set(inputResults.map(result => result.toolExecutionId).filter(Boolean))],
    messages,
    tools,
    toolChoice: parameters.toolChoice ?? 'auto',
    configRevision: plan?.configRevision ?? null,
    promptVersion: plan?.promptVersion ?? null,
    modelBinding: { model: modelBinding?.model ?? null, provider: modelBinding?.provider ?? null,
      bindingId: null, bindingRevision: null, configurationRevision: null, source: null, reason: 'binding-unresolved' },
    parameters,
    budget: plan?.budget,
    layerRevision: layerRevision ?? plan?.layerRevision,
    promptSnapshotId: plan?.promptSnapshotId,
    layers: plan?.layers
  };
}

export function requestAssemblyMetadata(request) {
  try {
    const { messages, tools, modelBinding, parameters, layerRevision, configRevision, promptVersion } = request;
    const input = JSON.stringify(messages);
    const schemas = JSON.stringify(tools || []);
    const schemaTokens = tools?.length ? estimateTokens(schemas) : 0;
    // V0：媒体部件统计来自本次请求的真实 messages（不是工具返回数量估算）。
    const media = mediaPartStats(messages);
    const params = parameters || {};
    return {
      assemblyId: request.assemblyId, initialAssemblyId: request.initialAssemblyId, phase: request.phase,
      configRevision, configRevisionMissingReason: configRevision ? undefined : 'no-referenceable-revision',
      layerRevision, promptVersion, promptVersionMissingReason: promptVersion ? undefined : 'no-aggregate-version',
      promptSnapshotId: request.promptSnapshotId,
      configFingerprint: describeObservation({ model: modelBinding?.model, provider: modelBinding?.provider,
        temperature: params.configuredTemperature, maxRounds: params.maxRounds,
        timeoutMs: params.timeoutMs, layerRevision }),
      promptFingerprint: describeObservation(input), toolSchemaFingerprint: describeObservation(schemas),
      toolNames: tools?.map(tool => tool.function?.name),
      continuationOfRequestId: request.continuationOfRequestId,
      inputToolResultCount: request.inputToolResultIds.length,
      inputToolResultIds: request.inputToolResultIds,
      inputToolExecutionIds: request.inputToolExecutionIds,
      messageCount: messages.length, toolCount: tools?.length ?? 0,
      messageRoles: messages.map(message => message.role),
      estimatedInputTokens: estimateTokens(input) + schemaTokens,
      estimatedToolSchemaTokens: schemaTokens,
      estimateSource: 'context-budget-serialized-input',
      layers: request.layers, ...media, mediaTokens: mediaTokensFor(media, { model: modelBinding?.model }),
    };
  } catch (error) {
    // 观测失败不能吞掉整份装配元数据：保留既有字段，只标记媒体统计不可用。
    try {
      return { assemblyId: request?.assemblyId, initialAssemblyId: request?.initialAssemblyId, phase: request?.phase,
        messageCount: request?.messages?.length ?? 0, mediaStatsError: String(error?.message ?? error).slice(0, 120) };
    } catch { return undefined; }
  }
}

/** 只统计媒体部件数量（不读 base64），供装配元数据与 Attempt 观测共用。 */
export function mediaPartStats(messages) {
  const stats = repeatedSubmissionStats(messages);
  return { mediaPartCount: stats.partCount, imagePartCount: stats.imageParts, videoPartCount: stats.videoParts,
    uniqueMediaRefs: stats.uniqueRefs, repeatedMediaParts: stats.repeatedParts,
    mediaPartSource: 'request-messages' };
}

/**
 * 图片 token 估算（仅供观测，标注可信度）：
 * 价格表给了规则才计算，未知模式一律 null —— 绝不把未知当 0。
 * 尺寸未知时不做面积推算（装配层不解析 data URL 头）。
 */
export function mediaTokensFor(media, { model = null, price = null } = {}) {
  if (!media || !media.imagePartCount) return { estimateSource: 'none', imageTokens: 0, confidence: 'certain' };
  let entry = price;
  if (!entry && model) {
    try {
      const cfg = getConfig();
      entry = resolveModelPrice(model, cfg);
    } catch { entry = null; }
  }
  const image = entry?.image;
  if (!image) return { estimateSource: 'pricing-unknown', imageTokens: null, confidence: 'unknown' };
  if (image.mode === 'capped') {
    const per = Number(image.maxTokensPerImage) || null;
    return per
      ? { estimateSource: 'pricing-capped', imageTokens: per * media.imagePartCount, confidence: 'estimated' }
      : { estimateSource: 'pricing-unknown', imageTokens: null, confidence: 'unknown' };
  }
  if (image.mode === 'pixel') {
    // 尺寸未知（装配层不读 data URL 头）时不能按面积算。
    return { estimateSource: 'pricing-pixel-size-unknown', imageTokens: null, confidence: 'unknown' };
  }
  return { estimateSource: 'pricing-unknown', imageTokens: null, confidence: 'unknown' };
}

/**
 * 给 `estimateWireInput` 的媒体估算：数出本次 wire body 里的图片部件，按计价表换算。
 *
 * 只数 `image_url`：视频部件不吃图片计价规则，留给预算模块记为"未估算"，
 * 这样含视频的请求仍然不会给出 overBudget 结论。图片张数未知、模型无计价规则时
 * 一律返回 `imageTokens: null`，绝不把未知当 0。
 */
export function imageWireEstimate(body, model = null, price = null) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let imagePartCount = 0;
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) if (part?.type === 'image_url') imagePartCount += 1;
  }
  if (!imagePartCount) return { imagePartCount: 0, imageTokens: 0, confidence: 'certain', estimateSource: 'none' };
  return { imagePartCount, ...mediaTokensFor({ imagePartCount }, { model, price }) };
}

let resolveModelPrice = defaultResolveModelPrice;
export function setPriceLookup(fn) {
  resolveModelPrice = typeof fn === 'function' ? fn : defaultResolveModelPrice;
}

export function completionInput(request) {
  const { messages, tools, toolChoice, parameters } = request;
  return { messages, tools, toolChoice, temperature: parameters.temperature, maxTokens: parameters.maxTokens,
    onModelBinding(binding) {
      const { bindingId, bindingRevision, configurationRevision, source, model, provider, reason } = binding;
      request.modelBinding = { bindingId, bindingRevision, configurationRevision, source, model, provider, reason };
      noteObservation('model.request.bound', {
        requestId: request.requestId, assemblyId: request.assemblyId, round: request.round,
        modelBindingId: bindingId, modelBindingRevision: bindingRevision, modelBindingMissingReason: reason,
        modelBindingConfigRevision: configurationRevision, configurationSource: source, model
      });
    } };
}
