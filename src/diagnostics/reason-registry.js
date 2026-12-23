// Failure reason registry: one place that turns a bounded failure code into
// category/retryable/label metadata. Codes remain the persisted evidence; this
// module never stores or returns prompts, message bodies or provider payloads.
export const REASON_CATEGORIES = Object.freeze(['budget', 'transport', 'parse', 'contract', 'configuration', 'scope', 'interrupted', 'quota', 'protocol', 'validation', 'storage', 'timeout', 'unknown']);

const RULES = [
  { test: /-model-length$/, category: 'budget', retryable: true, phase: 'response', text: '模型输出被长度截断' },
  { test: /-model-http-error$/, category: 'transport', retryable: true, phase: 'provider', text: '模型接口返回错误' },
  { test: /-model-invalid-json$/, category: 'parse', retryable: true, phase: 'parse', text: '模型没有返回合法 JSON' },
  { test: /-model-contract$/, category: 'contract', retryable: false, phase: 'response', text: '模型响应不符合调用契约' },
  { test: /-model-response-too-large$/, category: 'budget', retryable: false, phase: 'response', text: '模型响应超过字节上限' },
  { test: /-model-not-configured$/, category: 'configuration', retryable: false, phase: 'request', text: '模型未配置' },
  { test: /-model-empty$/, category: 'transport', retryable: true, phase: 'provider', text: '模型返回空响应' },
  { test: /^(?:evidence-changed|consent-or-scope-revoked|PRIVACY_CHANGED)$/, category: 'scope', retryable: false, text: '来源或授权已变化' },
  { test: /^(?:interrupted-outcome-unknown|interrupted)$/, category: 'interrupted', retryable: false, text: '执行被中断，结果未知' },
  { test: /^(?:generation-timeout|model-timeout)$/, category: 'transport', retryable: true, phase: 'provider', text: '生成超时' },
  { test: /^(?:observation-budget|role-budget|growth-capacity|growth-queue-capacity|insight-history-capacity)$/, category: 'quota', retryable: false, text: '调用或容量预算已用完' },
  { test: /(?:^|-)(?:consent-revoked|scope-revoked)$/, category: 'scope', retryable: false, text: '授权或范围已失效' },
  { test: /(?:^|-)(?:generation-failed|analysis-failed|role-analysis-failed|review-generation-failed|personality-generation-failed|personality-observation-failed|ANALYSIS_FAILED)$/, category: 'transport', retryable: true, text: '生成失败，检查后可手动重试' },
  { test: /^(?:INVALID_DAY_SUMMARY|INVALID_FORWARD_SUMMARY|INVALID_DAY)$/, category: 'validation', retryable: false, text: '模型输出未通过域校验' },
  { test: /^(?:invalid-(?:personality|report|observation)-[a-z-]+|empty-(?:personality-digest|observations)|behavior-evidence-required)$/, category: 'validation', retryable: false, text: '模型输出未通过域校验' },
  { test: /^(?:MODEL_ERROR|MODEL_HTTP_ERROR)$/, category: 'transport', retryable: true, phase: 'provider', text: '模型接口返回错误' },
  { test: /^(?:MODEL_TASK_UNREGISTERED|model-task-unregistered)$/, category: 'configuration', retryable: false, phase: 'request', text: '模型任务未在目录登记' },
  { test: /^(?:MODEL_PROMPT_UNREGISTERED|ADAPTER_NOT_MIGRATED|model-not-configured)$/, category: 'configuration', retryable: false, phase: 'request', text: '模型执行契约未登记' },
  { test: /^(?:budget\/response-cap|budget-response-cap)$/, category: 'budget', retryable: false, phase: 'request', text: '响应字节上限不足以容纳声明输出' },
  { test: /^(?:LINEAGE_WRITE_FAILED|lineage-write-failed)$/, category: 'storage', retryable: false, text: 'Lineage 写入失败，事务已回滚' },
  { test: /^(?:USER_CREDENTIAL_REVOKED|USER_CREDENTIAL_MISSING|USER_CREDENTIAL_CORRUPT|USER_BINDING_DENIED)$/, category: 'configuration', retryable: false, phase: 'request', text: '用户 Key 绑定不可用' },
  { test: /^(?:USER_CREDENTIAL_UNAVAILABLE|USER_BINDING_UNKNOWN)$/, category: 'storage', retryable: true, phase: 'request', text: '用户 Key 存储暂不可读' },
  { test: /^(?:validation|domain-validation)$/, category: 'validation', retryable: false, text: '模型输出未通过域校验' }
];

const bounded = value => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 160);

// Null/empty reasons stay null so callers can keep "not failed" responses unchanged.
export function describeReason(code) {
  const value = bounded(code);
  if (!value) return null;
  const rule = RULES.find(item => item.test.test(value));
  return rule
    ? { code: value, text: rule.text, category: rule.category, retryable: rule.retryable, ...(rule.phase ? { phase: rule.phase } : {}) }
    : { code: value, text: '未登记的失败原因', category: 'unknown', retryable: false };
}

// Domain catch blocks call this to keep the original model/transport code
// instead of collapsing every generation failure into one analysis-failed label.
export function failureReasonOf(error, fallback) {
  const raw = bounded(error?.code && error.code !== 'ERR_ASSERTION' ? error.code : error?.message);
  return describeReason(raw) && describeReason(raw).category !== 'unknown' ? raw : fallback;
}

// Bounded Run/Attempt failure projection. failureDetail is a registry label,
// never the raw error text, so response bodies and prompts cannot leak here.
export function failureFields(error) {
  const declared = error?.code && error.code !== 'ERR_ASSERTION' ? bounded(error.code) : '';
  const message = bounded(error?.message);
  // 只有 registry 能识别的 message 才当作 code（历史模型错误把码放在 message 里）；
  // 其余原文一律不落 bot-run，避免 token/URL/正文片段进入持久化元数据。
  const code = declared || (message && describeReason(message)?.category !== 'unknown' ? message : '') || 'unknown-failure';
  const reason = describeReason(code) || { category: 'unknown', retryable: false, text: '未登记的失败原因' };
  const phase = bounded(error?.failurePhase || error?.phase) || 'domain-execution';
  return { failureCode: code, failureCategory: reason.category, failurePhase: phase,
    failureRetryable: reason.retryable, failureDetail: reason.text };
}
