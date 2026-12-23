// Descriptions only. Never import configuration, clients, stores or Skill runtime.
import { AI_TASK_CATALOG } from '../observability/ai-task-catalog.js';
import { getDeepSeekCatalog } from './deepseek-capabilities.js';

const ref = (file, symbol) => `${file}#${symbol}`;
const config = ref('src/runtime/config.js', 'DEFAULT_CONFIG');
const assembly = ref('src/runtime/app.js', 'createApp');
const llm = ref('src/models/llm.js', 'requestCompletion');
const structured = ref('src/models/structured-json.js', 'requestStructuredJsonOnce');
const thinking = ref('src/models/thinking.js', 'buildThinkingParams');
const providers = ref('src/models/providers.js', 'testModelChatOnce');
const notification = ref('src/models/notification-summary.js', 'requestNotificationSummaryOnce');
const organizer = ref('src/tasks/notification-organizer.js', 'createNotificationOrganizer');
const vision = ref('src/models/vision-scan.js', 'detectModelVisionOnce');
const search = ref('src/capabilities/network/web-search.js', 'deepSeekSearchOnce');
const memory = ref('src/bot/chat/orchestrator.js', 'Orchestrator.#requestMemory');
const modelKey = ref('src/models/llm.js', 'resolveApiKey');
const sites = AI_TASK_CATALOG.callSites;
const profiles = [
  ['chat', 'Chat Completion', 'chat-completions', ['chat-agent-completion', 'chat-connectivity-test', 'image-judge', 'vision-execution', 'expression-pilot'], llm],
  ['memory', 'Memory Completion', 'chat-completions', ['memory-completion'], memory],
  ['media-summary', 'Media Summary', 'chat-completions', ['bilibili-subtitle-summary', 'avtool-transcript-summary'], ref('src/capabilities/avtool/transcript-api.js', 'pushTranscript')],
  ['structured', 'Structured JSON', 'structured-json', sites.filter(s => s.client === 'structured-json').map(s => s.callSiteId), structured],
  ['notification', 'Notification Summary', 'notification-summary', ['notification-summary-generation'], notification],
  ['provider-test', 'Provider Test', 'provider-test', ['provider-connectivity-test'], providers],
  ['vision-probe', 'Vision Probe', 'vision-probe', ['vision-capability-probe'], vision],
  ['responses-search', 'DeepSeek Responses Search', 'responses-search', ['deepseek-native-search'], search]
].map(([clientId, displayName, catalogClient, callSiteIds, consumer]) => ({
  clientId, displayName, catalogClient, callSiteIds, sourceRefs: [consumer],
  protocol: clientId === 'responses-search' ? 'responses' : 'chat-completions',
  binding: {
    components: ['provider', 'endpoint', 'credential-reference', 'model', 'protocol', 'parameter-set'],
    current: clientId === 'structured' ? 'global-api-injection; personality-evaluate-and-dsh-review-replace-model-only'
      : clientId === 'chat' ? 'saved-api-endpoint-and-selected-provider-key; pool-and-fallback-can-change-binding'
      : clientId === 'memory' ? 'follow-chat-main-path-or-complete-dedicated-provider-endpoint-key-model'
      : clientId === 'notification' || clientId === 'responses-search' ? 'dedicated-endpoint-model-and-key-or-environment-reference'
      : clientId === 'provider-test' ? 'explicit-key-or-exact-server-saved-endpoint-credential-binding; ambiguous-or-unbound-target-rejected'
      : 'caller-supplied-provider-endpoint-key-model',
    independentBindingProposal: { status: 'PROPOSED', implemented: 'NOT_IMPLEMENTED',
      components: ['providerId', 'modelId', 'protocolId', 'parameterSetId'], writeAuthority: 'NOT_GRANTED' }
  }
}));
const byProfile = new Map(profiles.map(p => [p.clientId, p]));
const taskIds = (ids, phases = []) => [...new Set(ids.flatMap(id => {
  const linked = sites.find(s => s.callSiteId === id)?.taskTypeIds || [];
  return id === 'personality-phase-generation' && phases.length
    ? linked.filter(taskId => AI_TASK_CATALOG.taskTypes.find(t => t.taskTypeId === taskId).purposeIds.some(p => phases.some(phase => p === `personality-${phase}`)))
    : linked;
}))];
const fields = [];
// literal contains public source constants only; credential defaults are symbolic.
function field(clientId, key, displayName, valueType, configPaths, options = {}) {
  const p = byProfile.get(clientId), ids = options.ids || p.callSiteIds;
  const fixed = options.fixed === true, candidate = options.candidate === true;
  const consumption = options.consumption || (candidate ? 'NOT_CONSUMED' : 'CONSUMED');
  const sourceRefs = [...new Set([...(options.refs || [p.sourceRefs[0]]), ...(configPaths.length ? [config] : [])])];
  const defaultSource = { kind: options.defaultKind || (fixed ? 'implementation-constant' : 'source-default-or-caller'), sourceRefs,
    note: options.defaultNote || 'See source references; no current configuration is read.' };
  if (Object.hasOwn(options, 'literal')) defaultSource.literal = options.literal;
  fields.push({
    fieldId: `${clientId}.${key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`, clientId, displayName, valueType,
    valueSchema: { type: valueType, validationMode: 'DESCRIPTION_ONLY', constraints: options.valueConstraints || [],
      runtimeEnforcer: 'NOT_IMPLEMENTED_BY_THIS_CATALOG' },
    configOwner: options.owner || (configPaths.length ? 'src/runtime/config.js' : p.sourceRefs[0].split('#')[0]),
    configPaths, sourceRefs, consumerRefs: [...new Set([p.sourceRefs[0], ...(options.consumers || [])])], defaultSource,
    supportedCallSiteIds: ids, supportedTaskTypeIds: taskIds(ids, options.phases),
    applicability: { condition: options.condition || 'all-listed-call-sites', phases: options.phases || [] },
    overrideScopes: options.scopes || (fixed ? ['domainConstraint'] : ['global']),
    currentConfigurable: { status: fixed || candidate || consumption === 'NOT_CONSUMED' ? 'NOT_CONFIGURABLE' : options.surface ? 'AVAILABLE' : 'UNKNOWN',
      surface: fixed || candidate || consumption === 'NOT_CONSUMED' ? 'NONE' : options.surface || 'UNKNOWN',
      authorization: 'describes-existing-surface-not-current-owner-authorization', writeAuthority: 'NOT_GRANTED' },
    adapterSupport: { implementation: candidate ? 'NOT_IMPLEMENTED' : 'IMPLEMENTED', callSiteConsumption: consumption,
      mappingCompleteness: options.mappingCompleteness || 'SOURCE_DESCRIBED' },
    domainValidation: { status: candidate ? 'REQUIRED_BEFORE_IMPLEMENTATION' : 'REQUIRED_BEFORE_CHANGE',
      sourceRefs: [...new Set(ids.flatMap(id => sites.find(s => s.callSiteId === id).validatorRefs))],
      note: options.validation || 'Existing validators remain independent; this catalog validates metadata, never a configuration value.' },
    fixedConstraints: fixed ? ['implementation-constants'] : options.constraints || [],
    protocolMapping: { protocol: p.protocol, wirePath: options.wire || 'not-a-wire-body-field', rule: options.rule || 'original-consumer-only' },
    runtimeDependencies: options.dependencies || [],
    preview: { level: 'DECLARED', resolvedImplementation: 'NOT_IMPLEMENTED', preparedImplementation: 'NOT_IMPLEMENTED',
      determinacy: options.determinacy || (fixed ? 'SOURCE_CONSTANT' : 'CONTEXT_REQUIRED'),
      valueSources: configPaths.length ? configPaths : sourceRefs,
      overrideReasons: options.overrides || [], mayBeRewrittenOrRemoved: options.rewritten === true,
      laterAttemptChange: options.attempts === true ? 'CONDITIONAL' : 'NO_CLIENT_RETRY', currentValue: 'NOT_EVALUATED' },
    compatibility: { required: true, currentModelVerification: 'NOT_RUN', parameterCombinationVerification: 'NOT_EVALUATED',
      catalogClient: p.catalogClient, enforcement: 'NOT_IMPLEMENTED' },
    futureChange: { status: candidate ? 'PROPOSED' : 'REVIEW_REQUIRED',
      requirements: options.requirements || ['client-and-protocol-compatibility', 'domain-validation', 'explicit-owner-write-authorization'],
      permanentlyForbidden: false },
    evidenceStatus: candidate ? 'PROPOSED' : 'SOURCE_CONFIRMED'
  });
}

for (const id of ['chat', 'memory', 'structured']) {
  const dynamic = id === 'chat' || id === 'memory';
  field(id, 'endpoint', '端点来源', 'endpoint-reference', ['api.baseUrl', ...(id === 'memory' ? ['memory.provider', 'providers[].baseURL'] : [])], {
    surface: 'EXISTING_UI', literal: '', refs: id === 'memory' ? [memory, llm] : [assembly, llm, structured],
    rule: dynamic ? 'main-path-may-use-endpoint-pick; explicit-overrides-bypass-pool' : 'append-chat-completions; validate-http-s-url-no-userinfo-query-fragment',
    dependencies: dynamic ? ['active-endpoint-pick-provider', 'current-candidate'] : ['injected-api'], attempts: dynamic, determinacy: dynamic ? 'CONDITIONAL' : 'CONTEXT_REQUIRED'
  });
  field(id, 'provider', 'Provider 身份', 'provider-reference', ['api.provider', 'providers'], {
    surface: 'EXISTING_UI', literal: '', rule: 'provider-identity-is-not-protocol-or-automatic-endpoint-resolution',
    refs: [modelKey, ...(id === 'memory' ? [memory] : [assembly])]
  });
  field(id, 'credential', '凭据来源标签', 'credential-reference', ['dshProviderKeys', 'providers[].apiKey', 'api.apiKey'], {
    surface: 'EXISTING_UI', refs: [modelKey, ...(id === 'memory' ? [memory] : [assembly])], defaultKind: 'reference-only',
    defaultNote: 'No credential values. Main resolver skips empty/masked provider key, then legacy key, then direct key; dedicated memory uses currentProviders.',
    wire: 'authorization-header', rule: 'reference-only; resolution-remains-in-original-client', attempts: dynamic
  });
  field(id, 'model', '模型身份', 'model-reference', ['api.model'], {
    surface: 'EXISTING_UI', literal: '', wire: 'model', dependencies: dynamic ? ['message-modalities', 'candidate', 'endpoint-pick', 'skill-transforms'] : ['domain-phase'],
    rewritten: dynamic, attempts: dynamic, determinacy: dynamic ? 'CONDITIONAL' : 'CONTEXT_REQUIRED',
    rule: id === 'structured' ? 'injected-model; evaluate-and-review-overrides-change-model-only' : 'main-pool-then-video-or-image-model; overrides-bypass-those-steps'
  });
  field(id, 'protocol', '当前协议', 'enum', [], { fixed: true, literal: 'chat-completions', wire: 'endpoint-suffix', rule: 'no-configurable-protocol-switch' });
}
for (const id of ['chat', 'memory']) {
  field(id, 'temperature', '采样温度', 'number', id === 'chat' ? ['api.temperature'] : [], {
    ...(id === 'chat' ? { ids: ['chat-agent-completion', 'expression-pilot'] } : {}),
    ...(id === 'memory' ? { fixed: true } : { surface: 'EXISTING_UI' }), literal: id === 'memory' ? 0.2 : 0.8,
    wire: 'temperature', rewritten: true, attempts: true, determinacy: 'CONDITIONAL', refs: [llm, memory],
    overrides: ['thinking-may-omit-temperature', 'skill-transform', 'parameter-degrade-may-restore'],
    rule: 'explicit-argument-before-api-temperature; numeric-conversion; later-transform-or-removal',
    validation: 'Chat UI clamps 0..2 but currently Number(value)||0.8 converts zero to 0.8; no universal server parameter schema.',
    valueConstraints: [{ source: 'existing-chat-ui-only', min: 0, max: 2, applies: id === 'chat' ? 'saved-ui-input' : 'not-applicable-to-fixed-domain-value' }]
  });
  field(id, 'thinking', '思考模式、强度与预算', 'parameter-description', ['api.thinkingMode', 'api.thinkingEffort', 'api.thinkingBudget'], {
    ...(id === 'chat' ? { ids: ['chat-agent-completion', 'chat-connectivity-test', 'expression-pilot'] } : {}),
    surface: 'EXISTING_UI_AND_CONFIG_FILE', refs: [thinking, ref('src/models/thinking.js', 'resolveThinkingRequest'), llm],
    defaultNote: 'mode=auto; effort=empty; budget=0. Budget has config-file read point, no general UI.',
    wire: 'dialect-dependent-thinking-fields', mappingCompleteness: 'PARTIAL', rewritten: true, attempts: true, determinacy: 'CONDITIONAL',
    dependencies: ['actual-model-and-endpoint', 'per-call-context-off', 'skill-transforms', 'gateway-rejection'],
    consumption: id === 'memory' ? 'CONDITIONAL' : 'CONSUMED', condition: id === 'memory' ? 'follow-chat-branch; dedicated-overrides-do-not-copy-global-thinking-fields' : 'all-listed-call-sites',
    rule: 'per-call-off; valid-effort-or-legacy-mode; host-first-dialect; DeepSeek-toggles-only-no-effort-mapping'
  });
  field(id, 'output-limit', id === 'chat' ? '最大输出 Token 数量' : '调用参数输出上限', 'integer', [], {
    defaultKind: 'caller-argument', defaultNote: 'maxTokens argument defaults to 0; omitted from body unless >0. Listed production callers do not pass it.',
    ...(id === 'chat' ? { surface: 'MANAGED_CALL_SITE_OR_CALLER' } : { surface: 'CALLER_ARGUMENT_ONLY' }), wire: 'max_tokens', rule: id === 'chat' ? 'Managed Chat SET is an exact-model ceiling; caller can lower; INHERIT caller or omitted; no api.maxTokens consumer' : 'Number(maxTokens)>0 then floor; DeepSeek models use max(20000, requested); no api.maxTokens consumer', rewritten: true, attempts: true,
    determinacy: 'CONDITIONAL', dependencies: ['call-arguments', 'skill-transforms']
  });
  field(id, 'timeout', '聊天客户端超时', 'duration-ms', ['api.timeoutMs'], {
    ...(id === 'chat' ? { ids: ['chat-agent-completion', 'chat-connectivity-test', 'expression-pilot'] } : {}),
    surface: 'CONFIG_FILE', literal: 180000, refs: [llm, memory], rule: 'max(5000, Number(api.timeoutMs)||180000); dedicated-memory-overrides-180000',
    overrides: ['caller-abort', 'dedicated-memory-fixed-180000'], dependencies: ['caller-signal', 'current-api-overrides'], attempts: true
  });
  field(id, 'endpoint-pool', '端点选择扩展', 'extension-reference', ['skills'], {
    ...(id === 'chat' ? { ids: ['chat-agent-completion', 'chat-connectivity-test', 'expression-pilot'] } : {}),
    surface: 'EXTENSION_SPECIFIC', defaultKind: 'extension-owned', refs: [llm, ref('src/capabilities/extensions/skills/manager.js', 'getCapabilityProviders')],
    consumption: 'CONDITIONAL', condition: 'no-explicit-api-overrides', dependencies: ['loaded-enabled-available-provider', 'stateful-selection'],
    determinacy: 'CONDITIONAL', attempts: true, rule: 'first-active-provider-only; do-not-execute-for-preview'
  });
  field(id, 'request-transforms', 'Skill 请求变换与降级顾问', 'extension-reference', ['skills'], {
    ...(id === 'chat' ? { ids: ['chat-agent-completion', 'chat-connectivity-test', 'expression-pilot'] } : {}),
    surface: 'EXTENSION_SPECIFIC', refs: [llm, ref('src/models/llm.js', 'withoutRejectedParams')], defaultKind: 'extension-owned',
    determinacy: 'CONDITIONAL', rewritten: true, attempts: true, dependencies: ['active-provider-order', 'runtime-context', 'error-response'],
    rule: 'serial-body-transforms; 400-or-422-may-degrade-once; no-general-final-parameter-schema'
  });
}
field('chat', 'test-temperature', '聊天连通性测试温度', 'number', [], { ids: ['chat-connectivity-test'], fixed: true, literal: 0,
  refs: [ref('logical:private-channels/http-routes', 'createRoutes'), llm], wire: 'temperature', rewritten: true, attempts: true,
  determinacy: 'CONDITIONAL', rule: 'route-requests-zero-before-thinking-and-skill-transforms' });
field('chat', 'test-prompt', '聊天连通性固定输入', 'prompt-reference', [], { ids: ['chat-connectivity-test'], fixed: true,
  refs: [ref('logical:private-channels/http-routes', 'createRoutes')], defaultKind: 'source-template', rule: 'fixed-pong-input-no-persona-prompt-assembly' });
field('chat', 'fallback', '备选模型候选', 'array', ['api.fallbackModels'], { surface: 'EXISTING_UI', literal: [],
  ids: ['chat-agent-completion'], refs: [ref('src/models/llm.js', 'buildCandidateApis'), ref('src/models/llm.js', 'chatCompletionWithRetry')],
  determinacy: 'CONDITIONAL', attempts: true, rule: 'inherit-main-parameters; optional-provider-rebind; loop-continues-next-candidate-even-after-nonretryable-4xx',
  dependencies: ['failure-class', 'candidate-provider-binding'] });
field('chat', 'retry', '单候选重试策略', 'integer', [], { fixed: true, literal: 2, ids: ['chat-agent-completion'],
  refs: [ref('src/models/llm.js', 'chatCompletionWithRetry')], rule: 'two-extra-retries-default; 1s/2s-backoff; separate-from-one-parameter-degrade-and-session-retry', attempts: true });
field('chat', 'modality-models', '图片与视频专用模型', 'model-reference', ['api.visionModel', 'api.videoModel', 'api.videoMode', 'api.vision', 'api.video'], {
  ids: ['chat-agent-completion'],
  surface: 'EXISTING_UI', defaultNote: 'visionModel/videoModel empty; videoMode auto; vision true; video false.',
  refs: [llm, ref('src/bot/chat/context-builder.js', 'buildAgentContext')], rule: 'input-preparation-controls-modality; video-model-before-image-model; no-independent-provider',
  determinacy: 'CONDITIONAL', rewritten: true, attempts: true, dependencies: ['actual-message-parts', 'media-adapters'] });
field('chat', 'prompt', '聊天 Prompt 与动态上下文来源', 'prompt-reference', ['persona', 'promptLayers'], {
  ids: ['chat-agent-completion'],
  surface: 'EXISTING_UI', refs: [ref('src/bot/chat/config-policy.js', 'personaForChat'), ref('src/bot/chat/prompt.js', 'buildSystemPromptLayers'), ref('src/bot/chat/context-builder.js', 'buildAgentContext')],
  scopes: ['global', 'runtimeContext'], determinacy: 'CONDITIONAL', rewritten: true, attempts: true,
  rule: 'global-or-chat-persona; owner-and-role-projection; core-safety-retained; before-llm-messages-may-transform',
  dependencies: ['authorized-context', 'role-version', 'skill-hooks'] });
field('chat', 'tool-rounds', '工具循环上限', 'integer', ['api.maxRounds'], { literal: 12, surface: 'EXISTING_UI', ids: ['chat-agent-completion'],
  refs: [ref('src/bot/chat/agent-runner.js', 'runAgent')], rule: 'local-loop-bound-not-output-token-limit' });
field('chat', 'session-retry', '会话重试次数', 'integer', ['sessionRetryAttempts'], { literal: 2, surface: 'EXISTING_UI', ids: ['chat-agent-completion'],
  refs: [ref('src/bot/chat/orchestrator.js', 'Orchestrator')], rule: 'separate-business-run-retry; no-auto-retry-after-delivery', attempts: true });
field('chat', 'vision-model', '视觉专用模型', 'model-reference', ['api.visionModel', 'api.model'], { ids: ['image-judge', 'vision-execution'],
  surface: 'EXISTING_UI', refs: [ref('src/models/vision-routing.js', 'resolveVisionRoute'), ref('src/bot/vision/provider.js', 'invokeVision')],
  defaultNote: 'visionModel 在视觉结论不为 no-vision 时生效（探测结果 > provider 显式声明 > 内置资料），否则回退主模型。',
  rule: 'specialized-vision-model-only-when-capability-not-no-vision; fallback-to-main-model; no-independent-provider',
  determinacy: 'CONDITIONAL', dependencies: ['model-image-verdict', 'api.vision'] });
field('chat', 'vision-output-limit', '视觉调用输出上限', 'parameter-description', [], { ids: ['image-judge', 'vision-execution'], fixed: true,
  defaultKind: 'implementation-constant', literal: 'image-judge: 1000 then 1800 retry; vision-execution: 650 or omitted',
  refs: [ref('src/bot/chat/triggers/image-judgement.js', 'FIRST_BUDGET'), ref('src/bot/vision/provider.js', 'invokeVision')],
  rule: 'domain-argument-not-api.maxTokens; omitted means provider default' });
field('memory', 'dedicated-model', '记忆跟随或专用模型', 'model-reference', ['memory.useChatModel', 'memory.provider', 'memory.model'], {
  surface: 'EXISTING_UI', defaultNote: 'useChatModel=true; provider/model empty.', scopes: ['global', 'callSite'],
  refs: [memory, ref('src/models/providers.js', 'currentProviders')], rule: 'follow-chat-uses-main-chat-client-without-outer-retry; dedicated-requires-provider-url-key-and-model',
  determinacy: 'CONDITIONAL', dependencies: ['memory-branch', 'provider-catalog'], overrides: ['dedicated-overrides-drop-global-thinking-fields'] });
field('memory', 'prompt', '记忆整理与新建 Prompt', 'prompt-reference', [], { fixed: true, refs: [memory, ref('src/bot/chat/orchestrator.js', 'Orchestrator.#buildConsolidatePrompt')],
  defaultKind: 'domain-template', rule: 'new-or-consolidate-template; JSON-parsing-and-count-validation-preserve-old-memory-on-invalid-output' });

for (const [key, label, type, literal, wire] of [
  ['temperature', '结构化温度', 'number', 0, 'temperature'], ['stream', '结构化流式开关', 'boolean', false, 'stream'],
  ['json-format', 'JSON 输出模式', 'enum', 'json_object', 'response_format.type'], ['tools', '结构化工具调用', 'enum', 'omitted', 'tools']
]) field('structured', key, label, type, [], { fixed: true, literal, wire, rule: 'current-client-limit-not-permanent-ban; preserve-consumer-contract' });
field('structured', 'output-limit', '领域输出上限', 'integer', [], { fixed: true, defaultKind: 'domain-constant',
  defaultNote: 'Per-call-site policies contain literal token limits; generic helper default is 3000.', wire: 'max_tokens', rule: 'domain-argument-over-helper-default' });
field('structured', 'prompt', '领域 Prompt 与资料来源', 'prompt-reference', ['promptOverrides', 'automationContextSources', 'observation.promptExtra'], {
  ids: ['growth-synthesis', 'growth-report-generation', 'observation-generation', 'role-reflection-generation', 'private-setting-review', 'private-setting-security-review'],
  surface: 'EXISTING_UI_CONDITIONAL', refs: [assembly, ref('src/models/prompt-catalog.js', 'defaultSectionedPrompt'), ref('src/models/prompt-catalog.js', 'withPromptExtra')],
  consumption: 'CONDITIONAL', condition: 'only-site-policies-listing-editable-prompt-sources', scopes: ['global', 'callSite', 'runtimeContext'],
  rule: 'sectioned-full-override-or-observation-base-plus-extra; others-fixed; no-template-or-runtime-body-export' });
field('structured', 'fixed-prompt', '当前固定领域模板', 'prompt-reference', [], {
  ids: ['personality-phase-generation', 'forward-summary', 'subscription-analysis', 'privacy-persona-generation', 'privacy-notes-generation', 'greeting-generation', 'dsh-fallback-risk-review'],
  fixed: true, defaultKind: 'domain-template', rule: 'fixed-template-or-phase-template; owner-notes-and-greeting-template-are-input-data-not-system-replacement' });
field('structured', 'timeout', '领域取消信号', 'duration-ms', [], { fixed: true, defaultKind: 'domain-policy',
  defaultNote: 'Per-site deadlines below; helper has no timer and ignores api.timeoutMs. Private review signals are not supplied.',
  refs: [structured, assembly], rule: 'forward-signal-only; no-invented-timeout-for-private-review', determinacy: 'CONDITIONAL', dependencies: ['domain-controller'] });
field('structured', 'evaluation-model', '人格评估模型覆盖', 'model-reference', ['RoleProfile.personalityPolicy.evaluationModel'], {
  owner: 'src/bot/roles/personality-policy.js',
  ids: ['personality-phase-generation'], phases: ['evaluate'], scopes: ['phase'], surface: 'EXISTING_UI', literal: '', refs: [assembly],
  rule: 'nonempty-model-only; endpoint-and-credential-stay-global', condition: 'phase=evaluate-and-model-nonempty' });
field('structured', 'review-model', 'DSH 审核模型覆盖', 'model-reference', ['dshFallback.reviewModel'], {
  owner: 'src/tasks/dsh-fallback/policy.js',
  ids: ['dsh-fallback-risk-review'], phases: ['demand', 'artifact'], scopes: ['callSite', 'phase'], surface: 'EXISTING_UI', literal: '',
  refs: [ref('src/runtime/dsh-fallback.js', 'createDshFallback')], rule: 'nonempty-model-only; endpoint-and-credential-stay-global' });
field('structured', 'review-notes', 'DSH 审核要求', 'prompt-reference', ['dshFallback.reviewNotes'], {
  ids: ['dsh-fallback-risk-review'], phases: ['demand', 'artifact'], surface: 'EXISTING_UI', scopes: ['callSite', 'phase'],
  refs: [ref('src/tasks/dsh-fallback/service.js', 'DshFallbackService')], rule: 'notes-are-input-data-not-authority' });
field('structured', 'evaluation-notes', '人格评估偏好', 'prompt-reference', ['RoleProfile.personalityPolicy.evaluationNotes'], {
  ids: ['personality-phase-generation'], phases: ['evaluate'], surface: 'EXISTING_UI', scopes: ['phase'],
  owner: 'src/bot/roles/personality-policy.js', refs: [ref('src/bot/roles/personality-service.js', 'PersonalityService')],
  rule: 'evaluate-only-input-data-not-authority' });
field('structured', 'security-enforce', '二次安全审核处置开关', 'boolean', ['securityReview.enforce'], {
  ids: ['private-setting-security-review'], literal: false, surface: 'CONFIG_FILE', refs: [assembly, ref('src/bot/privacy/prompt-review.js', 'PrivatePromptReviewService')],
  rule: 'matched-text-only; enforcement-does-not-grant-tools-or-skip-normal-review; failure-preserves-normal-review' });
field('structured', 'greeting-policy', '触发回应的模式与模板来源', 'prompt-reference', ['responses'], {
  ids: ['greeting-generation'], surface: 'EXISTING_UI', refs: [assembly, ref('src/models/greeting.js', 'requestGreeting')],
  rule: 'fixed-mode-skips-model; template-is-input-data-not-system-authority', condition: 'non-fixed-mode-and-domain-delivery-qualification' });
for (const key of ['api.temperature', 'api.timeoutMs', 'api.thinkingEffort', 'api.fallbackModels'])
  field('structured', `ignored-${key.split('.').at(-1)}`, `不消费 ${key}`, 'source-reference', [key], {
    consumption: 'NOT_CONSUMED', refs: [structured], rule: 'saved-global-field-is-not-consumed-by-this-client', defaultKind: 'not-consumed' });

const DEDICATED_MODEL_DEFAULTS = Object.freeze({
  notification: 'deepseek-flash',
  'responses-search': 'deepseek-v4-flash'
});
for (const [id, consumer] of [['notification', notification], ['provider-test', providers], ['vision-probe', vision], ['responses-search', search]]) {
  const prefix = id === 'notification' ? 'taskBridge.notificationOrganizer' : id === 'responses-search' ? 'webSearch.deepseek' : null;
  for (const [key, type] of [['endpoint', 'endpoint-reference'], ['model', 'model-reference'], ['credential', 'credential-reference']]) {
    const suffix = { endpoint: 'baseUrl', model: 'model', credential: 'apiKey' }[key];
    const modelDefault = key === 'model' ? DEDICATED_MODEL_DEFAULTS[id] : undefined;
    field(id, key, { endpoint: '端点', model: '模型', credential: '凭据来源标签' }[key], type,
      prefix ? [`${prefix}.${suffix}`, ...(key === 'credential' ? ['env:DEEPSEEK_API_KEY'] : [])] : [`caller.${suffix}`, ...(id === 'provider-test' && key === 'credential' ? ['server-saved-exact-endpoint-binding'] : [])], {
        surface: prefix ? 'EXISTING_UI' : 'EXISTING_TEST_INPUT',
        scopes: prefix ? ['global'] : ['runtimeContext'],
        refs: [consumer, ...(id === 'notification' ? [organizer] : []), ...(id === 'provider-test' ? [ref('src/models/provider-test-binding.js', 'resolveProviderTestInput')] : [])],
        defaultKind: key === 'credential' ? 'reference-only' : prefix ? 'source-default' : 'caller-input',
        ...(modelDefault !== undefined ? { literal: modelDefault } : {}),
        defaultNote: key === 'credential' ? 'Labels only; no credential value or environment lookup.' : id === 'notification' ? 'baseUrl=https://api.deepseek.com; model=deepseek-flash'
          : id === 'responses-search' ? 'baseUrl=https://api.deepseek.com/responses; model=deepseek-v4-flash' : 'Explicit test/scan input.',
        wire: key === 'credential' ? 'authorization-header' : key === 'model' ? 'model' : 'request-url',
        rule: id === 'provider-test' ? 'explicit-key-or-exact-saved-provider/manual-endpoint-binding; no-unbound-global-key-fallback' : prefix ? 'dedicated-config; key-or-environment-reference' : 'provider-scan-input'
      });
  }
  field(id, 'protocol', '固定协议', 'enum', [], { fixed: true, literal: id === 'responses-search' ? 'responses' : 'chat-completions' });
  field(id, 'stream', '当前非流式', 'boolean', [], { fixed: true, literal: false, wire: 'stream' });
  if (id !== 'responses-search') field(id, 'output-limit', '固定输出上限', 'integer', [], {
    fixed: true, literal: id === 'notification' ? 4096 : id === 'provider-test' ? 16 : 24, wire: 'max_tokens' });
  field(id, 'timeout', '请求截止时间', 'duration-ms', prefix ? [`${prefix}.timeoutMs`] : [], {
    ...(prefix ? { surface: 'EXISTING_UI' } : id === 'vision-probe' ? { surface: 'CALLER_ARGUMENT_ONLY' } : { fixed: true }),
    literal: id === 'notification' ? 4000 : id === 'provider-test' ? 20000 : id === 'vision-probe' ? 25000 : 60000,
    refs: [consumer, ...(id === 'notification' ? [organizer] : [])], rule: id === 'notification' ? 'integer-clamp-250..10000; abort-and-promise-race'
      : id === 'responses-search' ? 'max(10000, Number(timeoutMs)||60000)' : 'dedicated-controller-or-timeout-signal'
  });
}
field('notification', 'instructions', '通知静态编辑偏好', 'prompt-reference', ['taskBridge.notificationOrganizer.instructions'], { surface: 'EXISTING_UI', refs: [organizer], rule: 'bounded-static-preference-only; fixed-protocol-and-safety-remain-authoritative' });
// 媒体总结：B 站字幕与 AVTool 转写各自一套端点/模型/凭据，互不共享回退池。
for (const [siteId, prefix, consumer, endpointLiteral] of [
  ['bilibili-subtitle-summary', 'tools.bilibili.summary', ref('src/capabilities/network/bilibili-summary.js', 'createSubtitleSummarizer'), 'https://api.deepseek.com'],
  ['avtool-transcript-summary', 'avtool.transcriptApi', ref('src/capabilities/avtool/transcript-api.js', 'pushTranscript'), '']
]) {
  field('media-summary', `${siteId}-endpoint`, '端点', 'endpoint-reference', [`${prefix}.baseUrl`], {
    ids: [siteId], surface: 'EXISTING_UI', refs: [consumer], literal: endpointLiteral,
    rule: 'dedicated-config; append-chat-completions', wire: 'request-url'
  });
  field('media-summary', `${siteId}-model`, '模型', 'model-reference', [`${prefix}.model`], {
    ids: [siteId], surface: 'EXISTING_UI', refs: [consumer], literal: '',
    rule: 'dedicated-config; no-fallback-pool', wire: 'model'
  });
  field('media-summary', `${siteId}-credential`, '凭据来源标签', 'credential-reference', [`${prefix}.apiKey`], {
    ids: [siteId], surface: 'EXISTING_UI', refs: [consumer], defaultKind: 'reference-only',
    defaultNote: 'Labels only; no credential value or environment lookup.', wire: 'authorization-header'
  });
}
field('notification', 'parameters', '通知固定参数', 'parameter-description', [], { fixed: true, literal: 'temperature=0; thinking.type=disabled; response_format.type=json_object; no tools', wire: 'dedicated-body' });
field('notification', 'editor-preferences', '通知选择与编辑偏好', 'parameter-description', ['taskBridge.notificationOrganizer'], {
  surface: 'EXISTING_UI', refs: [organizer, ref('src/tasks/notification-settings.js', 'validateNotificationSettings')],
  defaultNote: 'enabled=false; minResultChars=801; includeSummary/includeNextSteps/includeArtifacts=true; instructions empty uses default instructions.',
  rule: 'enabled-length-concurrency-gates; fixed-system-plus-instructions; presentation-selection-not-task-state' });
field('provider-test', 'input', '连通性测试输入', 'prompt-reference', [], { fixed: true, defaultKind: 'source-template', rule: 'fixed-pong-input; HTTP-success-not-capability-or-exact-pong-verification' });
field('vision-probe', 'input', '视觉探测输入', 'prompt-reference', [], { fixed: true, defaultKind: 'source-template', rule: 'fixed-tiny-image-and-question; probe-can-persist-verdict; never-run-for-preview' });
field('responses-search', 'input', '搜索输入', 'prompt-reference', [], { fixed: true, defaultKind: 'source-template', wire: 'input', rule: 'fixed-instructions-plus-query; final-text-not-structured-source-list' });
field('responses-search', 'tools', '原生搜索工具', 'enum', [], { fixed: true, literal: 'web_search', wire: 'tools[].type', rule: 'server-native-search-only; not-general-tool-loop' });
for (const id of ['chat', 'memory', 'structured', 'notification', 'provider-test', 'vision-probe', 'responses-search'])
  field(id, 'independent-binding', '未来独立 Provider 与模型绑定', 'binding-proposal', [], { candidate: true,
    scopes: ['purpose', 'callSite', 'phase'], rule: 'proposal-only; no-new-selection-or-write-rule',
    requirements: ['explicit-provider-endpoint-credential-binding', 'protocol-adapter', 'domain-validation', 'owner-authorization'] });

const structuredPolicies = {
  'growth-synthesis': [8000, 120000, 'promptOverrides.growth', 'full-sectioned-override'],
  'growth-report-generation': [8000, 60000, 'promptOverrides.growthReview', 'full-sectioned-override'],
  'observation-generation': [8000, 60000, 'observation.promptExtra', 'fixed-base-plus-bounded-extra'],
  'role-reflection-generation': [8000, 60000, 'promptOverrides.role', 'full-sectioned-override'],
  'prompt-sample-run': [1200, 60000, 'AUTOMATION_PROMPT_CATALOG.*', 'selected-full-sectioned-override'],
  'day-summary-generation': [8000, 90000, 'archive.daySummary', 'fixed-base-plus-bounded-extra'],
  'forward-summary': [1200, 90000, 'models/forward-summary.SYSTEM', 'fixed-template'],
  'subscription-analysis': [900, null, 'subscriptions/analysis.ANALYSIS_SYSTEM', 'fixed-template'],
  'personality-phase-generation': [null, 180000, 'PERSONALITY_PROMPTS[phase]', 'fixed-phase-template'],
  'privacy-persona-generation': [3000, 20000, 'models/privacy.reflectPrivatePersona', 'fixed-template'],
  'privacy-notes-generation': [6000, 20000, 'models/privacy.organizePersonalNotes', 'fixed-template'],
  'private-setting-review': [6000, null, 'promptOverrides.privatePromptReview', 'full-sectioned-override'],
  'private-setting-security-review': [600, null, 'promptOverrides.securityReview', 'nonempty-override-or-fixed-default'],
  'greeting-generation': [3000, 20000, 'models/greeting.requestGreeting', 'fixed-rules-owner-template-as-data'],
  'image-judge': [1000, 20000, 'IMAGE_JUDGE_QUESTION', 'fixed-template'],
  'dsh-fallback-risk-review': [4000, 90000, 'DSH_REVIEW_PROMPT', 'fixed-rules-owner-notes-as-data']
};
const TIMEOUT_POLICY_BY_CLIENT = Object.freeze({
  chat: Object.freeze({ mode: 'floor', minMs: 5000, defaultFromField: 'chat.timeout' }),
  memory: Object.freeze({ mode: 'floor', minMs: 5000, defaultFromField: 'memory.timeout' }),
  notification: Object.freeze({ mode: 'integer-clamp', minMs: 250, maxMs: 10000, defaultMs: 4000 }),
  'responses-search': Object.freeze({ mode: 'floor', minMs: 10000, defaultMs: 60000 })
});
const callSitePolicies = sites.map(s => {
  const profile = profiles.find(p => p.callSiteIds.includes(s.callSiteId));
  const policy = structuredPolicies[s.callSiteId];
  return {
    callSiteId: s.callSiteId, clientId: profile.clientId, taskTypeIds: s.taskTypeIds, purposeIds: s.purposeIds,
    fieldIds: fields.filter(f => f.supportedCallSiteIds.includes(s.callSiteId)).map(f => f.fieldId),
    sourceRefs: [ref(s.module, s.symbol), assembly, ...s.validatorRefs],
    branches: s.callSiteId === 'personality-phase-generation' ? ['digest', 'plan', 'evaluate', 'observe']
      : s.callSiteId === 'memory-completion' ? ['follow-chat', 'dedicated-provider']
      : s.callSiteId === 'dsh-fallback-risk-review' ? ['demand', 'artifact']
      : s.callSiteId === 'chat-agent-completion' ? ['main', 'retry', 'fallback', 'parameter-degrade'] : ['original-domain-trigger'],
    parameters: policy ? { outputLimit: policy[0], outputLimitByPhase: s.callSiteId === 'personality-phase-generation' ? { digest: 16000, plan: 12000, evaluate: 12000, observe: 16000 } : {},
      deadlineMs: policy[1], deadlineStatus: policy[1] === null ? 'NOT_SUPPLIED' : 'DOMAIN_TIMER',
      promptSource: policy[2], promptRule: policy[3], signalRule: 'helper-forwards-domain-signal; ignores-api.timeoutMs',
      timeoutPolicy: TIMEOUT_POLICY_BY_CLIENT[profile.clientId] ?? null }
      : { resolution: 'client-fields-and-original-consumer', currentValue: 'NOT_EVALUATED', timeoutPolicy: TIMEOUT_POLICY_BY_CLIENT[profile.clientId] ?? null },
    domainValidationRefs: s.validatorRefs,
    safetyBoundary: 'original-authorization-source-revocation-and-commit-checks; no-new-authorization-from-this-contract',
    currentModelVerification: 'NOT_RUN'
  };
});
const constraints = [
  { constraintId: 'implementation-constants', kind: 'IMPLEMENTATION_LIMIT', ordinaryOverride: 'NOT_IMPLEMENTED', futureChange: 'ADAPTER_AND_DOMAIN_REVIEW',
    notes: ['non-streaming', 'fixed-temperature-and-token-budgets', 'protocol-and-format-shape', 'not-a-permanent-owner-ban'], sourceRefs: [structured, llm, notification, providers, vision, search] },
  { constraintId: 'consumer-correctness', kind: 'DOMAIN_INVARIANT', ordinaryOverride: 'MUST_PRESERVE', futureChange: 'REQUIRES_DOMAIN_CONTRACT_CHANGE',
    notes: ['JSON-parse-and-finish-reason', 'no-unexpected-tool-calls', 'bounded-output-and-truncation', 'evidence-reference-and-version-validation', 'transaction-checks', 'failure-does-not-imply-success'],
    sourceRefs: [structured, organizer, ...new Set(sites.flatMap(s => s.validatorRefs))] },
  { constraintId: 'authorization-boundaries', kind: 'SAFETY_BOUNDARY', ordinaryOverride: 'FORBIDDEN', futureChange: 'OUTSIDE_ORDINARY_MODEL_CONFIG',
    notes: ['identity-and-source-authorization', 'source-revocation', 'no-tool-or-controller-permission-from-prompt', 'approval-and-publication-remain-domain-owned'],
    sourceRefs: [ref('src/bot/chat/context-builder.js', 'buildAgentContext'), ref('src/bot/privacy/prompt-review.js', 'PrivatePromptReviewService'), ref('src/tasks/dsh-fallback/service.js', 'DshFallbackService')] }
];
function risk(riskId, severity, clientIds, note, sourceRefs, extra = {}) {
  return { riskId, severity, clientIds, note, sourceRefs, evidenceStatus: 'STATIC_SOURCE_CONFIRMED', runtimeVerification: 'NOT_RUN', ...extra };
}
const risks = [
  risk('deepseek-effort-mapping', 'P2', ['chat', 'memory'], 'DeepSeek adapter toggles thinking only; saved effort is not sent as reasoning_effort.', [thinking]),
  risk('responses-alias-search-conflict', 'P2', ['responses-search'], 'Legacy Flash default conflicts with the existing documentation snapshot Pro-only search declaration; no live failure inferred.', [search, ref('src/models/deepseek-model-review.js', 'risks')]),
  risk('json-object-not-schema', 'P2', ['structured', 'notification'], 'json_object and domain validation are not json_schema support.', [structured, notification]),
  risk('non-streaming-clients', 'P2', profiles.map(p => p.clientId), 'No general stream parser or configurable protocol switch.', [llm, structured, search]),
  risk('opaque-skill-transforms', 'P2', ['chat', 'memory'], 'Transforms may change body; pool selection is stateful; supplied skillContext may retain original model/provider.', [llm]),
  risk('fallback-inheritance', 'P2', ['chat'], 'Fallback inherits primary parameters; next candidate is tried after nonretryable 4xx too.', [ref('src/models/llm.js', 'chatCompletionWithRetry')]),
  risk('degrade-temperature', 'P2', ['chat', 'memory'], '400/422 parameter degrade may remove thinking fields and restore temperature.', [llm, ref('src/models/llm.js', 'withoutRejectedParams')]),
  risk('ui-zero-temperature', 'P3', ['chat'], 'Retired legacy settings save converted numeric zero to 0.8. The Vue settings store now preserves finite numeric zero; remaining risk is only historical evidence.', [ref('src/models/model-config-catalog.js', 'uiZeroTemperature')]),
  risk('binding-inconsistency', 'P2', ['chat', 'memory', 'structured'], 'Provider identity, endpoint and key are separate; model-only domain overrides do not rebind provider; fallback empty-key precedence differs.', [modelKey, ref('src/models/llm.js', 'resolveProviderEndpoint'), assembly]),
  risk('private-review-no-signal', 'P2', ['structured'], 'Runtime supplies no signal for normal/private security review; structured client does not implement api.timeoutMs.', [assembly, structured]),
  risk('provider-test-cross-endpoint-credential', 'P1', ['provider-test'],
    'Original cross-endpoint global-key fallback path is retired at HTTP: POST /api/providers/test-chat is blocked fail-closed with 423 before route dispatch, and the legacy route/handler was removed. Explicit supplied keys remain caller-directed for direct module consumers; unchanged transport behavior is outside this initial-target fix.',
    [ref('logical:private-channels/http-provider-console-policy', 'providerConsoleOperationBlocked'), ref('src/models/provider-test-binding.js', 'resolveProviderTestInput'), ref('src/models/providers.js', 'normalizeBaseUrl'), providers], {
      securityBoundary: true,
      originalConditions: ['request-passes-existing-general-http-auth-and-source-checks', 'submitted-apiKey-missing-empty-whitespace-or-mask',
        'global-resolver-returns-nonempty-key', 'submitted-baseUrl-normalizes-to-different-endpoint', 'model-nonempty', 'transport-can-reach-endpoint'],
      path: ['retired route POST /api/providers/test-chat -> 423 PROVIDER_SECURITY_REVIEW_REQUIRED (providerConsoleOperationBlocked before dispatch)',
        'direct module callers retain explicit-key behavior'],
      minimalRemediation: ['reject-global-key-fallback-for-unbound-submitted-endpoint', 'require-explicit-key-or-server-resolved-trusted-provider-binding',
        'validate-origin-binding-and-redirect-policy-before-credential-send', 'add-fake-transport-tests-without-real-key-or-network'],
      exploitationObserved: 'UNKNOWN', remediationImplemented: 'ROUTE_RETIRED_AND_423_GATE_IMPLEMENTED',
      currentRiskState: 'MITIGATED_BY_RETIREMENT_AND_423_GATE', residualScope: ['explicit-key-user-directed-request', 'existing-client-redirect-and-response-handling', 'other-management-endpoints-not-audited-here']
    })
];
const deepseek = getDeepSeekCatalog();
const catalog = {
  schemaVersion: 1, identityScope: 'static-model-configuration-description', managementMode: 'read-only',
  writeAuthority: 'NOT_GRANTED', valueResolution: 'NOT_IMPLEMENTED',
  scopes: [
    { scope: 'global', status: 'EXISTING_CLIENT_SPECIFIC', rule: 'saved-config-defaults; no-universal-precedence' },
    { scope: 'purpose', status: 'NOT_IMPLEMENTED', rule: 'no-generic-purpose-parameter-override' },
    { scope: 'callSite', status: 'EXISTING_DOMAIN_SPECIFIC_ONLY', rule: 'memory-and-domain-prompt/review-settings; no-generic-callSite-write' },
    { scope: 'phase', status: 'EXISTING_DOMAIN_SPECIFIC_ONLY', rule: 'personality-evaluate-model; fixed-phase-templates-and-output-limits' },
    { scope: 'runtimeContext', status: 'EXISTING_CLIENT_SPECIFIC', rule: 'modalities-hooks-signals-actual-context; not-owner-write-layer' },
    { scope: 'domainConstraint', status: 'EXISTING_DOMAIN_SPECIFIC_ONLY', rule: 'separate-implementation-limits-domain-invariants-safety-boundaries' }
  ],
  previewLevels: {
    DECLARED: 'source-descriptions-only-no-current-saved-values', RESOLVED: 'NOT_IMPLEMENTED',
    CONDITIONAL: 'dependency-description-not-a-computed-value', PREPARED: 'NOT_IMPLEMENTED'
  },
  clients: profiles, fields, callSitePolicies, constraints, risks,
  compatibilityBasis: { source: 'src/models/deepseek-capabilities.js', schemaVersion: deepseek.schemaVersion, verifiedOn: deepseek.verifiedOn,
    scope: 'existing-documentation-snapshot-not-refreshed', sourceRefs: [ref('src/models/deepseek-capabilities.js', 'getDeepSeekCatalog')],
    modelVerification: 'NOT_RUN', combinationValidation: 'NOT_IMPLEMENTED' },
  limitations: ['not-a-config-schema-enforcer-or-write-policy', 'no-runtime-config-or-credential-values', 'no-effective-or-wire-resolution',
    'no-execution-of-source-references-pool-or-skills', 'no-current-owner-authorization-evaluation', 'no-permanent-ban-from-hardcoded-constants']
};

export function validateModelConfigCatalog(value) {
  const fail = () => { throw Error('invalid-model-config-catalog'); };
  const unique = list => Array.isArray(list) && new Set(list).size === list.length;
  const refs = list => Array.isArray(list) && list.length && list.every(r => /^(?:(?:src|ui)\/[\w/.-]+\.(js|mjs)|logical:[\w./-]+)#[\w.#]+$/.test(r));
  if (value?.schemaVersion !== 1 || value.managementMode !== 'read-only' || value.writeAuthority !== 'NOT_GRANTED'
    || value.valueResolution !== 'NOT_IMPLEMENTED' || value.previewLevels?.PREPARED !== 'NOT_IMPLEMENTED' || value.previewLevels?.RESOLVED !== 'NOT_IMPLEMENTED') fail();
  for (const [rows, key] of [[value.clients, 'clientId'], [value.fields, 'fieldId'], [value.callSitePolicies, 'callSiteId'], [value.risks, 'riskId'], [value.constraints, 'constraintId']])
    if (!Array.isArray(rows) || !rows.length || !unique(rows.map(r => r[key]))) fail();
  const clients = new Map(value.clients.map(p => [p.clientId, p]));
  if (clients.size !== profiles.length || value.callSitePolicies.length !== sites.length) fail();
  if (!unique(value.scopes.map(s => s.scope))) fail();
  for (const s of sites) if (value.clients.filter(p => p.callSiteIds.includes(s.callSiteId)).length !== 1) fail();
  for (const c of value.constraints) if (!refs(c.sourceRefs) || !['IMPLEMENTATION_LIMIT', 'DOMAIN_INVARIANT', 'SAFETY_BOUNDARY'].includes(c.kind)
    || (c.kind === 'SAFETY_BOUNDARY' && c.ordinaryOverride !== 'FORBIDDEN')) fail();
  const fieldsById = new Map(value.fields.map(f => [f.fieldId, f]));
  for (const p of value.clients) {
    if (!refs(p.sourceRefs) || !unique(p.callSiteIds) || !p.callSiteIds.length || p.binding?.independentBindingProposal.status !== 'PROPOSED'
      || p.binding.independentBindingProposal.implemented !== 'NOT_IMPLEMENTED') fail();
    for (const id of p.callSiteIds) if (!sites.some(s => s.callSiteId === id && s.client === p.catalogClient)) fail();
  }
  for (const f of value.fields) {
    const p = clients.get(f.clientId);
    if (!p || !/^[a-z][a-z0-9.-]+$/.test(f.fieldId) || !refs(f.sourceRefs) || !refs(f.consumerRefs) || !refs(f.defaultSource?.sourceRefs)
      || !unique(f.supportedCallSiteIds) || !f.supportedCallSiteIds.length || f.supportedCallSiteIds.some(id => !p.callSiteIds.includes(id))
      || JSON.stringify(f.supportedTaskTypeIds) !== JSON.stringify(taskIds(f.supportedCallSiteIds, f.applicability?.phases))) fail();
    if (f.valueSchema?.type !== f.valueType || f.valueSchema.validationMode !== 'DESCRIPTION_ONLY'
      || !['IMPLEMENTED', 'NOT_IMPLEMENTED', 'UNKNOWN'].includes(f.adapterSupport?.implementation)
      || !['CONSUMED', 'CONDITIONAL', 'NOT_CONSUMED', 'UNKNOWN'].includes(f.adapterSupport?.callSiteConsumption)
      || !['AVAILABLE', 'NOT_CONFIGURABLE', 'UNKNOWN'].includes(f.currentConfigurable?.status)
      || f.currentConfigurable.writeAuthority !== 'NOT_GRANTED' || f.compatibility?.currentModelVerification !== 'NOT_RUN'
      || f.compatibility.parameterCombinationVerification !== 'NOT_EVALUATED' || f.preview?.currentValue !== 'NOT_EVALUATED'
      || f.preview.resolvedImplementation !== 'NOT_IMPLEMENTED' || f.preview.preparedImplementation !== 'NOT_IMPLEMENTED'
      || f.futureChange?.permanentlyForbidden !== false) fail();
    if ((f.fixedConstraints.includes('implementation-constants') || f.evidenceStatus === 'PROPOSED' || f.adapterSupport.callSiteConsumption === 'NOT_CONSUMED')
      && f.currentConfigurable.status !== 'NOT_CONFIGURABLE') fail();
    if (f.valueType === 'credential-reference' && (Object.hasOwn(f.defaultSource, 'literal') || f.defaultSource.kind !== 'reference-only')) fail();
    if (f.evidenceStatus === 'PROPOSED' && f.adapterSupport.implementation !== 'NOT_IMPLEMENTED') fail();
    if (!f.overrideScopes.every(s => value.scopes.some(v => v.scope === s)) || f.fixedConstraints.some(id => !value.constraints.some(c => c.constraintId === id))) fail();
  }
  for (const s of value.callSitePolicies) {
    const original = sites.find(site => site.callSiteId === s.callSiteId);
    if (!original || !clients.get(s.clientId)?.callSiteIds.includes(s.callSiteId) || !refs(s.sourceRefs) || !refs(s.domainValidationRefs)
      || JSON.stringify(s.taskTypeIds) !== JSON.stringify(original.taskTypeIds) || JSON.stringify(s.purposeIds) !== JSON.stringify(original.purposeIds) || !unique(s.fieldIds) || !s.fieldIds.length
      || s.fieldIds.some(id => !fieldsById.get(id)?.supportedCallSiteIds.includes(s.callSiteId))) fail();
    const expected = value.fields.filter(f => f.supportedCallSiteIds.includes(s.callSiteId)).map(f => f.fieldId);
    if (JSON.stringify(s.fieldIds) !== JSON.stringify(expected)) fail();
  }
  for (const r of value.risks) if (!refs(r.sourceRefs) || r.clientIds.some(id => !clients.has(id)) || r.runtimeVerification !== 'NOT_RUN') fail();
  return true;
}
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
validateModelConfigCatalog(catalog);
export const MODEL_CONFIG_CATALOG = freeze(catalog);
export const getModelConfigCatalog = () => structuredClone(MODEL_CONFIG_CATALOG);
export function getCallSiteConfigDescription(callSiteId) {
  const policy = MODEL_CONFIG_CATALOG.callSitePolicies.find(s => s.callSiteId === callSiteId);
  if (!policy) return null;
  return structuredClone({ schemaVersion: 1, policy, client: MODEL_CONFIG_CATALOG.clients.find(p => p.clientId === policy.clientId),
    fields: MODEL_CONFIG_CATALOG.fields.filter(f => policy.fieldIds.includes(f.fieldId)), constraints: MODEL_CONFIG_CATALOG.constraints,
    risks: MODEL_CONFIG_CATALOG.risks.filter(r => r.clientIds.includes(policy.clientId)), previewLevels: MODEL_CONFIG_CATALOG.previewLevels });
}
