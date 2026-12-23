// DeepSeek 后台调用的输出保底：开发阶段不允许我们自己的 max_tokens 把结构化输出截断。
// 只按已知 DeepSeek 模型 ID 匹配，其他 provider/模型保持调用方预算；max_tokens 是上限，
// 不抬高实际计费，除非模型真的写这么长。改保底值时同步 model-config-catalog 的说明。
export const DEEPSEEK_MIN_OUTPUT_TOKENS = 20000;
const DEEPSEEK_MODEL = /^deepseek-(flash|v4-(flash|pro)|chat|reasoner|coder)/i;

// 迁移到 ModelTask 的后台用途共用一份声明预算：预算解析器与各域请求构造函数
// 都从这里取值，避免两套字面量漂移。maxResponseBytes 是响应读取上限。
export const PURPOSE_OUTPUT_LIMITS = Object.freeze({
  growth: { maxTokens: 8000, maxResponseBytes: 262144 },
  review: { maxTokens: 8000, maxResponseBytes: 131072 },
  observation: { maxTokens: 8000, maxResponseBytes: 131072 },
  role: { maxTokens: 8000, maxResponseBytes: 131072 },
  'prompt-replay': { maxTokens: 1200, maxResponseBytes: 65536 },
  'personality-digest': { maxTokens: 16000, maxResponseBytes: 262144 },
  'personality-plan': { maxTokens: 12000, maxResponseBytes: 262144 },
  'personality-evaluate': { maxTokens: 12000, maxResponseBytes: 262144 },
  'personality-observe': { maxTokens: 16000, maxResponseBytes: 262144 }
});

export const PERSONALITY_PHASE_TOKENS = Object.freeze({
  digest: PURPOSE_OUTPUT_LIMITS['personality-digest'].maxTokens,
  plan: PURPOSE_OUTPUT_LIMITS['personality-plan'].maxTokens,
  evaluate: PURPOSE_OUTPUT_LIMITS['personality-evaluate'].maxTokens,
  observe: PURPOSE_OUTPUT_LIMITS['personality-observe'].maxTokens
});

// 响应读取硬顶：无论输出预算多大，单次响应不超过 256 KiB。
export const MAX_RESPONSE_BYTES_CEILING = 262144;
export const RESPONSE_BYTES_PER_TOKEN = 4;

/** 输出 token 推导的响应字节保底（唯一公式；预算解析与传输层共用）。 */
export function responseBytesNeededForTokens(maxTokens) {
  const tokens = Number(maxTokens);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens * RESPONSE_BYTES_PER_TOKEN : 0;
}

/**
 * 预算预检与响应读取共享的字节上限解析。返回声明值、保底值、是否抬高、
 * 是否超过硬顶以及最终生效值，避免调用方各自重写 Math.max/Math.min 公式。
 */
export function responseByteBudget(maxTokens, requested) {
  const declared = Number(requested);
  const base = Number.isSafeInteger(declared) && declared > 0 ? declared : 0;
  const needed = responseBytesNeededForTokens(maxTokens);
  const raised = needed > base;
  return {
    declared: base,
    needed,
    raised,
    exceedsCeiling: raised && needed > MAX_RESPONSE_BYTES_CEILING,
    effective: Math.min(MAX_RESPONSE_BYTES_CEILING, Math.max(base, needed))
  };
}

/**
 * 响应读取上限：声明值与"按输出 token 推导的上限"（4 bytes/token，与
 * model-execution 的预算预检同口径）取大，但不超过硬顶。
 *
 * 为什么必须推导：DeepSeek 输出保底会把 max_tokens 抬到 20,000，而旧传输层
 * 固定只读 65,536 字节；英文 JSON 20K token 约 80 KB，合法长响应会先撞
 * `*-model-response-too-large`，被登记成不可重试的预算失败。
 */
export function withResponseByteFloor(maxTokens, requested) {
  return responseByteBudget(maxTokens, requested).effective;
}

/**
 * Normalize a caller/domain maxTokens argument to the legacy Chat wire value:
 * `Number(value) || 0`, positive values floored, omitted/non-positive returns 0.
 * Single authority for max_tokens omission/flooring shared by request builders.
 */
export function normalizeOutputTokenLimit(requested) {
  const value = Number(requested) || 0;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function isDeepSeekModel(model) {
  return DEEPSEEK_MODEL.test(String(model ?? '').trim());
}

export function withDeepSeekOutputFloor(model, requested) {
  const value = Number(requested);
  const base = Number.isSafeInteger(value) && value > 0 ? value : 0;
  return isDeepSeekModel(model) ? Math.max(base, DEEPSEEK_MIN_OUTPUT_TOKENS) : base;
}
