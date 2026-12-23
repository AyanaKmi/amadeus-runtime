// Static source descriptions only. No execution/configuration/domain imports.
// Contract: docs/design/model-execution.md
import { MODEL_PURPOSES } from './model-purposes.js';

const ref = (path, symbol) => `${path}#${symbol}`;
const app = ref('src/runtime/app.js', 'createApp');
const structured = ref('src/models/structured-json.js', 'requestStructuredJson');
const llm = ref('src/models/llm.js', 'chatCompletion');
const background = ref('src/observability/background-model.js', 'createBackgroundModelObservation');

// IDs are introduced by this catalog, not recovered runtime identities. Symbols,
// rather than line numbers, survive ordinary source edits. Task edges name only
// the phases/purposes actually used by that task, not every purpose of a site.
const task = (taskTypeId, name, domain, description, purposeIds, callSiteIds, triggerRefs, consumerRefs) => ({
  taskTypeId, name, domain, description, purposeIds, callSiteIds, triggerRefs, consumerRefs,
  sourceRefs: [...new Set([...triggerRefs, ...consumerRefs])], evidenceStatus: 'confirmed'
});
const orchestrator = symbol => ref('src/bot/chat/orchestrator.js', `Orchestrator.${symbol}`);
const personality = symbol => ref('src/bot/roles/personality-service.js', `PersonalityService.${symbol}`);
const fallback = symbol => ref('src/tasks/dsh-fallback/service.js', `DshFallbackService.${symbol}`);
const privacyControl = ref('logical:private-channels/qq-privacy-control', 'createPrivacyControl');
const privateReview = ref('src/bot/privacy/prompt-review.js', 'PrivatePromptReviewService.submit');
const tasks = [
  task('chat-conversation', '聊天及工具回合', 'chat', '普通消息、主动唤醒与后续工具回合共用聊天循环；一次任务可产生多个逻辑调用。',
    ['chat'], ['chat-agent-completion'], [orchestrator('wake')], [ref('src/bot/chat/agent-runner.js', 'runAgent')]),
  task('memory-consolidate', '整理已有印象', 'memory', '合并、改写和删除已有成员印象。',
    ['memory-consolidation'], ['memory-completion'], [orchestrator('consolidateMemoryForChat')], [orchestrator('#consolidateOneMember')]),
  task('memory-discover', '新建成员印象', 'memory', '以新建模式从成员近期发言提炼印象，与整理共用请求函数。',
    ['memory-consolidation'], ['memory-completion'], [orchestrator('consolidateMemoryForChat')], [orchestrator('#consolidateOneMember')]),
  task('growth-analyze', '成长材料分析', 'growth', '分析获准材料并生成候选认识。', ['growth'], ['growth-synthesis'],
    [ref('src/bot/growth/service.js', 'GrowthService.runJob')], [ref('src/bot/growth/service.js', 'GrowthService.runJob')]),
  task('growth-report', '成长报告与反思', 'review', '按证据窗口生成领域报告。', ['review'], ['growth-report-generation'],
    [ref('src/bot/review/service.js', 'GrowthReviewService.process')], [ref('src/bot/review/repository.js', 'GrowthReviewRepository')]),
  task('observation-analysis', '观察任务与讨论', 'observation', '基于冻结证据、目标及讨论历史生成观察结果。', ['observation'], ['observation-generation'],
    [ref('src/bot/observation/service.js', 'ObservationService.process')], [ref('src/bot/observation/service.js', 'ObservationService.process')]),
  task('role-reflection', '角色表达反思', 'roles', '生成受领域校验约束的角色提案。', ['role'], ['role-reflection-generation'],
    [ref('src/bot/roles/service.js', 'RoleService.process')], [ref('src/bot/roles/service.js', 'RoleService.process')]),
  task('prompt-sample-run', '外部调用 Prompt 样例试跑', 'prompts', 'Owner 显式触发，用固定合成样例与已保存 Prompt 真跑一次；不批量、不写领域状态。',
    ['prompt-replay'], ['prompt-sample-run'],
    [ref('logical:private-channels/http-automation-prompt-routes', 'createAutomationPromptRoutes')],
    [ref('src/models/prompt-sample-run.js', 'runPromptSample')]),
  task('personality-research', '人格研究', 'personality', 'digest/plan/evaluate 按条件执行；提交候选或重新评估可跳过部分阶段。',
    ['personality-digest', 'personality-plan', 'personality-evaluate'], ['personality-phase-generation'], [personality('process')], [personality('process')]),
  task('personality-followup', '人格后续观察', 'personality', '对后续行为证据执行 observe，不等同于最初研究批次。',
    ['personality-observe'], ['personality-phase-generation'], [personality('observe')], [personality('observe')]),
  task('privacy-persona-reflection', '个人交流表达调整', 'privacy', '按本人设置调整受限 persona patch。', ['privacy-persona'], ['privacy-persona-generation'],
    [privacyControl], [ref('src/bot/privacy/service.js', 'PrivacyService.observe')]),
  task('privacy-personal-notes', '个人近况整理', 'privacy', '按获准来源整理本人近况。', ['privacy-notes'], ['privacy-notes-generation'],
    [privacyControl], [ref('src/bot/privacy/service.js', 'PrivacyService.organize')]),
  task('privacy-group-notes', '群聊近况收录', 'privacy', '群信息收录与个人近况共用模型端口，授权与消费者分别检查。', ['privacy-notes'], ['privacy-notes-generation'],
    [privacyControl], [ref('src/bot/privacy/service.js', 'PrivacyService.captureGroupInfo')]),
  task('chat-day-summary', '聊天日摘要', 'archive', '按需把某天聊天整理为派生摘要；不复制原文、不改存档。', ['day-summary'], ['day-summary-generation'],
    [ref('src/bot/archive/day-digest.js', 'DayDigestService.summary')], [ref('src/bot/archive/day-digest.js', 'DayDigestService.summary')]),
  task('private-setting-admission', '私人设定准入审核', 'profile', '先常规审核；本地词表命中才追加独立安全审核，不保证每次调用两个模型。',
    ['private-prompt-review', 'security-review'], ['private-setting-review', 'private-setting-security-review'], [privateReview], [privateReview]),
  task('first-message-greeting', '首次发言与连续复读触发回应', 'chat', 'polish/judge 模式生成回应建议；fixed 模式不调用模型。', ['greeting'], ['greeting-generation'],
    [ref('src/bot/chat/triggers/service.js', 'ResponseService.deliver')], [ref('src/bot/chat/triggers/service.js', 'ResponseService.deliver')]),
  task('dsh-demand-risk-review', '代办需求风险审核', 'delegation', '仅生成代办执行前审核；不覆盖普通 Controller 任务。', ['dsh-review'], ['dsh-fallback-risk-review'],
    [fallback('reviewRequest')], [fallback('reviewRequest')]),
  task('dsh-artifact-risk-review', '代办产物风险复核', 'delegation', '生成后、交付前复核文件内容，与需求审核共用函数。', ['dsh-review'], ['dsh-fallback-risk-review'],
    [fallback('generate')], [fallback('generate')]),
  task('task-notification-organize', '任务通知整理', 'notifications', '只整理外部任务终态结果，不改变状态、审批或收件人。', ['notification-summary'], ['notification-summary-generation'],
    [ref('src/tasks/task-bridge.js', 'TaskBridge')], [ref('src/tasks/notification-organizer.js', 'createNotificationOrganizer')]),
  task('bilibili-subtitle-summary', 'B 站字幕总结', 'media', '按字幕分块概括并合并概览；结果是派生摘要，不改变字幕原文与引用。',
    ['bilibili-subtitle-summary'], ['bilibili-subtitle-summary'],
    [ref('src/capabilities/network/bilibili-research.js', 'createBilibiliReader')], [ref('src/capabilities/network/bilibili-research.js', 'createBilibiliReader')]),
  task('avtool-transcript-summary', 'AVTool 转写总结', 'media', '把机器转写文本分块送到外部端点并回传摘要；不落新证据、不改转写原文。',
    ['avtool-transcript-summary'], ['avtool-transcript-summary'],
    [ref('src/capabilities/avtool/jobs.js', 'AvtoolJobs.pushTranscript')], [ref('src/capabilities/avtool/jobs.js', 'AvtoolJobs.pushTranscript')]),
  task('diagnostic-chat-connectivity', '聊天模型连通性测试', 'diagnostics', '管理请求触发固定文本测试，使用当前聊天客户端。', ['model-test-chat'], ['chat-connectivity-test'],
    [ref('logical:private-channels/http-routes', 'createRoutes')], [ref('logical:private-channels/http-routes', 'createRoutes')]),
  task('diagnostic-provider-connectivity', '提供商模型连通性测试', 'diagnostics', '对明确提交或解析的端点执行最小聊天测试。', ['model-test-provider'], ['provider-connectivity-test'],
    [ref('logical:private-channels/http-routes', 'createRoutes')], [ref('src/models/providers.js', 'testModelChat')]),
  task('diagnostic-vision-probe', '模型视觉探测', 'diagnostics', '一次扫描可对多个模型分别产生调用；接受图片不证明理解质量。', ['vision-probe'], ['vision-capability-probe'],
    [ref('src/models/vision-scan.js', 'scanModelsVision')], [ref('src/models/vision-scan.js', 'scanModelsVision')]),
  task('native-search-answer', '原生搜索回答', 'search', '聊天 web_search 选择 DeepSeek 时发起嵌套模型请求；其他 HTTP 搜索不据此算作模型调用。', ['deepseek-search'], ['deepseek-native-search'],
    [ref('src/bot/chat/tools.js', 'registerBuiltinTools')], [ref('src/capabilities/network/web-search.js', 'webSearch')]),
  task('forward-summary', '合并转发摘要', 'chat', '把已保存的合并转发节点整理为派生摘要；模型只产出候选，本地逐字校验后才保存。',
    ['forward-summary'], ['forward-summary'], [ref('src/bot/chat/forward-summary-service.js', 'ForwardSummaryService.tick')],
    [ref('src/bot/chat/forward-summary-service.js', 'ForwardSummaryService')]),
  task('subscription-analysis', '订阅事件筛选', 'subscriptions', '对已入库的外部订阅事件生成摘要与保留判定；规则决定变化，模型只决定是否值得看。',
    ['subscription-analysis'], ['subscription-analysis'], [ref('src/subscriptions/analysis.js', 'createAnalysisConsumer')],
    [ref('src/subscriptions/index.js', 'createSubscriptionModule')]),
  task('first-image-judgement', '首条图片游戏画面判断', 'chat', '首次发言规则开启 imageJudge 时判断一张图是否为强游戏画面；失败静默回退。',
    ['image-judge'], ['image-judge'], [ref('src/bot/chat/triggers/service.js', 'ResponseService.deliver')],
    [ref('src/bot/chat/triggers/image-judgement.js', 'createFirstImageJudge')]),
  task('chat-vision-execution', '聊天看图执行', 'chat', '视觉闸门开启时把消息图交给视觉执行器直接产出结论；失败回退旧图片路径。',
    ['chat'], ['vision-execution'], [ref('src/bot/chat/tools.js', 'runChatVisionExecution')],
    [ref('src/bot/chat/vision-execution-bridge.js', 'runChatVisionExecution')]),
  task('expression-pilot-trial', '表达风格试行（受限成员）', 'chat', '试点成员按版本化表达设置走受控聊天调用；不改变默认聊天路径。',
    ['chat'], ['expression-pilot'], [ref('src/bot/chat/message-ingress.js', 'expressionPilot')],
    [ref('src/runtime/expression-pilot.js', 'createExpressionPilot')])
];

// Batch 2 已迁移到 ModelTask/Gateway 的五个调用点会在运行时写 model.request.bound；
// 其余站点仍只有静态描述，不能声称运行时已绑定。
const RUNTIME_BOUND_SITES = new Set(['growth-synthesis', 'growth-report-generation', 'observation-generation', 'role-reflection-generation', 'prompt-sample-run', 'personality-phase-generation']);

const site = (callSiteId, purposeIds, module, symbol, client, inputSourceRefs, promptRefs, configSourceRefs,
  outputContractRefs, validatorRefs, consumerRefs, fixedConstraints) => {
  const descriptors = purposeIds.map(id => MODEL_PURPOSES.find(p => p.purposeId === id));
  return {
    callSiteId, taskTypeIds: tasks.filter(t => t.callSiteIds.includes(callSiteId)).map(t => t.taskTypeId), purposeIds,
    module, symbol, client,
    transport: client === 'responses-search' ? 'responses' : 'chat-completions',
    inputSourceRefs, promptRefs, configSourceRefs, outputContractRefs, validatorRefs, consumerRefs,
    sourceRefs: [...new Set([ref(module, symbol), app, ...inputSourceRefs, ...promptRefs, ...outputContractRefs, ...validatorRefs, ...consumerRefs])],
    observationSupport: {
      coverage: descriptors.every(p => p?.observation.coverage === 'adapted') ? 'adapted' : 'unknown',
      runtimeRoot: descriptors[0]?.observation.runtimeRoot || 'unknown', requiresScope: true,
      runtimeCallSiteId: RUNTIME_BOUND_SITES.has(callSiteId) ? callSiteId : 'not-implemented',
      runtimeVerification: RUNTIME_BOUND_SITES.has(callSiteId) ? 'bound-event' : 'not-run',
      currentEnablement: 'unknown', recordCompleteness: 'unknown',
      sourceRefs: [ref('src/observability/model-request.js', 'observeModelCall'), background, app],
      limitations: ['optional-scope-and-sink', 'bounded-retention-and-capacity', 'returned-is-not-domain-success',
        ...(RUNTIME_BOUND_SITES.has(callSiteId) ? [] : ['static-identities-not-written-to-runtime-events']),
        ...(client === 'chat-completions' ? [] : ['attempt-finishes-at-response-headers']),
        ...(purposeIds.includes('deepseek-search') ? ['inherits-parent-scope-no-independent-root'] : ['domain-read-qualification-required'])]
    },
    fixedConstraints, evidenceStatus: 'confirmed',
    unknownFields: ['current-provider-and-model', 'effective-configuration', 'wire-parameters', 'live-model-compatibility']
  };
};
const model = (file, symbol) => ref(`src/models/${file}.js`, symbol);
const domain = (path, symbol) => ref(`src/bot/${path}.js`, symbol);
const jsonSite = (id, purposes, file, symbol, inputs, prompts, configs, validators, consumers, constraints = []) =>
  site(id, purposes, `src/models/${file}.js`, symbol, 'structured-json', inputs, prompts, configs,
    [structured, model(file, symbol)], validators, consumers,
    ['single-attempt', 'no-tools', 'non-streaming', 'temperature-fixed-zero', 'json-object-not-json-schema', 'domain-validation-required', ...constraints]);
const sites = [
  site('chat-agent-completion', ['chat'], 'src/bot/chat/agent-runner.js', 'runAgent', 'chat-completions',
    [domain('chat/context-builder', 'buildAgentContext')], [domain('chat/prompt', 'buildSystemPromptLayers'), domain('chat/prompt', 'buildUserPromptLayers')],
    ['api', 'api.fallbackModels', 'api.visionModel', 'api.videoModel', 'llm.endpoint-pick', 'Skill.requestTransforms'],
    [llm], [domain('chat/agent-runner', 'parseInlineToolCalls')], [domain('chat/agent-runner', 'runAgent')],
    ['non-streaming', 'existing-retry-fallback-and-parameter-degrade', 'privacy-before-each-post', 'per-run-tool-allowlist']),
  site('memory-completion', ['memory-consolidation'], 'src/bot/chat/orchestrator.js', 'Orchestrator.#requestMemory', 'chat-completions',
    [orchestrator('#consolidateOneMember')], [orchestrator('#buildConsolidatePrompt'), orchestrator('#buildNewImpressionPrompt')],
    ['memory.useChatModel', 'memory.provider', 'memory.model', 'api', 'providers', 'dshProviderKeys'],
    [llm], [orchestrator('#consolidateOneMember')], [orchestrator('#consolidateOneMember')],
    ['non-streaming', 'temperature-fixed-0.2', 'no-added-outer-retry', 'domain-member-authorization', 'preserve-old-memory-on-invalid-result']),
  jsonSite('growth-synthesis', ['growth'], 'growth-synthesis', 'buildGrowthSynthesisInput', [domain('growth/service', 'GrowthService.runJob')],
    [model('prompt-catalog', 'defaultSectionedPrompt')], ['api', 'promptOverrides.growth', 'automationContextSources.growth'],
    [domain('growth/synthesis', 'validateSynthesis')], [domain('growth/service', 'GrowthService.runJob')], ['max-tokens-8000', 'domain-budget-and-source-revalidation']),
  jsonSite('growth-report-generation', ['review'], 'growth-review', 'buildGrowthReviewInput', [domain('review/service', 'GrowthReviewService.process')],
    [model('prompt-catalog', 'defaultSectionedPrompt')], ['api', 'promptOverrides.growthReview', 'automationContextSources.growthReview'],
    [domain('review/evidence', 'validateReport')], [domain('review/service', 'GrowthReviewService.process')], ['max-tokens-8000', 'domain-evidence-manifest']),
  jsonSite('observation-generation', ['observation'], 'observation', 'buildObservationInput', [domain('observation/service', 'ObservationService.process')],
    [model('prompt-catalog', 'OBSERVATION_PROMPT')], ['api', 'observation.promptExtra'], [domain('observation/evidence', 'validateObservation')],
    [domain('observation/service', 'ObservationService.process')], ['max-tokens-8000', 'domain-evidence-manifest']),
  jsonSite('role-reflection-generation', ['role'], 'role-reflection', 'buildRoleReflectionInput', [domain('roles/service', 'RoleService.process')],
    [model('prompt-catalog', 'defaultSectionedPrompt')], ['api', 'promptOverrides.role', 'automationContextSources.role'],
    [domain('roles/repository', 'RoleRepository')], [domain('roles/service', 'RoleService.process')], ['max-tokens-8000', 'domain-role-and-source-version-checks']),
  jsonSite('prompt-sample-run', ['prompt-replay'], 'prompt-sample-run', 'runPromptSample',
    [ref('src/models/prompt-fixtures.js', 'buildPromptFixture')],
    [model('prompt-catalog', 'defaultSectionedPrompt'), ref('src/models/prompt-fixtures.js', 'buildPromptFixture')],
    ['api', 'promptOverrides.growth', 'promptOverrides.growthReview', 'promptOverrides.role', 'promptOverrides.privatePromptReview', 'observation.promptExtra'],
    [model('prompt-sample-run', 'validateSampleOutput')], [ref('src/models/prompt-sample-run.js', 'runPromptSample')],
    ['owner-explicit-trigger', 'single-call', 'max-tokens-1200', 'synthetic-input-only', 'no-domain-write']),
  jsonSite('personality-phase-generation', ['personality-digest', 'personality-plan', 'personality-evaluate', 'personality-observe'],
    'personality-research', 'buildPersonalityPrompt', [personality('call'), personality('process'), personality('observe')],
    [model('personality-research', 'PERSONALITY_PROMPTS'), model('personality-research', 'PERSONALITY_PROMPT_VERSION')],
    ['api', 'RoleProfile.personalityPolicy.evaluationModel'],
    [domain('roles/personality-policy', 'validateDigest'), domain('roles/personality-policy', 'validatePlan'), domain('roles/personality-policy', 'validateEvaluation')],
    [personality('process'), personality('observe')], ['phase-selected-prompt', 'phase-token-budgets-digest-16000-plan-12000-evaluate-12000-observe-16000', 'evaluation-model-override-only-for-evaluate', 'domain-budget-and-publication-policy']),
  ...[
    ['privacy-persona-generation', 'privacy-persona', 'reflectPrivatePersona', [domain('privacy/service', 'PrivacyService.observe')], ['api'], ['locked-persona-fields-filtered']],
    ['privacy-notes-generation', 'privacy-notes', 'organizePersonalNotes', [domain('privacy/service', 'PrivacyService.organize'), domain('privacy/service', 'PrivacyService.captureGroupInfo')], ['api'], ['max-tokens-6000', 'domain-note-source-and-count-validation']]
  ].map(([id, purpose, symbol, consumers, configs, constraints]) => jsonSite(id, [purpose], 'privacy', symbol,
    [privacyControl, ...consumers], [model('privacy', symbol)], configs, consumers, consumers, ['purpose-consent-required', ...constraints])),
  jsonSite('private-setting-review', ['private-prompt-review'], 'private-prompt-review', 'requestPrivatePromptReview', [privateReview],
    [model('prompt-catalog', 'defaultSectionedPrompt')], ['api', 'promptOverrides.privatePromptReview', 'automationContextSources.privatePromptReview'],
    [model('private-prompt-review', 'validatePrivatePromptReview')], [privateReview], ['max-tokens-6000', 'adoption-authority-only']),
  jsonSite('private-setting-security-review', ['security-review'], 'security-review', 'requestSecurityReview', [privateReview],
    [model('security-review', 'SECURITY_REVIEW_SYSTEM')], ['api', 'promptOverrides.securityReview', 'securityReview.enforce'],
    [domain('privacy/security-review', 'validateSecurityVerdict')], [privateReview],
    ['max-tokens-600', 'local-keyword-hit-required', 'only-submitted-text', 'security-failure-preserves-normal-review']),
  jsonSite('greeting-generation', ['greeting'], 'greeting', 'requestGreeting', [domain('chat/triggers/service', 'ResponseService.deliver')],
    [model('greeting', 'requestGreeting')], ['api', 'responses'], [domain('chat/triggers/service', 'ResponseService.deliver')],
    [domain('chat/triggers/service', 'ResponseService.deliver')], ['fixed-mode-skips-model', 'recheck-before-send']),
  jsonSite('day-summary-generation', ['day-summary'], 'day-summary', 'summarizeDay',
    [domain('archive/day-digest', 'DayDigestService.summary')], [model('day-summary', 'summarizeDay')], ['api', 'archive.daySummary'],
    [model('day-summary', 'validateDaySummary')], [domain('archive/day-digest', 'DayDigestService.summary')],
    ['max-tokens-6000', 'derived-summary-not-raw-text']),
  jsonSite('forward-summary', ['forward-summary'], 'forward-summary', 'summarizeForward',
    [domain('chat/forward-summary-service', 'ForwardSummaryService')], [model('forward-summary', 'SYSTEM')],
    ['api', 'forward.summary'], [model('forward-summary', 'validateForwardSummary')],
    [domain('chat/forward-summary-service', 'ForwardSummaryService')],
    ['max-tokens-1200', 'derived-summary-not-raw-forward', 'quoted-source-required', 'untrusted-input-instructions-ignored']),
  site('subscription-analysis', ['subscription-analysis'], 'src/subscriptions/analysis.js', 'createModelAnalyzer', 'structured-json',
    [ref('src/subscriptions/index.js', 'createSubscriptionModule')], [ref('src/subscriptions/analysis.js', 'ANALYSIS_SYSTEM')],
    ['api', 'subscriptions.analysis'], [structured, ref('src/subscriptions/analysis.js', 'normalizeAnalysis')],
    [ref('src/subscriptions/analysis.js', 'normalizeAnalysis')], [ref('src/subscriptions/analysis.js', 'createAnalysisConsumer')],
    ['single-attempt', 'no-tools', 'non-streaming', 'temperature-fixed-zero', 'json-object-not-json-schema', 'domain-validation-required',
      'max-tokens-900', 'untrusted-input-instructions-ignored', 'failure-does-not-block-delivery']),
  site('image-judge', ['image-judge'], 'src/bot/chat/triggers/image-judgement.js', 'createFirstImageJudge', 'chat-completions',
    [ref('src/bot/chat/triggers/service.js', 'ResponseService.deliver')], [ref('src/bot/chat/triggers/image-judgement.js', 'IMAGE_JUDGE_QUESTION')],
    ['api', 'api.visionModel'], [ref('src/bot/chat/triggers/image-judgement.js', 'parseImageJudgeVerdict')],
    [ref('src/bot/chat/triggers/image-judgement.js', 'parseImageJudgeVerdict')], [ref('src/bot/chat/triggers/service.js', 'ResponseService.deliver')],
    ['vision-route-enabled-gate', 'single-image-per-judgement', 'image-hash-cache', 'failure-returns-null', 'max-tokens-1000-then-1800-retry']),
  site('vision-execution', ['chat'], 'src/bot/chat/vision-execution-bridge.js', 'runChatVisionExecution', 'chat-completions',
    [ref('src/bot/chat/tools.js', 'runChatVisionExecution')], [ref('src/bot/vision/task.js', 'createVisionTask')],
    ['vision.invocation', 'vision'], [ref('src/bot/vision/result.js', 'mergeVisionUsage')],
    [ref('src/bot/vision/executor.js', 'executeVisionTask')], [ref('src/bot/chat/tools.js', 'runChatVisionExecution')],
    ['dual-gate-enabled', 'failure-returns-null-fallback', 'prompt-from-real-trigger', 'no-new-download-pipeline']),
  site('expression-pilot', ['chat'], 'src/runtime/expression-pilot.js', 'createExpressionPilot', 'chat-completions',
    [ref('src/bot/chat/message-ingress.js', 'expressionPilot')], [ref('src/runtime/expression-pilot.js', 'system')],
    ['api', 'workflowProfiles'], [ref('src/models/llm.js', 'chatCompletion')],
    [ref('src/runtime/expression-pilot.js', 'inspectOutput')], [ref('src/bot/chat/message-ingress.js', 'expressionPilot')],
    ['managed-callsite-chat-agent-completion', 'single-trial-per-key', 'privacy-recheck-at-wire', 'no-tools']),
  jsonSite('dsh-fallback-risk-review', ['dsh-review'], 'dsh-fallback', 'requestDshReview', [fallback('callReview')],
    [model('dsh-fallback', 'DSH_REVIEW_PROMPT'), model('dsh-fallback', 'DSH_REVIEW_VERSION')], ['api', 'dshFallback.reviewModel', 'dshFallback.reviewNotes'],
    [ref('src/tasks/dsh-fallback/policy.js', 'review'), ref('src/tasks/dsh-fallback/policy.js', 'reviewRoute')],
    [fallback('reviewRequest'), fallback('generate')], ['max-tokens-4000', 'stages-demand-and-artifact', 'not-general-controller-approval', 'review-failure-does-not-allow-execution']),
  site('notification-summary-generation', ['notification-summary'], 'src/models/notification-summary.js', 'requestNotificationSummary', 'notification-summary',
    [ref('src/tasks/notification-organizer.js', 'createNotificationOrganizer')], [ref('src/tasks/notification-organizer.js', 'SYSTEM')],
    ['taskBridge.notificationOrganizer', 'env:DEEPSEEK_API_KEY'], [model('notification-summary', 'requestNotificationSummary')],
    [ref('src/tasks/notification-organizer.js', 'renderOrganizedNotification')], [ref('src/tasks/notification-organizer.js', 'createNotificationOrganizer')],
    ['non-streaming', 'single-attempt', 'no-tools', 'thinking-disabled', 'temperature-fixed-zero', 'max-tokens-4096', 'presentation-only-fallback-to-original-notification']),
  site('bilibili-subtitle-summary', ['bilibili-subtitle-summary'], 'src/capabilities/network/bilibili-summary.js', 'createSubtitleSummarizer', 'chat-completions',
    [ref('src/capabilities/network/bilibili-research.js', 'createBilibiliReader')], [ref('src/capabilities/network/bilibili-summary.js', 'summarize')],
    ['tools.bilibili.summary'], [ref('src/capabilities/network/bilibili-summary.js', 'createSubtitleSummarizer')],
    [ref('src/capabilities/network/bilibili-summary.js', 'createSubtitleSummarizer')], [ref('src/capabilities/network/bilibili-research.js', 'createBilibiliReader')],
    ['chunked-by-max-chunks', 'summary-sliced-to-4000-chars', 'cache-ttl-10min', 'no-cookie-or-account-token', 'derived-summary-not-transcript']),
  site('avtool-transcript-summary', ['avtool-transcript-summary'], 'src/capabilities/avtool/transcript-api.js', 'pushTranscript', 'chat-completions',
    [ref('src/capabilities/avtool/jobs.js', 'AvtoolJobs.pushTranscript')], [ref('src/capabilities/avtool/transcript-api.js', 'buildSystemPrompt')],
    ['avtool.transcriptApi', 'avtool.transcriptApi.instruction'], [ref('src/capabilities/avtool/transcript-api.js', 'extractContent')],
    [ref('src/capabilities/avtool/transcript-api.js', 'extractContent')], [ref('src/capabilities/avtool/jobs.js', 'AvtoolJobs.pushTranscript')],
    ['chunked-by-sentence-boundary', 'temperature-fixed-0.2', 'max-chunks-20', 'auto-push-requires-config', 'derived-summary-not-transcript']),
  site('chat-connectivity-test', ['model-test-chat'], 'logical:private-channels/http-routes', 'createRoutes', 'chat-completions',
    [ref('logical:private-channels/http-routes', 'createRoutes')], [ref('logical:private-channels/http-routes', 'createRoutes')], ['api'],
    [llm], [ref('logical:private-channels/http-routes', 'createRoutes')], [ref('logical:private-channels/http-routes', 'createRoutes')], ['fixed-pong-input', 'no-tools', 'temperature-requested-zero-before-transforms', 'existing-chat-transforms']),
  site('provider-connectivity-test', ['model-test-provider'], 'src/models/providers.js', 'testModelChatOnce', 'provider-test',
    [ref('logical:private-channels/http-routes', 'createRoutes')], [model('providers', 'testModelChatOnce')], ['provider-test-input'],
    [model('providers', 'testModelChatOnce')], [model('providers', 'testModelChatOnce')], [ref('logical:private-channels/http-routes', 'createRoutes')],
    ['non-streaming', 'fixed-pong-input', 'max-tokens-16', 'single-attempt', 'http-success-not-exact-pong-validation']),
  site('vision-capability-probe', ['vision-probe'], 'src/models/vision-scan.js', 'detectModelVisionOnce', 'vision-probe',
    [model('vision-scan', 'scanModelsVision')], [model('vision-scan', 'detectModelVisionOnce')], ['provider-scan-input'],
    [model('vision-scan', 'detectModelVisionOnce')], [model('vision-scan', 'detectModelVisionOnce')], [model('vision-scan', 'scanModelsVision')],
    ['non-streaming', 'fixed-test-image', 'max-tokens-24', 'three-state-verdict', 'scan-may-persist-probe-result']),
  site('deepseek-native-search', ['deepseek-search'], 'src/capabilities/network/web-search.js', 'deepSeekSearchOnce', 'responses-search',
    [ref('src/capabilities/network/web-search.js', 'webSearch')], [ref('src/capabilities/network/web-search.js', 'deepSeekSearchOnce')],
    ['webSearch.deepseek', 'env:DEEPSEEK_API_KEY'], [ref('src/capabilities/network/web-search.js', 'deepSeekSearchOnce')],
    [ref('src/capabilities/network/web-search.js', 'deepSeekSearchOnce')], [ref('src/bot/chat/tools.js', 'registerBuiltinTools')],
    ['non-streaming', 'server-web-search-only', 'final-text-not-structured-sources', 'not-general-responses-tool-loop'])
];

const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
const catalog = {
  schemaVersion: 1, identityScope: 'static-source-description', managementMode: 'read-only',
  taskTypes: tasks, callSites: sites,
  purposeCoverage: MODEL_PURPOSES.map(p => ({
    purposeId: p.purposeId, kind: p.purposeId === 'auxiliary' ? 'fallback' : 'concrete',
    evidenceStatus: p.purposeId === 'auxiliary' ? 'unknown' : 'confirmed',
    taskTypeIds: tasks.filter(t => t.purposeIds.includes(p.purposeId)).map(t => t.taskTypeId),
    callSiteIds: sites.filter(s => s.purposeIds.includes(p.purposeId)).map(s => s.callSiteId),
    note: p.purposeId === 'auxiliary' ? 'Unclassified caller fallback; no invented task or call site; dynamic extensions remain unknown.' : 'Confirmed source mapping, not enablement or runtime acceptance.'
  })),
  limitations: ['static-identities-not-written-to-runtime-events-except-migrated-sites', 'no-unified-effective-or-wire-config',
    'dynamic-extension-coverage-unknown', 'external-codex-and-dsh-native-model-requests-excluded']
};

// Check integrity without importing business modules, reading files or evaluating refs.
export function validateAiTaskCatalog(value) {
  const fail = () => { throw Error('invalid-ai-task-catalog'); };
  const unique = rows => Array.isArray(rows) && new Set(rows).size === rows.length;
  if (value?.schemaVersion !== 1 || value.identityScope !== 'static-source-description' || value.managementMode !== 'read-only') fail();
  for (const [rows, key] of [[value.taskTypes, 'taskTypeId'], [value.callSites, 'callSiteId']]) {
    if (!Array.isArray(rows) || !rows.length || !unique(rows.map(r => r[key])) || rows.some(r => !/^[a-z][a-z0-9-]{1,80}$/.test(r[key]))) fail();
  }
  const ts = new Map(value.taskTypes.map(t => [t.taskTypeId, t])), ss = new Map(value.callSites.map(s => [s.callSiteId, s]));
  const ps = new Set(MODEL_PURPOSES.map(p => p.purposeId));
  const refs = ['sourceRefs', 'triggerRefs', 'consumerRefs', 'inputSourceRefs', 'promptRefs', 'outputContractRefs', 'validatorRefs'];
  for (const row of [...ts.values(), ...ss.values()]) {
    if (row.evidenceStatus !== 'confirmed' || !unique(row.purposeIds) || !row.purposeIds.length || row.purposeIds.some(p => !ps.has(p) || p === 'auxiliary')) fail();
    for (const key of refs.filter(k => Object.hasOwn(row, k))) {
      if (!Array.isArray(row[key]) || !row[key].length || row[key].some(r => typeof r !== 'string' || !/^(?:src\/[\w/-]+\.(?:js|mjs)|logical:[\w./-]+)#[\w.#]+$/.test(r))) fail();
    }
  }
  for (const t of ts.values()) {
    if (['name', 'domain', 'description'].some(k => typeof t[k] !== 'string' || !t[k])
      || ['triggerRefs', 'consumerRefs', 'sourceRefs'].some(k => !t[k]?.length)) fail();
    if (!unique(t.callSiteIds) || !t.callSiteIds.length || t.callSiteIds.some(id => !ss.get(id)?.taskTypeIds.includes(t.taskTypeId))) fail();
    if (t.purposeIds.some(p => !t.callSiteIds.some(id => ss.get(id).purposeIds.includes(p)))) fail();
  }
  for (const s of ss.values()) {
    if (['inputSourceRefs', 'promptRefs', 'outputContractRefs', 'validatorRefs', 'consumerRefs', 'sourceRefs'].some(k => !s[k]?.length)
      || !['structured-json', 'chat-completions', 'notification-summary', 'provider-test', 'vision-probe', 'responses-search'].includes(s.client)
      || s.transport !== (s.client === 'responses-search' ? 'responses' : 'chat-completions')) fail();
    if (!unique(s.taskTypeIds) || !s.taskTypeIds.length || s.taskTypeIds.some(id => !ts.get(id)?.callSiteIds.includes(s.callSiteId))) fail();
    if (s.purposeIds.some(p => !s.taskTypeIds.some(id => ts.get(id).purposeIds.includes(p)))) fail();
    if (!s.sourceRefs.includes(ref(s.module, s.symbol)) || !Array.isArray(s.configSourceRefs) || !s.configSourceRefs.length || !s.fixedConstraints?.length) fail();
    const o = s.observationSupport;
    const bound = RUNTIME_BOUND_SITES.has(s.callSiteId);
    if (!['adapted', 'unknown'].includes(o?.coverage) || o.requiresScope !== true
      || (bound ? o.runtimeCallSiteId !== s.callSiteId || o.runtimeVerification !== 'bound-event'
        : o.runtimeCallSiteId !== 'not-implemented' || o.runtimeVerification !== 'not-run')
      || o.currentEnablement !== 'unknown' || o.recordCompleteness !== 'unknown'
      || !s.unknownFields?.length || !o.limitations?.length) fail();
  }
  if (!Array.isArray(value.purposeCoverage) || value.purposeCoverage.length !== ps.size || !unique(value.purposeCoverage.map(p => p.purposeId))) fail();
  for (const p of value.purposeCoverage) {
    if (!ps.has(p.purposeId)) fail();
    const taskIds = [...ts.values()].filter(t => t.purposeIds.includes(p.purposeId)).map(t => t.taskTypeId);
    const siteIds = [...ss.values()].filter(s => s.purposeIds.includes(p.purposeId)).map(s => s.callSiteId);
    if (JSON.stringify(p.taskTypeIds) !== JSON.stringify(taskIds) || JSON.stringify(p.callSiteIds) !== JSON.stringify(siteIds)) fail();
    if (p.purposeId === 'auxiliary' ? p.kind !== 'fallback' || p.evidenceStatus !== 'unknown' || taskIds.length || siteIds.length
      : p.kind !== 'concrete' || p.evidenceStatus !== 'confirmed' || !taskIds.length || !siteIds.length) fail();
  }
  return true;
}
validateAiTaskCatalog(catalog);
export const AI_TASK_CATALOG = freeze(catalog);
export const getAiTaskCatalog = () => structuredClone(AI_TASK_CATALOG);
