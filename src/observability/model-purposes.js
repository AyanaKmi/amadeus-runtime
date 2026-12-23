// Static inventory only: no configuration reads, credentials, requests or execution policy.
// Public contract: docs/design/model-execution.md
// IDs reuse existing chat purposes and structured-client prefixes wherever available.
const rows = [
  ['chat', 'chat', '普通聊天及工具回合', 'chat-completions', ['api', 'api.fallbackModels', 'api.visionModel', 'api.videoModel', 'llm.endpoint-pick'], ['chat/prompt.js', 'promptLayers'], 'adapted', ['model', 'temperature', 'maxTokens', 'timeoutMs'], ['privacy-before-each-post', 'existing-retry-and-fallback', 'existing-tool-policy']],
  ['memory-consolidation', 'memory', '印象整理', 'chat-completions', ['memory.useChatModel', 'memory.provider', 'memory.model', 'api'], ['Orchestrator.#consolidateOneMember'], 'adapted', ['model', 'timeoutMs'], ['existing-memory-authorization', 'no-added-outer-retry']],
  ['growth', 'growth', '成长材料分析', 'structured-json', ['api'], ['AUTOMATION_PROMPT_CATALOG.growth', 'promptOverrides.growth'], 'adapted', ['model', 'maxTokens', 'timeoutMs', 'promptOverrides.growth'], ['single-attempt', 'no-tools', 'json-validation', 'domain-budget', 'source-validation']],
  ['review', 'review', '成长报告与反思', 'structured-json', ['api'], ['AUTOMATION_PROMPT_CATALOG.growthReview', 'promptOverrides.growthReview'], 'adapted'],
  ['observation', 'observation', '观察任务与讨论', 'structured-json', ['api'], ['AUTOMATION_PROMPT_CATALOG.observation', 'observation.promptExtra'], 'adapted'],
  ['role', 'roles', '角色表达反思', 'structured-json', ['api'], ['AUTOMATION_PROMPT_CATALOG.role', 'promptOverrides.role'], 'adapted'],
  ['prompt-replay', 'prompts', '外部调用 Prompt 样例试跑', 'structured-json', ['api'],
    ['AUTOMATION_PROMPT_CATALOG.growth', 'AUTOMATION_PROMPT_CATALOG.growthReview', 'AUTOMATION_PROMPT_CATALOG.role',
      'AUTOMATION_PROMPT_CATALOG.privatePromptReview', 'observation.promptExtra'], 'adapted',
    ['model', 'maxTokens', 'timeoutMs'], ['owner-explicit-trigger', 'single-call', 'synthetic-input-only', 'no-domain-write', 'independent-usage']],
  ...['digest', 'plan', 'evaluate', 'observe'].map(phase => [`personality-${phase}`, 'personality', `人格研究 ${phase}`, 'structured-json',
    ['api', ...(phase === 'evaluate' ? ['RoleProfile.personalityPolicy.evaluationModel'] : [])], [`PERSONALITY_PROMPTS.${phase}`, 'PERSONALITY_PROMPT_VERSION'], 'adapted']),
  ['forward-summary', 'chat', '合并转发摘要生成', 'structured-json', ['api', 'forward.summary'], ['models/forward-summary.summarizeForward'], 'adapted'],
  ['subscription-analysis', 'subscriptions', '外部订阅事件筛选与摘要', 'structured-json', ['api', 'subscriptions.analysis'], ['subscriptions/analysis.ANALYSIS_SYSTEM'], 'adapted'],
  ['image-judge', 'chat', '首条图片游戏画面判断', 'chat-completions', ['api', 'api.visionModel'], ['IMAGE_JUDGE_QUESTION'], 'adapted'],
  ['privacy-persona', 'privacy', '个人交流表达调整', 'structured-json', ['api'], ['models/privacy.reflectPrivatePersona'], 'adapted'],
  ['privacy-notes', 'privacy', '个人及群近况整理', 'structured-json', ['api'], ['models/privacy.organizePersonalNotes'], 'adapted'],
  ['day-summary', 'archive', '聊天日摘要生成', 'structured-json', ['api'], ['models/day-summary.summarizeDay'], 'adapted'],
  ['private-prompt-review', 'profile', '私人设定准入审核', 'structured-json', ['api'], ['AUTOMATION_PROMPT_CATALOG.privatePromptReview', 'promptOverrides.privatePromptReview'], 'adapted'],
  ['security-review', 'profile', '私人设定二次安全审核', 'structured-json', ['api'], ['SECURITY_REVIEW_SYSTEM', 'promptOverrides.securityReview'], 'adapted'],
  ['greeting', 'chat', '触发回应（首次发言/复读）', 'structured-json', ['api'], ['models/greeting.requestGreeting'], 'adapted'],
  ['dsh-review', 'delegation', 'Amadeus Runtime自身发起的代办审核', 'structured-json', ['api', 'dshFallback.reviewModel'], ['DSH_REVIEW_PROMPT', 'DSH_REVIEW_VERSION'], 'adapted'],
  ['notification-summary', 'notifications', '外部任务结果通知整理', 'notification-summary', ['taskBridge.notificationOrganizer'], ['notification-organizer.SYSTEM', 'notificationOrganizer.instructions'], 'adapted'],
  ['bilibili-subtitle-summary', 'media', 'B 站字幕分块总结与合并', 'chat-completions', ['tools.bilibili.summary'], ['bilibili-summary.callModel'], 'adapted'],
  ['avtool-transcript-summary', 'media', 'AVTool 转写文本总结', 'chat-completions', ['avtool.transcriptApi'], ['avtool/transcript-api.buildSystemPrompt'], 'adapted'],
  ['model-test-chat', 'diagnostics', '聊天模型连通性测试', 'chat-completions', ['api'], ['HTTP pong'], 'adapted'],
  ['model-test-provider', 'diagnostics', '提供商模型连通性测试', 'provider-test', ['provider test input'], ['providers.testModelChat'], 'adapted'],
  ['vision-probe', 'diagnostics', '模型视觉能力探测', 'vision-probe', ['provider scan input'], ['vision-scan.detectModelVision'], 'adapted'],
  ['deepseek-search', 'search', 'Amadeus Runtime原生模型搜索', 'responses-search', ['webSearch.deepseek'], ['web-search.deepSeekSearch'], 'adapted'],
  ['auxiliary', 'unknown', '旧辅助用途或尚未分类的扩展调用', 'unknown', ['caller-owned'], ['caller-owned'], 'unknown', [], ['no-inferred-purpose', 'no-external-agent-proxy']]
];
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
export const MODEL_PURPOSES = freeze(rows.map(([purposeId, domain, description, clientType, modelConfigSources, promptSources,
  coverage = 'not-adapted', ownerConfigFields = ['model', 'timeoutMs'], fixedConstraints]) => ({
  purposeId, domain, description, clientType, modelConfigSources, promptSources,
  fixedConstraints: fixedConstraints || (clientType === 'structured-json'
    ? ['single-attempt', 'no-tools', 'json-validation', 'domain-authorization-and-budget'] : ['preserve-client-protocol-and-policy']),
  ownerConfigFields, ownerConfigRequiresDomainValidation: true, managementMode: 'read-only',
  observation: { coverage, requiresScope: true, persistedByDefault: false,
    runtimeRoot: purposeId === 'auxiliary' ? 'unknown'
      : ['deepseek-search', 'bilibili-subtitle-summary'].includes(purposeId) ? 'parent-scope' : 'wired' }
})));
if (new Set(MODEL_PURPOSES.map(p => p.purposeId)).size !== MODEL_PURPOSES.length) throw Error('duplicate-model-purpose');
const byId = new Map(MODEL_PURPOSES.map(p => [p.purposeId, p]));
export const modelPurpose = id => byId.get(id);
export const listModelPurposes = () => structuredClone(MODEL_PURPOSES);
export const EXCLUDED_MODEL_LIFECYCLES = freeze(['codex-native-model-requests', 'dsh-native-model-requests']);
