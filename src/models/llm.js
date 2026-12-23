import { outputLimitWireMatches, resolveManagedOutputTokens } from './managed-output-limit.js';
import { normalizeOutputTokenLimit } from './output-budget.js';
import { resolveChatTemperature, resolveChatTimeoutMs } from './model-request-defaults.js';
import { resolveManagedChatConfiguration } from '../runtime/chat-binding-runtime.js';
import {
  resolveApiKey, effectiveApi as resolveEffectiveApi, resolveProviderEndpoint as resolveBoundProviderEndpoint,
  mergeEffectiveApiOverride
} from './chat-credential-source.js';
import {
  MODEL_RESPONSE_LIMITS, buildModelAuthHeaders, modelEndpointPolicy, readResponseJsonBounded, redactSecrets
} from './http-policy.js';
import { applyProviderRequestAdapter } from './provider-catalog.js';
import { isRetryableModelError, retryDelayMs } from './model-errors.js';
import { executeModelRequest, parseChatCompletionText, waitForRetryDelay } from './model-executor.js';
import { expressionSubmission } from '../runtime/expression-submission.js';
// OpenAI 兼容 Chat Completions 客户端（非流式）。
// 支持工具调用、usage 统计、可自选模型 —— 这是与 DSH 解耦后的"大脑"接口。
import { getConfig, getConfigState, getManagedConsumptionStore, transportFetch, getClientIdentity, getSessionPrefix, registerModelClient } from './model-environment.js';
import { randomUUID } from 'node:crypto';
import { createConsumptionRecorder } from '../observability/managed-config-consumption.js';
import { diagnosticErrorCode } from '../observability/diagnostic-policy.js';
import { observeModelCall, observeModelAttempt, noteModelResponse } from '../observability/model-request.js';
import { repeatedSubmissionStats, visionTelemetrySettings } from '../observability/vision-input.js';
import { resolveVisionModel } from './vision-routing.js';
import { applyImageCompat, imageCompatScope, preflightImageCompat } from './image-compat.js';
import {
  buildChatRequestBody, planBuiltinGatewayRetry, removeIncompatibleTemperature,
  resolveRequestThinking, resolveSpecializedModel, applyParameterPatch
} from './model-request.js';
import { describeObservation, observationScope, noteModelInput, noteObservation } from '../observability/operation-context.js';
import { resolveModelPrice } from './model-prices.js';
import { priceAt, tokenCost } from '../observability/usage/pricing.js';
import {
  resolveThinkingRequest, extractReasoning, extractReasoningTokens, THINKING_BODY_KEYS,
  summarizeThinkingWire, managedThinkingWireMatches
} from './thinking.js';

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}${path}`;
}

function isSkillManagerInstance(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.getCapabilityProviders === 'function'
    && typeof value.getRequestTransforms === 'function'
    && typeof value.getResponseTransforms === 'function'
    && typeof value.getUsageTransforms === 'function'
    && typeof value.getRetryAdvisors === 'function'
    && typeof value.recordError === 'function';
}

// Every model call belongs to one application instance, so its extension
// manager must be explicit. `null` is the deliberate extension-free mode.
function resolveModelSkillManager(args, where) {
  if (!args || typeof args !== 'object' || !Object.hasOwn(args, 'skillManager')) {
    throw Object.assign(
      new Error(`${where} 需要显式 skillManager 实例；无扩展调用请显式传入 skillManager: null`),
      { code: 'MODEL_SKILL_MANAGER_REQUIRED' }
    );
  }
  const manager = args.skillManager;
  if (manager === null) return null;
  if (!isSkillManagerInstance(manager)) {
    throw Object.assign(
      new Error(`${where} 的 skillManager 必须是 SkillManager 实例或显式 null`),
      { code: 'MODEL_SKILL_MANAGER_INVALID' }
    );
  }
  return manager;
}

const managedRequestKey = Symbol('managed-chat-logical-request');
function referenceableLegacyRevision() {
  try {
    const state = getConfigState();
    return state.backend === 'sqlite' && state.versionScope !== 'process' ? state.revision ?? null : null;
  } catch { return null; }
}

function describeChatBinding(pinned, model, provider, legacyRevision) {
  const managed = Boolean(pinned?.binding);
  const managedRevision = pinned?.bindingMetadata?.bindingVersion;
  const available = !pinned || ['ACTIVE', 'INACTIVE', 'DISABLED'].includes(pinned.state);
  const bindingRevision = available ? (managed ? managedRevision ?? null : legacyRevision) : null;
  const safeId = value => typeof value === 'string' && /^[\w./:-]{1,120}$/.test(value) ? value : null;
  const providerId = available ? safeId(provider) : null;
  return {
    bindingId: available ? (managed ? providerId : 'chat.legacy') : null,
    bindingRevision,
    configurationRevision: pinned?.versionId ?? legacyRevision,
    source: pinned?.configurationSource ?? (available ? 'LEGACY' : 'UNAVAILABLE'),
    model: available ? safeId(model) : null,
    provider: providerId,
    reason: bindingRevision ? null : available ? 'no-referenceable-binding-revision' : 'binding-unavailable'
  };
}

const legacyFallbackKey = Symbol('legacy-fallback-candidate');
const EMPTY_TOOLS = Object.freeze([]);
async function managedInvocation(args, fn) {
  if (args?.managedCallSite !== 'chat-agent-completion' || args[managedRequestKey]) return fn(args);
  const existing = observationScope()?.callId;
  const logicalRequestId = typeof existing === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(existing) ? existing : randomUUID();
  const context = { logicalRequestId };
  try { context.observer = createConsumptionRecorder(await getManagedConsumptionStore(), logicalRequestId); } catch { /* optional observation */ }
  let result, failure, outcome = 'LOGICAL_FAILED';
  try { result = await fn({ ...args, [managedRequestKey]: context }); outcome = 'LOGICAL_RETURNED'; return result; }
  catch (error) { failure = error; throw error; }
  finally {
    let receipt = { logicalRequestId, persistence: 'INCOMPLETE', failedWrites: null };
    try { if (context.observer) receipt = await context.observer.finish({ phase: outcome, activeVersionId: context.configuration?.versionId,
      controlOperationId: context.configuration?.controlOperationId, configurationSource: context.configuration?.configurationSource,
      reason: outcome === 'LOGICAL_FAILED' ? 'LOGICAL_FAILURE' : undefined }); } catch {}
    if (result) result.managedObservation = receipt;
    if (failure && typeof failure === 'object') { try { failure.managedObservation = receipt; } catch {} }
  }
}

function authHeaders(apiKey, baseUrl = '', model = '') {
  // 共享策略判定是否需要 OpenCode 路由头；会话 ID 与客户端身份由本方提供。
  return buildModelAuthHeaders(apiKey, {
    baseUrl, model,
    opencodeSession: getOpencodeSessionId(),
    userAgent: getClientIdentity()
  });
}

// OpenCode Go 会话 ID：进程级生成一次，全程复用（路由粘性 + 缓存命中）
let opencodeSessionId = '';
function getOpencodeSessionId() {
  if (!opencodeSessionId) {
    opencodeSessionId = `${getSessionPrefix()}-${crypto.randomUUID()}`;
  }
  return opencodeSessionId;
}

/**
 * 解析当前 api 配置里真正该用的 API Key。
 *
 * 优先级：**当前选中的目录提供商的 Key > 顶层 api.apiKey**。
 *
 * 注意顺序很重要：api.apiKey 是手动模式遗留字段，一旦用户在 UI 里选了某个
 * 目录提供商，就该用它对应的 Key。否则会出现「选了 openrouter，却拿着 a6api 的
 * Key 去请求 openrouter.ai」的情况 —— 表现为全部会话 401 Missing Authentication。
 *
 * 兼容历史数据：providers[].apiKey 也可能存有明文（老配置），也认 ——
 * 但优先级与 providers.providerKeyValue 保持一致（dshProviderKeys 优先），
 * 保证"聊天用的 key"与"目录/测试连通性用的 key"永远是同一把。
 */
export { resolveApiKey } from './chat-credential-source.js';

/** Thin config-bound wrapper over the single pure authority in chat-credential-source.js. */
function effectiveApi(cfg = getConfig()) {
  return resolveEffectiveApi(cfg);
}

/**
 * 按请求里的模态挑选专用模型。
 *
 * 背景：设置页有「图片输入专用模型」和「视频输入专用模型」两个字段 ——
 * 允许用一个便宜的纯文本模型聊天、只在真的要看图/看视频时才切到贵的多模态模型。
 * 但此前这两个字段**只被存下来、从来没有任何代码读取**：
 * 用户在 UI 里填了模型，实际请求还是走主模型 —— 填了不起作用。
 *
 * 现在在这里生效：扫描本次 messages，出现 video 部分就优先用 videoModel，
 * 出现图片部分就用 visionModel（视频优先，因为视频能同时包含图片部分）。
 * V1.5：visionModel 必须未被探测为 no-vision；否则退回主模型，避免填错配置后
 * 所有图片请求都 400。门控与 Prompt 共用 `vision-routing.js` 的同一判定。
 *
 * 位置放在 effectiveApi 之后、只在**主调用路径**生效：
 *   · 记忆整理等显式传 overrides 的调用不受影响（它有自己指定的模型）
 *   · 备选模型降级也不受影响（overrides 已由候选序列给出）
 * 这样"切专用模型"不会意外覆盖用户明确指定的模型。
 */
function specializedModelFor(messages, cfg) {
  return resolveSpecializedModel({
    messages,
    videoModel: cfg?.api?.videoModel,
    // V1.5：只有专用视觉模型可用（已配置且未被探测为 no-vision）时才切；
    // 否则继续用主模型，避免一个填错的 visionModel 把所有图片请求打成 400。
    visionModel: resolveVisionModel(cfg)
  });
}

/**
 * 解析某个提供商 id 对应的 { baseUrl, apiKey }。
 * 用于备选模型跨提供商切换：备选项指定了 provider 时，要用那个提供商的
 * baseUrl + Key 发请求，而不是主模型的。
 * 找不到该提供商时返回 null（调用方应跳过这个备选）。
 */
function resolveProviderEndpoint(providerId) {
  return resolveBoundProviderEndpoint(providerId, getConfig());
}

/**
 * 构建"主模型 + 备选模型"的候选请求序列。
 * 第一项永远是当前主模型；之后按 api.fallbackModels 顺序追加。
 * 每项是一个可直接传给 chatCompletion 的 overrides 对象。
 */
function buildCandidateApis(apiOverride = null) {
  const cfg = getConfig();
  const main = apiOverride ? mergeEffectiveApiOverride(cfg, apiOverride) : effectiveApi(cfg);
  const candidates = [{ overrides: null, label: main.model || '(未设置模型)' }];   // null = 用 effectiveApi()
  const fallbacks = Array.isArray(cfg.api?.fallbackModels) ? cfg.api.fallbackModels : [];
  for (const fb of fallbacks) {
    const model = String(fb?.model ?? '').trim();
    if (!model) continue;
    const pid = String(fb?.provider ?? '').trim();
    if (pid) {
      const ep = resolveProviderEndpoint(pid);
      if (!ep) continue;   // 提供商不存在/无 baseUrl，跳过这个备选
      candidates.push({
        overrides: { ...main, ...ep, model, provider: pid },
        label: `${model} @ ${pid}`
      });
    } else {
      // 未指定 provider：沿用主模型的 baseUrl + Key，只换模型 id
      candidates.push({ overrides: { ...main, model }, label: model });
    }
  }
  return candidates;
}

/**
 * 判断一个错误是否值得重试。
 *
 * 可重试（多半是暂时性的，再试一次可能就好）：
 *   - 网络层失败 / 超时 / 连接被重置
 *   - HTTP 5xx（服务端出问题）
 *   - HTTP 429（限流，等一会儿再来）
 *   - 响应解析失败（偶发的空响应/截断）
 *
 * 不重试（重试也不会变好，只会浪费额度）：
 *   - HTTP 4xx：401 密钥错、400 请求体错、403 无权限、404 模型不存在
 *   - 主动中止（abort）
 */
export function isRetryableError(error) {
  if (error?.code === 'PRIVACY_CHANGED' || error?.code === 'CHAT_INPUT_BUDGET_EXCEEDED') return false;
  return isRetryableModelError(error);
}

/**
 * 带重试的单次对话请求。
 *
 * 两层容错：
 *   1. **同模型重试**：网络抖动/5xx/429 时，同一模型指数退避重试（1s→2s）。
 *   2. **备选模型降级**：主模型重试后仍失败，且错误可重试时，
 *      逐个用 api.fallbackModels 里的备选模型重试，直到某个成功。
 *
 * 注意：这里重试的是**同一轮**请求，messages 不变，所以是幂等的，
 * 不会造成重复发言。会话级的整体重试在 orchestrator 里做。
 *
 * @param {object} args 同 chatCompletion
 * @param {number} [retries=2] 每个模型最多额外重试几次（默认 2，即每模型最多 3 次尝试）
 * @returns {Promise<{message, usage, raw, model, _usedModel, _usedApi}>}
 *   额外带 _usedModel（实际成功的模型 id）与 _usedApi（实际使用的端点配置），
 *   调用方据此同步 session.model / session.vendor，保证成本看板的「渠道:模型」同源。
 */
export async function chatCompletionWithRetry(args, retries = 2, options = {}) {
  if (options && typeof options === 'object' && typeof options.transport === 'function') {
    args = { ...(args || {}), transport: options.transport };
  }
  resolveModelSkillManager(args, 'chatCompletionWithRetry');
  const scope = observationScope();
  if (scope && scope.kind !== 'model.call') {
    return observeModelCall(scope.purpose === 'memory-consolidation' ? scope.purpose : scope.purpose === 'chat' ? 'chat' : 'auxiliary', () => chatCompletionWithRetry(args, retries), { signal: args?.signal });
  }
  return managedInvocation(args, input => completionWithRetry(input, retries));
}
async function completionWithRetry(args, retries) {
  const abortReason = () => args?.signal?.reason ?? new Error('aborted');
  // 外部已中断（如调用方的 AbortSignal）时不做候选构建等任何准备工作
  if (args?.signal?.aborted) throw abortReason();
  const candidates = buildCandidateApis(args?.apiOverride);
  let lastError = null;

  for (let ci = 0; ci < candidates.length; ci++) {
    if (args?.signal?.aborted) throw abortReason();   // 切候选/备选模型前
    const { overrides, label } = candidates[ci];
    // 主模型失败且要切备选时，先提示一次（让用户在日志里看到降级发生）
    if (ci > 0) {
      console.warn(`[llm] 主模型重试仍失败，切换到备选模型 ${ci}/${candidates.length - 1}：${label}`);
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
      // 外部已中断（如调用方的 AbortSignal）就别再发起注定失败的请求 ——
      // 曾经退避 sleep 期间不看中断，最多再白打一次 API（白花一份钱）
      if (args?.signal?.aborted) throw abortReason();
      await args?.beforeRequest?.();
      if (args?.signal?.aborted) throw abortReason();
      try {
        const r = await chatCompletion({ ...args, overrides, [legacyFallbackKey]: ci > 0, requestObservation: { candidateIndex: ci, retryIndex: attempt } });
        // Read the response attribution snapshot at most once per attempt.
        let responseCfg;
        const responseConfig = () => (responseCfg ??= getConfig());
        r._usedModel = r.model || (overrides?.model ?? responseConfig().api?.model ?? '');
        // 把"这次实际用的端点"一并带回去：备选模型可能来自**另一个 provider**，
        // 调用方要据此同步 vendor，否则成本看板的「渠道：模型」聚合会串味。
        const selectedApi = args?.[managedRequestKey]?.configuration?.bindingApi;
        r._usedApi = selectedApi ? { provider: selectedApi.provider, model: selectedApi.model, baseUrl: selectedApi.baseUrl } : overrides ?? responseConfig().api;
        return r;
      } catch (error) {
        if (error?.code === 'MANAGED_CHAT_UNAVAILABLE' || error?.code === 'CHAT_INPUT_BUDGET_EXCEEDED'
          || (error?.code === 'PRIVACY_CHANGED' && expressionSubmission())) throw error;
        // 调用方取消不是超时/可重试失败：保留原始 signal reason，不进入退避或换模型
        if (args?.signal?.aborted) throw abortReason();
        lastError = error;
        if (attempt >= retries || !isRetryableError(error)) break;   // 换下一个候选模型
        if (args?.signal?.aborted) throw abortReason();
        const wait = retryDelayMs(attempt);   // 1s, 2s
        console.warn(`[llm] 请求失败（${args?.[managedRequestKey]?.configuration?.binding?.modelId ?? label}，第 ${attempt + 1} 次尝试），${wait}ms 后重试：${diagnosticErrorCode(error)}`);
        // 退避等待可被 signal 打断：中止时立刻抛出，不再等下一次注定失败的请求
        await waitForRetryDelay(wait, args?.signal ?? null);
        if (args?.signal?.aborted) throw abortReason();
      }
    }
    // 该候选的所有重试都失败了：只有错误可重试才值得试下一个备选；
    // 4xx（密钥错/参数错）换模型通常也没用，但备选可能用不同提供商，仍继续尝试。
  }
  throw lastError ?? new Error('模型请求失败（主模型与全部备选均不可用）');
}

/**
 * 单次对话请求。messages 为 OpenAI 格式；tools 为 OpenAI function 格式（可为空）。
 * 返回 { message, usage, raw }；usage 形如 { prompt_tokens, completion_tokens, total_tokens }。
 * overrides: { baseUrl, apiKey, model, timeoutMs } 可选，用于记忆整理专用模型等场景。
 *
 * ── Skill 扩展点（本函数只做"发送"，不实现任何厂商特有逻辑）──────────────
 *   llm.request-params   在发请求前改写 body（如各家的 thinking/reasoning 参数）
 *   llm.response         在解析响应后加工结果（如提取 reasoning_content）
 *   llm.usage            额外统计 usage（如 reasoning tokens）
 *   llm.retry-advisor    请求被网关拒绝时，判断"去掉某些参数重发一次"是否值得
 *
 * ⚠️ 关键边界：Skill **不能**自己发起请求或自己重试。
 *    超时、abort、重试次数、计费、日志、fallback 模型都必须留在这里，
 *    否则会出现"Skill 悄悄多打一次 API"这种既难发现又烧钱的问题。
 *    所以 Skill 只能给函数（改 body / 给建议），重试动作由本函数执行。
 */
export async function chatCompletion(args, options = {}) {
  if (options && typeof options === 'object' && typeof options.transport === 'function') {
    args = { ...(args || {}), transport: options.transport };
  }
  resolveModelSkillManager(args, 'chatCompletion');
  const scope = observationScope();
  if (scope && scope.kind !== 'model.call') {
    return observeModelCall(scope.purpose === 'memory-consolidation' ? scope.purpose : scope.purpose === 'chat' ? 'chat' : 'auxiliary', () => managedInvocation(args, requestCompletion), { signal: args?.signal });
  }
  return managedInvocation(args, requestCompletion);
}

async function requestCompletion({ messages, tools = null, toolChoice = 'auto', temperature = null, signal = null, overrides = null, apiOverride = null, skillContext = null, skillManager, maxTokens = 0, beforeRequest = null, requestObservation = null, managedCallSite = null, onModelBinding, onRequestPhase, responseTimeouts, composeWireContext, measureWireInput, validateWireInput, onExpressionAttempt, onExpressionAttemptResult, transport = null, [managedRequestKey]: managedRequest, [legacyFallbackKey]: legacyFallback = false }) {
  // 调用方已取消：在读取配置/解析托管绑定/构造变换前直接抛出原始 reason
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  if (managedCallSite === 'chat-agent-completion' && !skillManager) {
    throw Object.assign(
      new Error('chat-agent-completion 需要显式 SkillManager 实例，不能使用无扩展模式'),
      { code: 'MODEL_SKILL_MANAGER_REQUIRED' }
    );
  }
  const expression = expressionSubmission();
  const legacySnapshot = managedRequest ? getConfig() : null;
  let pinned;
  const legacyRevision = managedRequest ? referenceableLegacyRevision() : null;
  if (managedCallSite === 'chat-agent-completion') {
    managedRequest.configurationPromise ??= resolveManagedChatConfiguration(managedRequest.logicalRequestId, skillManager);
    pinned = await managedRequest.configurationPromise;
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    managedRequest.configuration = pinned;
    if (!managedRequest.logicalBinding && typeof onModelBinding === 'function') {
      const configured = legacySnapshot.api;
      const modal = !pinned.binding && pinned.parameters?.maxOutputTokens === undefined
        ? specializedModelFor(messages, legacySnapshot) : '';
      managedRequest.logicalBinding = describeChatBinding(pinned, pinned.bindingApi?.model ?? (modal || configured.model),
        pinned.bindingApi?.provider ?? configured.provider, legacyRevision);
      try { onModelBinding(managedRequest.logicalBinding); } catch { /* optional metadata */ }
    }
    if (!['ACTIVE', 'INACTIVE', 'DISABLED'].includes(pinned.state)) {
      managedRequest.observer?.record({ phase: 'CONSUMER_FAILED', activeVersionId: pinned.versionId, controlOperationId: pinned.controlOperationId, consumerState: pinned.state, reason: 'PRE_SEND' });
      const error = Error(pinned.reason || 'MANAGED_CHAT_UNAVAILABLE'); error.code = 'MANAGED_CHAT_UNAVAILABLE'; throw error;
    }
    if ((pinned.binding || pinned.parameters?.maxOutputTokens !== undefined) && (legacyFallback || overrides || messages?.some(m => Array.isArray(m.content) && m.content.some(p => p?.type !== 'text')))) {
      managedRequest.observer?.record({ ...pinned.bindingMetadata, phase: 'ATTEMPT_BLOCKED', activeVersionId: pinned.versionId, controlOperationId: pinned.controlOperationId, reason: 'PRE_SEND' });
      const error = Error('MANAGED_BINDING_DYNAMIC_OR_MODAL_REQUEST_REJECTED'); error.code = 'MANAGED_CHAT_UNAVAILABLE'; throw error;
    }
  }
  // 托管配置解析是异步边界：期间被取消则在任何请求体构造前按原始 reason 停止
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  // 读取配置后，在同一次同步构造里复用这一份快照（effectiveApi + 模态/专用模型路由）
  const runtimeCfg = !overrides ? getConfig() : null;
  const baseApi = overrides || (apiOverride ? mergeEffectiveApiOverride(runtimeCfg || getConfig(), apiOverride) : effectiveApi(runtimeCfg));
  // 主调用路径才切"图片/视频专用模型"（见 specializedModelFor 注释）
  let api = baseApi;
  let poolAccountId = '';
  if (!overrides && !pinned?.binding && pinned?.parameters?.maxOutputTokens === undefined) {
    // ── 账号池（account-pool Skill）：在主调用路径上挑一个端点 ──
    // 每次真实请求都重新挑，所以多轮对话里自然轮转，而不是"整轮锁死一个端点"。
    // 池子为空 / 全部冷却时返回 null，行为与没有这个 Skill 时完全一致。
    // 备选模型降级路径（overrides 非空）刻意**不**走池：那些候选是用户显式排队指定的。
    if (skillManager) {
      try {
        for (const p of skillManager.getCapabilityProviders('llm.endpoint-pick', {})) {
          const picked = p.fn({ model: baseApi.model });
          if (picked?.baseUrl) {
            poolAccountId = picked.id || '';
            api = {
              ...baseApi,
              baseUrl: picked.baseUrl,
              apiKey: picked.apiKey || baseApi.apiKey,
              model: picked.model || baseApi.model
            };
          }
          break;
        }
      } catch (error) {
        skillManager.recordError('account-pool', error);
      }
    }
    const forced = specializedModelFor(messages, runtimeCfg);
    if (forced && forced !== api.model) api = { ...api, model: forced };
  }
  // Only the explicit real Agent Chat entrance opts in. Other users of this
  // shared client (Memory, tests, safety judges) retain their exact Legacy path.
  let managed, managedBinding, managedParameters;
  if (managedCallSite === 'chat-agent-completion') {
    // One version selection per logical call, including ordinary network retry.
    managedRequest.configurationPromise ??= resolveManagedChatConfiguration(managedRequest.logicalRequestId, skillManager);
    managed = pinned ?? await managedRequest.configurationPromise;
    managedRequest.configuration = managed;
    if (!managedRequest.consumerRecorded) {
      managedRequest.consumerRecorded = true;
      managedRequest.observer?.record({ phase: ['ACTIVE', 'INACTIVE', 'DISABLED'].includes(managed.state) ? 'CONSUMER_PINNED' : 'CONSUMER_FAILED',
        ...managed.bindingMetadata, activeVersionId: managed.versionId, consumerState: managed.state, controlOperationId: managed.controlOperationId, configurationSource: managed.configurationSource });
    }
    const rejectManaged = reason => { const error = Error(reason); error.code = 'MANAGED_CHAT_UNAVAILABLE'; throw error; };
    if (!['ACTIVE', 'INACTIVE', 'DISABLED'].includes(managed.state)) rejectManaged(managed.reason);
    if (managed.state === 'DISABLED' && !managed.matchesLegacy(legacySnapshot)) rejectManaged('DISABLED_LEGACY_SNAPSHOT_CHANGED');
    if (managed.state === 'ACTIVE') {
      if (managed.binding) api = { ...api, ...managed.bindingApi };
      if (!managed.binding && !legacyFallback) {
        const primary = effectiveApi(runtimeCfg || undefined);
        if (['model', 'baseUrl', 'apiKey', 'provider'].some(k => api[k] !== primary[k])) rejectManaged('ACTIVATION_RUNTIME_BINDING_UNSUPPORTED');
      }
      managedBinding = Object.fromEntries(['model', 'baseUrl', 'apiKey', 'provider'].map(k => [k, api[k]]));
      // Fallback candidates are explicit existing Legacy overrides. They never
      // inherit the managed primary numbers, even when their model is identical.
      managedParameters = legacyFallback ? null : managed.parameters;
      api = { ...api, ...managedParameters };
    }
  }
  const ctx = skillContext || { api, model: api.model, messages };
  const controlledThinking = managedParameters && Object.hasOwn(managedParameters, 'thinkingEffort') ? managed.thinking : null;
  let thinkingRequest, thinkingMapping;
  const callerThinkingOff = String(ctx.thinkingMode ?? '').trim().toLowerCase() === 'off';
  const thinkingObservation = (wire, parameterDegrade = false) => {
    const req = thinkingRequest ?? resolveThinkingRequest(api, ctx);
    const degradedOmission = parameterDegrade && !THINKING_BODY_KEYS.some(k => Object.hasOwn(wire, k));
    return { thinkingOwnerIntent: managed?.thinking?.effort ?? null, thinkingEffectiveIntent: degradedOmission ? null : req.effort || null,
      thinkingSource: degradedOmission ? 'PARAMETER_DEGRADE' : callerThinkingOff ? 'DOMAIN_CALLER'
        : controlledThinking ? 'MANAGED_OVERRIDE' : legacyFallback ? 'LEGACY_FALLBACK' : 'LEGACY',
      thinkingDialect: req.dialect, thinkingManagedApplied: Boolean(controlledThinking) && !callerThinkingOff && !degradedOmission, thinkingCallerOverride: callerThinkingOff,
      thinkingWire: summarizeThinkingWire(wire), thinkingStatus: parameterDegrade ? 'PARAMETER_DEGRADE' : 'ASSEMBLED',
      providerThinkingBehavior: 'UNKNOWN' };
  };

  const controlledOutput = managedParameters?.maxOutputTokens;
  const managedOutput = resolveManagedOutputTokens(maxTokens, controlledOutput);
  if (!managedOutput.valid) {
    const error = Error(managedOutput.reason || 'MANAGED_OUTPUT_CALLER_LIMIT_INVALID');
    error.code = 'MANAGED_CHAT_UNAVAILABLE'; throw error;
  }
  const expectedOutput = managedOutput.managed ? managedOutput.maxTokens : null;
  const temp = resolveChatTemperature(api.temperature, temperature);
  const buildBaseBody = () => {
    // maxTokens：限制输出长度。判分类请求（如回复安全网的裁判）必须限制，
    // 否则"会思考"的模型会把预算全用在 reasoning 上，正文为空或 JSON 被截断。
    const rawMaxTokens = controlledOutput === undefined ? maxTokens : expectedOutput;
    return buildChatRequestBody({
      model: api.model, messages, tools, toolChoice, temperature: temp,
      maxTokens: normalizeOutputTokenLimit(rawMaxTokens)
    });
  };

  // 让 Skill 改写请求体。转换器串行，后者看到前者的输出；
  // 任何一个转换器抛错只记日志并跳过（不能因为 Skill 坏了就发不出请求）。
  const applyRequestTransforms = async (base) => {
    throwIfCancelled();
    let body = base;
    const observing = observationScope()?.isActive?.();
    const observedTransforms = [];
    // 记录"因为与思考参数互斥而被删掉的 temperature"，降级时好还原。
    // 不记录的话，降级路径会永久丢掉用户设的采样温度 —— 表现为
    // "偶尔（网关拒绝思考参数时）回复风格突变"，很难复现也很难归因。
    let removedTemperature;
    // ── 内置思考模式（原 thinking-adapters 插件收编）：先于 Skill 转换器跑 ──
    // context.thinkingMode 允许调用方为这一次请求覆盖模式（'off' = 这次别思考），
    // 典型场景：裁判/判定类调用不需要思考，开着只会多烧一轮 reasoning token。
    try {
      const { request: req, built } = resolveRequestThinking({ api, context: ctx, nativeEffort: Boolean(controlledThinking) });
      thinkingRequest = req; thinkingMapping = structuredClone(built);
      if (built.applied) {
        const inputRef = observing ? describeObservation(body) : undefined;
        const applied = applyParameterPatch(body, built);
        body = applied.body;
        if (applied.removedTemperature !== undefined) removedTemperature = applied.removedTemperature;
        if (observing) observedTransforms.push({
          transformId: 'transport.thinking-adapter', phase: 'request-preparation', transformScope: 'parameters',
          outcome: 'transformed', inputRef, outputRef: describeObservation(body)
        });
      }
    } catch (error) {
      skillManager?.recordError('thinking', error);
    }
    const requestTransforms = skillManager ? skillManager.getRequestTransforms(ctx) : [];
    for (const fn of requestTransforms) {
      throwIfCancelled();
      const inputRef = observing ? describeObservation(body) : undefined;
      let next;
      try {
        next = await fn({ body, api, model: api.model, messages, tools, temperature: temp, context: ctx });
      } catch (error) {
        skillManager?.recordError('llm.request-params', error);
      }
      if (next && typeof next === 'object') {
        // 思考模式与 temperature 在部分厂商互斥（OpenAI o 系、DeepSeek 思考）：
        // Skill 只能"声明互斥"，删字段这个动作留在核心做，避免 Skill 意外删掉别的键。
        const applied = removeIncompatibleTemperature(next.body || next, next.omitTemperature);
        body = applied.body;
        if (applied.removedTemperature !== undefined) removedTemperature = applied.removedTemperature;
      }
      if (observing) {
        const outputRef = describeObservation(body);
        if (!inputRef?.digest || !outputRef?.digest || inputRef.digest !== outputRef.digest) {
          observedTransforms.push({ transformId: 'skill.request-params', inputRef, outputRef,
            phase: 'request-preparation', transformScope: 'request-body',
            outcome: inputRef?.digest && outputRef?.digest ? 'transformed' : 'unknown',
            reasonCode: 'extension-opaque' });
        }
      }
      // 转换器 await 期间可能被取消；在下一个转换器/发送前停止（不吞进 recordError）
      throwIfCancelled();
    }
    throwIfCancelled();
    return { body, removedTemperature, observedTransforms };
  };

  const startedAt = Date.now();
  const controller = new AbortController();
  const timeoutMs = resolveChatTimeoutMs(api.timeoutMs);
  const timeoutReason = new Error('请求超时');
  const timer = setTimeout(() => controller.abort(timeoutReason), timeoutMs);
  const abortFromCaller = () => controller.abort(signal.reason ?? new Error('aborted'));
  if (signal) {
    if (signal.aborted) abortFromCaller();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
  }
  const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abortFromCaller); };
  const phaseTimeout = () => controller.signal.reason?.timeoutKind;
  const abortedError = () => {
    if (signal?.aborted) return signal.reason ?? new Error('aborted');
    if (phaseTimeout()) return controller.signal.reason;
    if (controller.signal.reason === timeoutReason) return new Error(`模型请求超时（${timeoutMs}ms）`);
    return controller.signal.reason ?? new Error('aborted');
  };
  const throwIfCancelled = () => { if (controller.signal.aborted) throw abortedError(); };
  const startPhase = (kind, milliseconds) => {
    const ms = Number(milliseconds);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return setTimeout(() => controller.abort(Object.assign(
      new Error(`模型${kind === 'response-headers' ? '响应头' : '响应正文'}超时（${ms}ms）`),
      { code: 'MODEL_RESPONSE_TIMEOUT', timeoutKind: kind }
    )), Math.min(ms, 2147483647));
  };

  /** 发一次请求。返回 { ok, status, text, headers }，网络层错误直接抛。 */
  let lastAttemptId, lastAttemptModel, managedReceipt, primaryWire;
  // 本次逻辑请求的降级种类（'parameter-degrade' | 'image-compat'）；null = 未降级。
  let degradeKind = null;
  const post = async (body, attemptDegradeKind = null) => {
    degradeKind = attemptDegradeKind;
    const parameterDegrade = degradeKind === 'parameter-degrade';
    const degraded = Boolean(degradeKind);
    const physicalAttemptId = randomUUID();
    const metadata = { physicalAttemptId, activeVersionId: managed?.versionId, retryIndex: requestObservation?.retryIndex ?? 0,
      controlOperationId: managed?.controlOperationId, configurationSource: managed?.configurationSource,
      ...managed?.bindingMetadata, candidateIndex: requestObservation?.candidateIndex ?? 0, parameterDegrade,
      ...(degradeKind ? { degradeKind } : {}), timeoutMs,
      temperatureSource: temperature !== null ? 'DOMAIN_CALLER' : managedParameters && Object.hasOwn(managedParameters, 'temperature') ? 'MANAGED_OVERRIDE_PRESERVED' : 'LEGACY',
      timeoutSource: managedParameters && Object.hasOwn(managedParameters, 'timeoutMs') ? 'MANAGED_OVERRIDE' : 'LEGACY' };
    const record = (phase, extra = {}) => managedRequest?.observer?.record({ ...metadata, phase,
      timeoutBudgetScope: 'REQUEST_COMPLETION_SHARED', timeoutRemainingMs: Math.max(0, timeoutMs - (Date.now() - startedAt)), ...extra });
    let invoked = false;
    try {
    controller.signal.throwIfAborted();
    await beforeRequest?.();
    controller.signal.throwIfAborted();
    // Snapshot after the first beforeRequest (so cancellation skips the clone) and
    // before the second one (so caller mutations during that hook cannot change the
    // prepared request). The JSON round-trip preserves the historical wire semantics
    // for undefined/toJSON/number normalization and isolates nested caller objects.
    const preparedSerialized = JSON.stringify(body);
    const preparedBody = JSON.parse(preparedSerialized);
    const finalBody = preparedBody;
    const observing = observationScope()?.isActive?.();
    const sent = finalBody.temperature;
    Object.assign(metadata, thinkingObservation(finalBody, parameterDegrade));
    metadata.temperature = Number.isFinite(sent) ? sent : null;
    if (metadata.temperatureSource === 'MANAGED_OVERRIDE_PRESERVED' && sent !== managedParameters.temperature) metadata.temperatureSource = 'DOMAIN_RUNTIME_OR_LEGACY';
    const legacyOutput = Number(maxTokens) > 0 ? Math.floor(Number(maxTokens)) : undefined;
    const outputObservation = { maxOutputTokens: Number.isSafeInteger(finalBody.max_tokens) ? finalBody.max_tokens : null,
      outputLimitMode: controlledOutput === undefined ? 'INHERIT' : 'SET',
      outputLimitSource: controlledOutput === undefined ? finalBody.max_tokens !== legacyOutput ? 'DOMAIN_RUNTIME_OR_LEGACY' : maxTokens > 0 ? 'DOMAIN_CALLER' : 'PROVIDER_DEFAULT' : maxTokens > 0 && maxTokens < controlledOutput ? 'DOMAIN_CALLER' : 'MANAGED_OVERRIDE',
      outputLimitWireField: Object.hasOwn(finalBody, 'max_tokens') ? 'max_tokens' : 'OMITTED', providerOutputLimitBehavior: 'UNKNOWN' };
    Object.assign(metadata, outputObservation);
    record('ATTEMPT_PREPARED');
    if (controlledOutput !== undefined && !outputLimitWireMatches(finalBody, controlledOutput, expectedOutput)) {
      const error = Error('MANAGED_OUTPUT_LIMIT_WIRE_REJECTED'); error.code = 'MANAGED_CHAT_UNAVAILABLE'; throw error;
    }
    if (controlledOutput !== undefined) record('OUTPUT_LIMIT_ASSEMBLED');
    if (managed?.binding && degraded && controlledThinking) { const error = Error('MANAGED_BINDING_STRONG_THINKING_DEGRADE_REJECTED'); error.code = 'MANAGED_CHAT_UNAVAILABLE'; throw error; }
    if (controlledThinking && (!managedThinkingWireMatches(finalBody, thinkingMapping?.params ?? {}, parameterDegrade && thinkingRequest?.effort !== 'off')
      || (finalBody.thinking?.type === 'enabled' && finalBody.tools?.length && finalBody.messages?.some(m => m.role === 'assistant' && typeof m.reasoning_content !== 'string')))) {
      metadata.thinkingStatus = 'COMPATIBILITY_REJECTED';
      const error = Error('MANAGED_THINKING_WIRE_UNSUPPORTED'); error.code = 'MANAGED_CHAT_UNAVAILABLE'; throw error;
    }
    const assertSend = await beforeRequest?.();
    controller.signal.throwIfAborted();
    if (managed?.assertDependencies) managed.assertDependencies();
    if (managed?.state === 'ACTIVE') {
      if (finalBody.model !== managedBinding.model || Object.keys(managedBinding).some(k => api[k] !== managedBinding[k])) {
        const error = Error('ACTIVATION_RUNTIME_BINDING_CHANGED'); error.code = 'MANAGED_CHAT_UNAVAILABLE'; throw error;
      }
    }
    const invoke = (sendApi = api) => {
    const attemptBinding = describeChatBinding(managed, preparedBody.model, sendApi.provider,
      !legacyFallback && !overrides && !poolAccountId ? legacyRevision : null);
     const sendLinks = {
      candidateIndex: metadata.candidateIndex, retryIndex: metadata.retryIndex,
      attemptKind: degradeKind || (metadata.candidateIndex ? 'fallback' : 'primary')
     };
     controller.signal.throwIfAborted();
     if (!expression && typeof assertSend === 'function') assertSend(sendLinks);
     controller.signal.throwIfAborted();
    const wireContext = composeWireContext?.(preparedBody);
    controller.signal.throwIfAborted();
    const wireBody = wireContext?.body ?? preparedBody;
    const adapted = applyProviderRequestAdapter(sendApi, {
      body: wireBody, model: wireBody?.model ?? preparedBody?.model ?? sendApi.model, api: sendApi
    });
    // Without a wire transform/adapter the snapshot text is already the exact wire string;
    // with one, serialize and parse back so the observed/validated body is the payload.
    const hasWireTransform = Boolean(wireContext || adapted.hasBodyTransform);
    const serialized = hasWireTransform ? JSON.stringify(adapted.body) : preparedSerialized;
    const finalBody = hasWireTransform ? JSON.parse(serialized) : preparedBody;
    let wireInput;
    if (validateWireInput) {
      wireInput = measureWireInput(finalBody);
      validateWireInput(wireInput);
    } else if (observing && measureWireInput) {
      try { wireInput = measureWireInput(finalBody); } catch { /* optional budget observation */ }
    }
    controller.signal.throwIfAborted();
    if (managed?.binding) record('BINDING_SEND_VALIDATED', { bindingStatus: 'ELIGIBLE' });
     if (!expression) invoked = true;
    const wireRef = describeObservation(serialized);
    const finalMessagesRef = observing ? describeObservation(finalBody.messages) : undefined;
    const messageLineage = logicalMessagesRef?.digest && finalMessagesRef?.digest
      && logicalMessagesRef.keyVersion === finalMessagesRef.keyVersion
      && logicalMessagesRef.digest === finalMessagesRef.digest ? 'unchanged' : 'unknown';
    if (!degraded) primaryWire = { attemptId: physicalAttemptId, reference: wireRef };
    lastAttemptId = physicalAttemptId;
    lastAttemptModel = finalBody.model;
    // V0/V1.5：统计数据来自即将提交的 finalBody.messages（真实 wire），不读 base64。
    // 三个细粒度开关分别控制：是否投影部件计数 / 是否包含重复提交计数。
    let mediaParts;
    const visionTelemetry = visionTelemetrySettings();
    if (visionTelemetry.enabled && visionTelemetry.recordRequestParts) {
      try {
        const stats = repeatedSubmissionStats(finalBody.messages);
        mediaParts = { partCount: stats.partCount, imageParts: stats.imageParts, videoParts: stats.videoParts,
          uniqueRefs: stats.uniqueRefs,
          ...(visionTelemetry.recordRepeatedSubmission ? { repeatedParts: stats.repeatedParts,
            ...(observationScope()?.gameImageTurn ? { parts: stats.parts } : {}) } : {}) };
      } catch { mediaParts = undefined; }
    }
     return observeModelAttempt({ model: finalBody.model, endpoint: sendApi.baseUrl, signal: controller.signal, attemptId: physicalAttemptId,
      timedOut: () => controller.signal.reason === timeoutReason || Boolean(phaseTimeout()),
      candidateIndex: metadata.candidateIndex, retryIndex: metadata.retryIndex, parameterDegrade, degradeKind,
       request: wireRef, temperature: finalBody.temperature, maxTokens: finalBody.max_tokens,
      toolCount: finalBody.tools?.length, mediaParts, parameters: describeObservation({ temperature: finalBody.temperature, max_tokens: finalBody.max_tokens, tool_choice: finalBody.tool_choice }),
        effectiveParameters: { ...wireInput, messageLineage, timeoutMs, temperatureSource: metadata.temperatureSource, timeoutSource: metadata.timeoutSource,
        outputLimitSource: metadata.outputLimitSource, configurationSource: metadata.configurationSource ?? 'LEGACY',
        // Each physical attempt has an independent JSON snapshot, so the tool schema
        // fingerprint is computed fresh from the actual wire body (no mutable identity cache).
        toolSchemaFingerprint: describeObservation(finalBody.tools ?? EMPTY_TOOLS),
        toolNames: Array.isArray(finalBody.tools) ? finalBody.tools.map(tool => tool?.function?.name) : undefined,
        messageCount: Array.isArray(finalBody.messages) ? finalBody.messages.length : undefined,
        messageRoles: Array.isArray(finalBody.messages) ? finalBody.messages.map(message => message?.role) : undefined,
        maxCompletionTokens: finalBody.max_completion_tokens,
        modelBindingRevision: attemptBinding.bindingRevision,
        modelBindingMissingReason: attemptBinding.reason ?? undefined,
        modelBindingId: metadata.actualProviderId ?? sendApi.provider, thinkingStatus: metadata.thinkingStatus, thinkingSource: metadata.thinkingSource,
        thinkingEffort: metadata.thinkingWire.effort, thinkingWireMode: metadata.thinkingWire.representation,
        toolChoiceMode: typeof finalBody.tool_choice === 'string' ? ['auto', 'none', 'required'].find(mode => mode === finalBody.tool_choice)
          : finalBody.tool_choice ? 'function' : 'omitted' }
    }, async () => {
    for (const transform of transformed.observedTransforms) noteObservation('model.transform', transform);
     if (observing && degraded) noteObservation('model.transform', {
       transformId: degradeKind === 'image-compat' ? 'transport.image-compat' : 'transport.parameter-degrade',
       phase: 'before-send', transformScope: degradeKind === 'image-compat' ? 'messages' : 'request-body',
       inputAttemptId: primaryWire?.attemptId, inputRef: primaryWire?.reference, outputRef: wireRef,
       outcome: primaryWire?.reference?.digest && wireRef?.digest && primaryWire.reference.digest !== wireRef.digest
         ? 'transformed' : 'unknown',
       reasonCode: degradeKind === 'image-compat' ? 'gateway-image-rejected' : 'gateway-parameter-rejected'
     });
     if (observing && messageLineage === 'unknown') noteObservation('model.transform', {
       transformId: 'transport.wire-message-lineage', phase: 'before-send', transformScope: 'messages',
       inputRef: logicalMessagesRef, outputRef: finalMessagesRef, outcome: 'unknown',
       reasonCode: 'wire-message-lineage-unknown'
     });
     if (!expression) controller.signal.throwIfAborted();
     wireContext?.onSend?.(physicalAttemptId);
     noteModelInput(serialized, physicalAttemptId);
     let phaseTimer = null;
     const transportPhase = (phase, info = {}) => {
       if (phase === 'fetch-started') {
         onRequestPhase?.('fetch-started', { attemptId: physicalAttemptId });
         record('FETCH_INVOKED');
         phaseTimer = startPhase('response-headers', responseTimeouts?.headersMs);
       } else if (phase === 'headers-received') {
         clearTimeout(phaseTimer);
         phaseTimer = startPhase('response-body', responseTimeouts?.bodyMs);
         onRequestPhase?.('headers-received', { attemptId: physicalAttemptId, httpStatus: info.httpStatus });
         record('HTTP_RESPONSE', { httpStatus: info.httpStatus });
       } else if (phase === 'body-completed' || phase === 'body-failed') {
         clearTimeout(phaseTimer);
         phaseTimer = null;
         const bodyRead = phase === 'body-completed';
         onRequestPhase?.(bodyRead ? 'body-completed' : 'body-failed', { attemptId: physicalAttemptId });
         record(bodyRead ? 'RESPONSE_BODY_READ' : 'RESPONSE_BODY_UNAVAILABLE', { httpStatus: info.httpStatus });
       }
     };
     const sendTransport = (url, options) => {
       if (!expression) return transportFetch(url, options, transport);
       if (typeof assertSend === 'function') assertSend(sendLinks);
       controller.signal.throwIfAborted();
       return expression.submit(() => {
         invoked = true;
         return transportFetch(url, options, transport);
       });
     };
     try {
       controller.signal.throwIfAborted();
       const pending = executeModelRequest({
         baseUrl: sendApi.baseUrl, apiKey: sendApi.apiKey, model: finalBody.model,
         auth: ({ baseUrl, model, apiKey }) => authHeaders(apiKey, baseUrl, model),
         headers: adapted.headers,
         body: serialized,
         signal: controller.signal,
         maxResponseBytes: MODEL_RESPONSE_LIMITS.chat,
         transport: sendTransport,
         onRequestPhase: transportPhase
       });
       if (expression && invoked) {
         try { onExpressionAttempt?.(physicalAttemptId, finalBody.messages); } catch { /* optional evidence */ }
       }
       const res = await pending;
       if (!res.ok) {
         try {
           const data = observationScope()?.isActive?.() ? JSON.parse(res.text) : null;
           if (data?.usage) noteModelResponse({ attemptId: physicalAttemptId, model: finalBody.model, responseModel: data.model, usage: data.usage });
         } catch { /* HTTP error bodies are not required to contain JSON or usage */ }
       }
       return res;
     } finally { if (phaseTimer) clearTimeout(phaseTimer); }
    });
    };
    const pendingResponse = managed?.withBindingSend ? managed.withBindingSend(api, finalBody, invoke) : invoke();
    if (managed?.state === 'ACTIVE') managedReceipt = managed.recordAttempt({ attemptId: physicalAttemptId, temperature: body.temperature, timeoutMs, parameterDegrade, callerTemperature: temperature !== null, legacyFallback, outputObservation, thinkingObservation: thinkingObservation(finalBody, parameterDegrade) });
     const response = await pendingResponse;
     if (expression) {
       try { onExpressionAttemptResult?.(physicalAttemptId, !response.bodyRead ? 'UNKNOWN' : response.ok ? 'RESPONSE_RECEIVED' : 'HTTP_ERROR', response.status); }
       catch { /* optional evidence */ }
     }
     return response;
    } catch (error) {
      if (expression && invoked) {
        try { onExpressionAttemptResult?.(physicalAttemptId, 'UNKNOWN'); } catch { /* optional evidence */ }
      }
      const timeoutKind = phaseTimeout();
      onRequestPhase?.(timeoutKind ? 'attempt-timed-out' : controller.signal.aborted ? 'attempt-aborted' : 'attempt-failed',
        { attemptId: physicalAttemptId, ...(timeoutKind ? { timeoutKind } : {}) });
     if (error?.bindingSendOutcomeUnknown) record('BINDING_SEND_OUTCOME_UNKNOWN');
      else record(invoked ? 'TRANSPORT_FAILED' : 'ATTEMPT_BLOCKED', { ...(managed?.binding && !invoked ? { bindingStatus: 'REJECTED' } : {}), reason: !invoked ? 'PRE_SEND' : controller.signal.aborted ? 'ABORTED' : 'FETCH_OR_NETWORK' });
      throw error;
    }
  };

  const baseBody = buildBaseBody();
  const scope = observationScope();
  const logicalMessagesRef = scope?.isActive?.()
    ? scope.modelRequest?.promptFingerprint ?? describeObservation(messages) : undefined;
  const transformed = await applyRequestTransforms(baseBody).catch(error => { cleanup(); throw error; });
  let body = transformed.body;
  const removedTemperature = transformed.removedTemperature;
  // ── 已知拒收 GIF 的模型：后续轮次直接预替换，不再撞一次 400 ──
  // 只在同一进程内、同一端点+模型、同一 GIF 内容上生效；首次拒收由下面的
  // 「图片兼容降级」负责转换并写入缓存。
  const compatScope = imageCompatScope(api, body.model);
  let preflight;
  try {
    preflight = preflightImageCompat(body, { scope: compatScope });
  } catch { preflight = { body, replaced: 0, rewritten: 0 }; }
  if (preflight.replaced) {
    const beforeRef = describeObservation(body);
    body = preflight.body;
    try {
      noteObservation('model.transform', { transformId: 'transport.image-compat', phase: 'before-send',
        transformScope: 'messages', inputRef: beforeRef, outputRef: describeObservation(body.messages),
        outcome: 'transformed', reasonCode: 'gateway-image-rejected' });
    } catch { /* observation is optional */ }
  }

  const failNetwork = (error) => {
    // 网络/超时失败也要回报账号池（只报 HTTP 失败的话，死端点永远不冷却，调度反复踩坑）
    if (poolAccountId) {
      reportPoolFeedback({ accountId: poolAccountId, ok: false, status: 0,
        error: expression ? 'network' : redactSecrets(error?.cause?.message ?? error?.message ?? error, [api.apiKey], { maxLength: 300 }) }, skillManager);
    }
    // 外部 signal 中止（会话级「中止」按钮）：controller.abort(signal.reason) 的
    // reason 会成为 error.cause —— 必须原样上抛（消息含"中止"），
    // isRetryableError 才能判为不可重试、会话才会立刻收尾而不是再打下一发。
    // 不能走下面的"AbortError → 模型请求超时"分支：那条文案会被当成可重试的超时。
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    if (phaseTimeout()) throw controller.signal.reason;
    if (error?.kind === 'configuration' || error?.code === 'MODEL_RESPONSE_TOO_LARGE') throw error;
    if (error?.name === 'AbortError' || controller.signal.reason === timeoutReason) throw new Error(`模型请求超时（${timeoutMs}ms）`);
    if (managed?.binding) throw new Error('受控绑定 network 请求失败');
    if (expression) throw new Error('模型请求失败：network');
    if (error?.kind === 'network' || /^模型请求失败：/.test(String(error?.message ?? ''))) throw error;
    throw new Error(`模型请求失败：${redactSecrets(error?.cause?.message ?? error?.message ?? error, [api.apiKey], { maxLength: Infinity })}`);
  };

  let res;
  try {
    throwIfCancelled();
    res = await post(body);
  } catch (error) {
    cleanup();
    if (['PRIVACY_CHANGED', 'MANAGED_CHAT_UNAVAILABLE', 'CHAT_INPUT_BUDGET_EXCEEDED'].includes(error?.code)) throw error;
    failNetwork(error);
  }

  // ── 网关拒收时的一次性降级重试 ──
  // 两类：① 参数不认（thinking/reasoning，400/422）；② 图片格式不认（GIF，400/415/422）。
  // 谁来决定"去掉哪些参数 / 换什么格式"？由内置 image-compat 或 Skill 的
  // `llm.retry-advisor` 给建议；**重试动作仍然在这里执行**，所以超时预算、abort、
  // 日志、计费口径都不变。只问一次、只重试一次。
  let degradeNote = null;
  if (!res.ok && (res.status === 400 || res.status === 415 || res.status === 422)) {
    let retry;
    try {
      retry = await withoutRejectedParams(body, res.text, ctx, res.status, { scope: compatScope, skillManager });
      throwIfCancelled();
    } catch (error) { cleanup(); throw error; }
    if (retry) {
      degradeKind = retry.kind || 'parameter-degrade';
      degradeNote = managed?.binding && degradeKind === 'parameter-degrade'
        ? '受控绑定沿用原 Legacy 参数降级政策'
        : retry.reason || '网关拒绝扩展参数，已去掉后重试';
      // 思考参数被摘掉后，"与 temperature 互斥"的前提就不成立了，
      // 把用户原本设置的温度还回去，让降级路径等价于"该 Skill 从未生效"。
      if (degradeKind === 'parameter-degrade' && removedTemperature !== undefined && retry.body.temperature === undefined) {
        retry.body.temperature = removedTemperature;
      }
      try {
        throwIfCancelled();   // 降级重试提交前再次检查调用方取消/超时
        res = await post(retry.body, degradeKind);
      } catch (error) {
        cleanup();
        if (['PRIVACY_CHANGED', 'MANAGED_CHAT_UNAVAILABLE', 'CHAT_INPUT_BUDGET_EXCEEDED'].includes(error?.code)) throw error;
        // 降级重试的网络失败同样回报账号池
        failNetwork(error);
      }
    }
  }
  cleanup();

  if (!res.ok) {
    // 回报账号池：失败要降权，限流还要冷却
    if (poolAccountId) {
      reportPoolFeedback({ accountId: poolAccountId, ok: false, status: res.status,
        error: expression ? 'http-error' : redactSecrets(res.text, [api.apiKey], { maxLength: 300 }) }, skillManager);
    }
    if (managed?.binding) throw new Error(`模型 API HTTP ${res.status}：受控绑定请求失败`);
    if (expression) throw new Error(`模型 API HTTP ${res.status}`);
    throw new Error(`模型 API HTTP ${res.status}：${redactSecrets(res.text, [api.apiKey], { maxLength: 500 })}`);
  }

  // JSON 解析、坏响应摘要与脱敏由共享执行器协议层负责；这里保留客户端
  // 对托管绑定与专属表达提交的固定错误边界。
  let parsed;
  try {
    parsed = parseChatCompletionText(res.text, {
      contentType: res.contentType, secrets: [api.apiKey], fallbackModel: api.model,
      requireChoice: false, status: res.status
    });
  } catch (parseErr) {
    // 坏响应（HTML 错误页/空体/截断）是典型坏端点信号，同样回报账号池
    if (poolAccountId) {
      reportPoolFeedback({ accountId: poolAccountId, ok: false, status: res.status, error: 'JSON 解析失败（坏响应体）' }, skillManager);
    }
    if (managed?.binding) throw new Error('受控绑定响应 JSON 无法解析');
    if (expression) throw Object.assign(new Error('模型 API 返回了无法解析的 JSON'), { code: 'MODEL_RESPONSE_INVALID' });
    throw parseErr;
  }
  const data = parsed.raw;
  const choice = parsed.choice;
  noteModelResponse({ attemptId: lastAttemptId, responseModel: data?.model, model: lastAttemptModel, usage: data?.usage });
  if (!choice && managed?.binding) throw new Error('受控绑定响应缺少 choices');
  if (!choice && expression) throw Object.assign(new Error('模型 API 响应缺少 choices'), { code: 'MODEL_RESPONSE_INVALID' });
  if (!choice) throw new Error(`模型 API 响应缺少 choices：${redactSecrets(JSON.stringify(data), [api.apiKey], { maxLength: 300 })}`);

  const result = {
    ...(managedReceipt ? { managedConfigReceipt: managedReceipt } : {}),
    message: parsed.message,
    finishReason: parsed.finishReason,
    usage: parsed.usage,
    model: data?.model ?? api.model,
    raw: data,
    // 本次请求是否因为参数被拒而走了降级路径（UI/排障可见）
    degraded: Boolean(degradeNote),
    degradeNote
  };

  // 响应加工：内置思考提取 + Skill 转换器（提取 reasoning、补统计等），错误隔离 + 串行。
  await applyResultTransforms(result, ctx, skillManager);
  // 回报账号池：这次用了哪个端点、耗时多少（用于动态调权）
  if (poolAccountId) {
    reportPoolFeedback({ accountId: poolAccountId, ok: true, latencyMs: Date.now() - startedAt }, skillManager);
  }
  return result;
}

/**
 * 回报账号池一次调用的结果（成功延迟 / 失败原因）。
 *
 * 单独抽成函数是因为它有两个调用点，而且**必须错误隔离**：
 * 账号池统计坏了绝不能影响模型调用本身 —— 统计丢了只是调度不够聪明，
 * 而抛错会直接让整轮对话失败，代价完全不对等。
 */
function reportPoolFeedback(payload, skillManager) {
  if (!skillManager) return;
  try {
    for (const p of skillManager.getCapabilityProviders('llm.endpoint-feedback', {})) {
      p.fn(payload);
      break;
    }
  } catch (error) {
    skillManager.recordError('account-pool', error);
  }
}

/** 依次执行内置思考提取 + llm.response / llm.usage 转换器（错误隔离）。 */
async function applyResultTransforms(result, ctx, skillManager) {
  // ── 内置思考模式（原 thinking-adapters 插件收编）：提取思考内容与思考 token ──
  try {
    const reasoning = extractReasoning(result.message);
    if (reasoning) result.reasoning = reasoning;
  } catch { /* 提取失败不影响主流程 */ }
  const responseTransforms = skillManager ? skillManager.getResponseTransforms(ctx) : [];
  for (const fn of responseTransforms) {
    try {
      const next = await fn({ result, ...ctx });
      if (next && typeof next === 'object' && next.result) Object.assign(result, next.result);
    } catch (error) {
      skillManager?.recordError('llm.response', error);
    }
  }
  // reasoning tokens 这类附加统计：写进 result.extraUsage，由 orchestrator 决定怎么累加
  const extra = {};
  let hasExtra = false;
  try {
    const n = extractReasoningTokens(result.usage);
    if (n) { extra.reasoningTokens = n; hasExtra = true; }
  } catch { /* 统计失败不影响主流程 */ }
  const usageTransforms = skillManager ? skillManager.getUsageTransforms(ctx) : [];
  for (const fn of usageTransforms) {
    try {
      const add = await fn({ result, usage: result.usage, ...ctx });
      if (add && typeof add === 'object') {
        for (const [k, v] of Object.entries(add)) {
          const n = Number(v) || 0;
          if (n) { extra[k] = (extra[k] || 0) + n; hasExtra = true; }
        }
      }
    } catch (error) {
      skillManager?.recordError('llm.usage', error);
    }
  }
  if (hasExtra) result.extraUsage = extra;
}

/**
 * 询问"是否应该换一种请求体重试一次"。
 * 返回 { body, reason, kind } 或 null（不重试）。
 *
 * 顺序：内置思考参数降级 → 内置图片兼容（GIF→首帧）→ Skill 顾问。
 * 只询问一次、只重试一次：避免参数互斥时来回重试把配额烧穿。
 */
async function withoutRejectedParams(body, errorText, ctx, status = 400, { scope = '', skillManager = null } = {}) {
  // 内置思考参数降级 → 内置图片兼容（GIF→首帧）；只询问一次、只重试一次。
  const builtin = planBuiltinGatewayRetry({ body, status, errorText });
  if (builtin?.kind === 'parameter-degrade') {
    return { body: builtin.body, reason: builtin.reason, kind: builtin.kind };
  }
  if (builtin?.kind === 'image-compat') {
    const compat = await applyImageCompat(body, { scope, status }).catch(() => null);
    if (compat) return { body: compat.body, reason: compat.reason, kind: 'image-compat' };
  }
  const advisors = skillManager ? skillManager.getRetryAdvisors(ctx) : [];
  for (const { fn, skillId } of advisors) {
    try {
      // 把真实状态码传下去：不同顾问关心的码不同
      // （思考参数只看 400/422，图片兼容还要看 415）。
      // 顾问返回 null 表示"这个错误不归我管"，继续问下一个。
      const r = await fn({ body, errorText, status, ...ctx });
      if (!r) continue;
      if (r.body && typeof r.body === 'object') {
        return { body: r.body, reason: String(r.reason || `已按 ${skillId} 建议降级重试`), kind: 'parameter-degrade' };
      }
    } catch (error) {
      skillManager?.recordError(skillId, error);
    }
  }
  return null;
}

/** 获取模型列表（GET /models）。返回 [{ id }]；失败抛错。 */
export async function listModels(options = {}) {
  const cfg = effectiveApi();
  const transport = options && typeof options === 'object' ? options.transport : null;
  const policy = modelEndpointPolicy(joinUrl(cfg.baseUrl, '/models'), { requireTrusted: true });
  if (!policy.ok) throw Object.assign(new Error('端点地址无效或不受信任（仅支持 HTTPS 或本机回环 HTTP）'), { code: 'MODEL_ENDPOINT_UNTRUSTED' });
  const res = await transportFetch(joinUrl(cfg.baseUrl, '/models'), {
    headers: authHeaders(cfg.apiKey, cfg.baseUrl),
    redirect: 'error',
    signal: AbortSignal.timeout(15000)
  }, transport);
  if (!res.ok) { await res.body?.cancel?.().catch?.(() => {}); throw new Error(`获取模型列表失败：HTTP ${res.status}`); }
  let data;
  try { data = await readResponseJsonBounded(res, MODEL_RESPONSE_LIMITS.modelList); }
  catch { throw new Error('获取模型列表失败：返回不是合法 JSON 或响应过大'); }
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  return list.map((m) => ({ id: String(m.id ?? m.model ?? m) })).filter((m) => m.id);
}

/**
 * 累加 usage。
 * 同时累计 cachedTokens（命中前缀缓存的 prompt 部分）—— 中转站会在
 * usage.prompt_tokens_details.cached_tokens 里返回它，成本看板与缓存命中率统计都依赖这个数。
 */
export function addUsage(target, usage) {
  if (!usage) return target;
  const prompt = Number(usage.prompt_tokens) || 0;
  const completion = Number(usage.completion_tokens) || 0;
  target.promptTokens += prompt;
  target.completionTokens += completion;
  target.totalTokens += Number(usage.total_tokens) || (prompt + completion);
  // 各家返回路径不同，逐个兼容
  const cached = usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens
    ?? usage.cached_tokens
    ?? 0;
  target.cachedTokens = (Number(target.cachedTokens) || 0) + (Number(cached) || 0);
  return target;
}

export function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, calls: 0 };
}

/** 缓存命中率（0~1）。没有 prompt 数据时返回 0。 */
export function cacheHitRate(usage) {
  const p = Number(usage?.promptTokens) || 0;
  if (!p) return 0;
  return Math.min(1, Math.max(0, (Number(usage?.cachedTokens) || 0) / p));
}

/**
 * 按配置单价折算成本（元）。
 *
 * 三种单价来源：
 *   1. useOfficialPrice=true 且模型 id 在内置价格表里 → 用官方价（缓存部分单独计价）
 *   2. 否则用用户手填的 priceInputPerM / priceOutputPerM / priceCachedPerM
 *   3. 都没有 → 0（不估算）
 *
 * 缓存命中部分优先走 cached 单价；官方价里 cached 为 null 时（该模型无缓存优惠）
 * 退回按普通输入价计算。
 *
 * 峰谷分时：opts.at 传调用时刻（毫秒时间戳）时，对支持分时的厂商（DeepSeek）
 * 按该时刻自动取高峰价或闲时价。不传 at 则按闲时计价（保守估值，会偏低）。
 * 历史统计请看 sumCostByTime() —— 它按每条记录的时刻分别计价后汇总，更准。
 */
export function estimateCost(usage, opts = {}) {
  // 成本只与"实际调用的模型"有关。opts.model 优先（统计时逐条传入各自的模型），
  // 不传才回退到当前选中的模型。opts.config 允许调用方传入自己的配置快照
  // （例如视觉执行器只持有显式快照，不应偷偷读全局配置）。
  const config = opts.config ?? getConfig();
  const model = String(opts.model ?? config.api?.model ?? '');

  const promptTokens = Number(usage?.promptTokens) || 0;
  const completionTokens = Number(usage?.completionTokens) || 0;
  const cachedTokens = Math.min(Number(usage?.cachedTokens) || 0, promptTokens);
  // 未命中缓存的输入 = 总输入 - 命中部分
  const freshTokens = Math.max(0, promptTokens - cachedTokens);

  // 统一走 resolveModelPrice：自定义 > 内置官方表 > 全局兜底
  // 注意：第二个参数要传完整配置对象（内部读 cfg.api.*），
  // 传 effectiveApi() 的返回值（它就是 api 本身）会导致取不到字段。
  const p = resolveModelPrice(model, config);

  // 峰谷：传了 at（调用时刻）且该模型有 peak 档位就取对应档
  const tier = p.peak && opts.at ? priceAt(p, opts.at) : null;
  const inPrice = tier ? tier.in : p.in;
  const outPrice = tier ? tier.out : p.out;
  const cachedPrice = tier ? tier.cached : p.cached;

  const source = p.source;
  const matched = p.matched;
  const peak = Boolean(tier?.peak);
  const hasPeakTiers = Boolean(p.peak);

  const prices = { in: inPrice, out: outPrice, cached: cachedPrice };
  const cost = tokenCost(freshTokens, cachedTokens, completionTokens, prices);

  return {
    cost,
    source,
    breakdown: {
      fresh: tokenCost(freshTokens, 0, 0, prices),
      cached: tokenCost(0, cachedTokens, 0, prices),
      output: tokenCost(0, 0, completionTokens, prices)
    },
    prices,
    matched,
    // 峰谷信息：hasPeakTiers 表示这个模型是否分时段计价
    peak,
    hasPeakTiers
  };
}

// Register the authoritative model client for transport-bound environments.
registerModelClient({ chatCompletion, chatCompletionWithRetry, listModels });
