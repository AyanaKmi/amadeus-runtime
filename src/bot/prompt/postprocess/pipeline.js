// postProcess：Assembly 之后、FinalRequest 之前的唯一变更阶段序列。
//
// 顺序是契约的一部分：Expression Slot → Skill Hook → Review。
// 这里只负责「按固定顺序执行注入的阶段并记录结果」，不产生 L1–L4 文本、
// 不读 Profile、不写回任何层；需要 I/O 的能力由调用方以函数注入。
// 参考 docs/design/prompt-layers.md §5。
import { createHash } from 'node:crypto';

export const POST_PROCESS_STAGE_IDS = Object.freeze(['expression', 'skill-hook', 'review']);

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

/**
 * 最终请求的稳定摘要。只覆盖真正发送的 messages（role/content 及工具字段），
 * 字段顺序不影响结果；同一输入产生同一 hash。
 */
export function finalMessagesHash(messages) {
  const normalized = (Array.isArray(messages) ? messages : []).map((message) => {
    const entry = {
      role: String(message?.role ?? ''),
      content: typeof message?.content === 'string'
        ? message.content
        : (message?.content ?? '')
    };
    if (Array.isArray(message?.tool_calls)) entry.tool_calls = message.tool_calls;
    if (message?.tool_call_id != null) entry.tool_call_id = String(message.tool_call_id);
    if (message?.name != null) entry.name = String(message.name);
    return entry;
  });
  return createHash('sha256').update(canonical(normalized)).digest('hex');
}

function stageResult(id, value, startedAt, now) {
  const outcome = typeof value?.outcome === 'string' && value.outcome
    ? value.outcome
    : (value?.changed === true ? 'changed' : 'unchanged');
  return Object.freeze({
    id,
    outcome,
    changed: value?.changed === true,
    ...(value?.reasonCode ? { reasonCode: String(value.reasonCode) } : {}),
    ...(value?.detail && typeof value.detail === 'object' ? { detail: value.detail } : {}),
    durationMs: Math.max(0, now() - startedAt)
  });
}

/**
 * 按 POST_PROCESS_STAGE_IDS 的固定顺序执行阶段。
 *
 * @param {object}   input
 * @param {object}   [input.stages]   { expression?, 'skill-hook'?, review? } → 阶段函数
 * @param {object}   [input.context]  原样传给每个阶段函数
 * @param {AbortSignal} [input.signal]
 * @param {() => number} [input.now]
 * @returns {Promise<{ stages: ReadonlyArray<object> }>}
 */
export async function runPostProcess({ stages = {}, context = {}, signal = null, now = Date.now } = {}) {
  const results = [];
  for (const id of POST_PROCESS_STAGE_IDS) {
    // 中止优先于执行；已执行阶段的记录保留在返回值里，便于失败收口。
    signal?.throwIfAborted?.();
    const run = stages[id];
    const startedAt = now();
    if (typeof run !== 'function') {
      results.push(Object.freeze({
        id, outcome: 'skipped', changed: false,
        reasonCode: 'stage-not-wired', durationMs: Math.max(0, now() - startedAt)
      }));
      continue;
    }
    try {
      const value = await run(context);
      results.push(stageResult(id, value, startedAt, now));
    } catch (error) {
      results.push(Object.freeze({
        id, outcome: 'failed', changed: false,
        reasonCode: String(error?.code || error?.name || 'stage-failed'),
        durationMs: Math.max(0, now() - startedAt)
      }));
      throw error;
    }
  }
  return Object.freeze({ stages: Object.freeze(results) });
}
