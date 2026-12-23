// 上下文预算（S4）：按信息职责给动态层分配 token 预算，替代"只按条数截断"。
//
// 预算顺序（先保必要契约，再保最近对话，最后才是可裁剪的辅助信息）：
//   1. system      系统契约（身份/安全/工具/场景规则）—— 不裁剪，只统计。
//   2. unread      本轮未读（当前消息）—— 不裁剪。
//   3. recent      最近对话原文 —— 主预算；超出时从最旧开始丢，保留省略标记。
//   4. memory      已授权记忆 —— 子预算，超出按行裁剪并标记。
//   5. onDemand    语料线索/活跃话题/关系认识 —— 最低优先级，超预算整段丢弃并计数。
//
// 不做自动摘要：没有可信摘要时不生成"长期记忆"，只做原文截取 + 明确省略标记，
// 需要更早内容时由模型用 get_recent_messages / get_message_detail 翻页（不改写原文）。
//
// Token 为估算值（CJK≈0.6 token/字、ASCII≈4 字符/token），与 S1 对照脚本同口径，
// 只用于预算分配，不代表 Provider 计费。
import { CONTEXT_BUDGET_DEFAULTS } from '../../../../shared/config-enums.js';

const CJK = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g;

export function estimateTokens(text) {
  const value = String(text ?? '');
  if (!value) return 0;
  const cjk = (value.match(CJK) || []).length;
  const ascii = value.length - cjk;
  return Math.ceil(cjk / 1.6 + ascii / 4);
}

/**
 * 请求输入估算：文本 + 工具 schema，外加**已计价的图片**。
 *
 * `media` 由调用方算好传来（`request-assembler.imageWireEstimate`）：图片 token 换算属于
 * 计价表，预算模块不读全局配置，所以这里不接受 model/price。
 *
 * 语义边界（与旧版一致，只放宽到"图片已计价"这一种情况）：
 *   · 有未计价的部件（视频、未知图价）时，`overBudget` 保持 undefined ——
 *     不拿"文本没超"冒充"请求没超"；
 *   · 图片计价已知时，图片 token 计入总量，`overBudget` 才真正反映整次请求。
 */
export function estimateWireInput({ messages, tools }, budget, media = null) {
  let imagePartCount = 0;
  let otherUnestimatedParts = 0;
  const textMessages = messages.map(message => {
    if (!Array.isArray(message.content)) return message;
    return { ...message, content: message.content.map(part => {
      if (part?.type === 'text' && typeof part.text === 'string') return { type: part.type, text: part.text };
      if (part?.type === 'image_url') { imagePartCount += 1; return { type: part.type }; }
      otherUnestimatedParts += 1;
      return { type: typeof part?.type === 'string' ? part.type : 'unknown' };
    }) };
  });
  const estimatedToolSchemaTokens = tools?.length ? estimateTokens(JSON.stringify(tools)) : 0;
  const estimatedTextAndSchemaTokens = estimateTokens(JSON.stringify(textMessages)) + estimatedToolSchemaTokens;
  // 没有图片时图片成本就是 0；有图片但计价未知时必须保持 null（未知≠0）。
  const knownImageTokens = imagePartCount === 0
    ? 0
    : (Number.isFinite(media?.imageTokens) ? Math.max(0, Number(media.imageTokens)) : null);
  const imageTokens = knownImageTokens ?? 0;
  const estimatedTotalInputTokens = estimatedTextAndSchemaTokens + imageTokens;
  const mediaPriced = imagePartCount === 0 || knownImageTokens !== null;
  return {
    estimateSource: imagePartCount ? 'wire-text-schema-priced-media' : 'wire-text-and-schema',
    unestimatedInputParts: imagePartCount + otherUnestimatedParts,
    imagePartCount, otherUnestimatedParts,
    estimatedToolSchemaTokens, estimatedTextAndSchemaTokens, estimatedTotalInputTokens,
    imageTokens: knownImageTokens,
    imageTokensConfidence: imagePartCount ? (media?.confidence ?? 'unknown') : 'certain',
    ...(budget?.hardInputTokens ? { hardInputTokens: budget.hardInputTokens } : {}),
    ...(budget?.strategy === 'budget' && Number.isFinite(budget.inputTokens) ? {
      inputTokens: budget.inputTokens,
      ...(otherUnestimatedParts === 0 && mediaPriced ? { overBudget: estimatedTotalInputTokens > budget.inputTokens } : {})
    } : {})
  };
}

export function assertWireInputBudget(estimate) {
  const { hardInputTokens, estimatedTextAndSchemaTokens, estimatedTotalInputTokens,
    imageTokens, imagePartCount, otherUnestimatedParts } = estimate;
  if (!hardInputTokens) return;
  // 文本单独就超了：与旧版一致，无条件抛（有图也一样，因为文本超额是真的）。
  const textOver = estimatedTextAndSchemaTokens > hardInputTokens;
  // 只有"没有未计价部件 + 图片已计价"才敢按整次请求判定。
  const mediaPriced = otherUnestimatedParts === 0 && (imagePartCount === 0 || Number.isFinite(imageTokens));
  const totalOver = mediaPriced && estimatedTotalInputTokens > hardInputTokens;
  if (!textOver && !totalOver) return;
  const detail = totalOver && !textOver
    ? `文本和工具估算 ${estimatedTextAndSchemaTokens} + 图片 ${imageTokens}（${imagePartCount} 张）= ${estimatedTotalInputTokens} token`
    : `文本和工具估算 ${estimatedTextAndSchemaTokens} token`;
  const error = new Error(`聊天请求超过输入硬预算：${detail}，额度 ${hardInputTokens}，现有受保护内容已无法继续裁剪`);
  error.code = 'CHAT_INPUT_BUDGET_EXCEEDED';
  throw error;
}

// Single source: shared/config-enums.js CONTEXT_BUDGET_DEFAULTS (also consumed
// by the runtime storage config domain). hardInputTokens = 0 disables the
// optional hard input cap and leaves resolveContextBudget behavior unchanged.
export const DEFAULT_CONTEXT_BUDGET = CONTEXT_BUDGET_DEFAULTS;

/**
 * 读取/规范化预算配置（缺省值与非法值都回落到默认）。
 * `systemTokens` 与 `toolsTokens` 是已经确定要占用的固定开销：两者都先从输入预算里
 * 扣掉，剩下的才按 historyRatio / memoryRatio 分给最近对话与记忆。工具 schema 常占
 * 3k–4k token，漏扣会把历史挤到只剩几百 token（表现为"每轮丢一百多条"）。
 */
export function resolveContextBudget(raw = {}, { systemTokens = 0, toolsTokens = 0 } = {}) {
  const cfg = { ...DEFAULT_CONTEXT_BUDGET, ...(raw && typeof raw === 'object' ? raw : {}) };
  const int = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const strategy = cfg.strategy === 'count' ? 'count' : 'budget';
  const totalTokens = int(cfg.totalTokens, DEFAULT_CONTEXT_BUDGET.totalTokens, 0, 200000);
  const reserveOutputTokens = int(cfg.reserveOutputTokens, DEFAULT_CONTEXT_BUDGET.reserveOutputTokens, 0, totalTokens || 200000);
  const inputTokens = Math.max(0, totalTokens - reserveOutputTokens);
  const historyRatio = Math.min(1, Math.max(0.1, Number(cfg.historyRatio) || DEFAULT_CONTEXT_BUDGET.historyRatio));
  const ratio = Number(cfg.memoryRatio ?? DEFAULT_CONTEXT_BUDGET.memoryRatio);
  const memoryRatio = Math.min(0.6, Math.max(0, Number.isFinite(ratio) ? ratio : DEFAULT_CONTEXT_BUDGET.memoryRatio));
  const resolvedSystem = Math.max(0, Number(systemTokens) || 0);
  const resolvedTools = Math.max(0, Number(toolsTokens) || 0);
  const remaining = Math.max(0, inputTokens - resolvedSystem - resolvedTools);
  return {
    strategy,
    totalTokens,
    reserveOutputTokens,
    inputTokens,
    hardInputTokens: Number.isSafeInteger(cfg.hardInputTokens) && cfg.hardInputTokens > 0 ? cfg.hardInputTokens : 0,
    systemTokens: resolvedSystem,
    toolsTokens: resolvedTools,
    remainingTokens: remaining,
    historyBudget: strategy === 'budget' ? Math.floor(remaining * historyRatio) : null,
    memoryBudget: strategy === 'budget' ? Math.floor(remaining * Math.min(memoryRatio, 1 - historyRatio)) : null,
    minRecentMessages: int(cfg.minRecentMessages, DEFAULT_CONTEXT_BUDGET.minRecentMessages, 0, 100)
  };
}

/**
 * 锚点追加预算（P0 v2）：historyRatio=0.6 + memoryRatio=0.15 后仍有约 25% 未分配。
 * 追加预算从这块闲置里取，且永远不超过"输入预算 - 系统 - 工具 - 历史"的实际余量；
 * 取不到余量时返回 0（调用方会退回"只保留锚点、裁掉追加"）。
 */
export function resolveAnchorBudgets({
  historyBudget = null, remainingTokens = 0, extraBudgetTokens = 4000, extraKeepTokens = 3000
} = {}) {
  if (historyBudget === null || !Number.isFinite(Number(historyBudget))) {
    return { extraTokens: 0, extraKeepTokens: 0, historyCeiling: null };
  }
  const history = Math.max(0, Number(historyBudget) || 0);
  const available = Math.max(0, (Number(remainingTokens) || 0) - history);
  const extra = Math.min(available, Math.max(0, Number(extraBudgetTokens) || 0));
  const keep = Math.min(extra, Math.max(0, Number(extraKeepTokens) || 0));
  return { extraTokens: extra, extraKeepTokens: keep, historyCeiling: history + extra };
}

/**
 * 共享的"从最新往回装预算"选择核心：窗口选择与 selectRecentByBudget 共用同一套
 * 选择/计费规则（从最新往旧逐项累加，遇到第一项装不下就停止，不跳项）。
 * `costOf(entry, keptFromNewer, index)` 对每个被考察项只调用一次；调用方可借此
 * 缓存格式化/估算结果，避免重复遍历或重复估算。
 *
 * entries 按原顺序（最旧→最新）传入；返回的 kept/keptIndices 保持原顺序。
 * usedTokens/usedCount 是调用方已强制保留的内容，先占用预算/条数额度。
 * maxCount 为 null 时不限制条数。
 */
export function takeRecentWithinBudget(entries, {
  budgetTokens = null, usedTokens = 0, usedCount = 0,
  costOf = () => 0, countOf = () => 1, maxCount = null
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const hasTokenBudget = budgetTokens !== null && budgetTokens !== undefined;
  const hasCountBudget = maxCount !== null && maxCount !== undefined;
  const keptReversed = [];
  const indicesReversed = [];
  const costsReversed = [];
  let tokens = Number.isFinite(usedTokens) ? Math.max(0, usedTokens) : 0;
  let count = Number.isFinite(usedCount) ? Math.max(0, usedCount) : 0;
  let examined = 0;
  let stopped = false;
  for (let index = list.length - 1; index >= 0; index--) {
    const entry = list[index];
    examined += 1;
    const rawCost = Number(costOf(entry, keptReversed.length, index));
    const cost = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
    const rawSize = Number(countOf(entry, index));
    const size = Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : 1;
    if ((hasTokenBudget && tokens + cost > budgetTokens) || (hasCountBudget && count + size > maxCount)) {
      stopped = true;
      break;
    }
    keptReversed.push(entry);
    indicesReversed.push(index);
    costsReversed.push(cost);
    tokens += cost;
    count += size;
  }
  keptReversed.reverse();
  indicesReversed.reverse();
  costsReversed.reverse();
  return {
    kept: keptReversed,
    keptIndices: indicesReversed,
    costs: costsReversed,
    tokens,
    addedTokens: tokens - (Number.isFinite(usedTokens) ? Math.max(0, usedTokens) : 0),
    count,
    stopped,
    examined
  };
}

/**
 * 按 token 预算挑最近对话。保持原顺序；从最旧开始丢，并在文本前加一行
 * 明确省略标记（不总结、不改写）。limit 是旧的条数上限，两者同时生效。
 *
 * @returns {{ lines: string[], messages: object[], dropped: number, tokens: number, omittedNotice: boolean }}
 */
export function selectRecentByBudget(messages, { format, budgetTokens = null, limit = 0 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const cap = limit > 0 ? Math.min(list.length, limit) : list.length;
  const pool = list.slice(list.length - cap);
  if (budgetTokens === null) {
    const lines = pool.map(format);
    return { lines, messages: pool, dropped: list.length - pool.length, tokens: lines.reduce((a, l) => a + estimateTokens(l), 0), omittedNotice: false };
  }
  const linesByIndex = new Map();
  const selected = takeRecentWithinBudget(pool, {
    budgetTokens,
    costOf: (entry, keptFromNewer, index) => {
      const line = format(entry);
      linesByIndex.set(index, line);
      return estimateTokens(line) + (keptFromNewer ? 1 : 0);
    }
  });
  const keep = selected.kept;
  const keptLines = selected.keptIndices.map(index => linesByIndex.get(index));
  const dropped = list.length - keep.length;
  return { lines: keptLines, messages: keep, dropped, tokens: selected.tokens, omittedNotice: dropped > 0 };
}

/**
 * 辅助信息（记忆/语料线索等）按预算裁剪：按行保留，超出时追加省略标记。
 * 返回 { text, tokens, trimmed }；不改变任何原文行。
 */
export function clampTextToBudget(text, budgetTokens, { marker = '…（本节还有内容因预算省略）' } = {}) {
  const value = String(text ?? '');
  if (!value || budgetTokens === null) {
    const tokens = estimateTokens(value);
    return { text: value, tokens, trimmed: false, retainedChars: value.length };
  }
  const totalTokens = estimateTokens(value);
  if (totalTokens <= budgetTokens) return { text: value, tokens: totalTokens, trimmed: false, retainedChars: value.length };
  if (budgetTokens <= 0) return { text: '', tokens: 0, trimmed: true, retainedChars: 0 };
  const markerTokens = estimateTokens(marker);
  const lines = value.split('\n');
  const kept = [];
  let tokens = 0;
  for (const line of lines) {
    const cost = estimateTokens(line) + 1;
    if (tokens + cost + markerTokens > budgetTokens) break;
    kept.push(line);
    tokens += cost;
  }
  if (kept.length === lines.length) return { text: value, tokens: totalTokens, trimmed: false, retainedChars: value.length };
  const out = markerTokens <= budgetTokens ? [...kept, marker].join('\n') : '';
  return { text: out, tokens: estimateTokens(out), trimmed: true, retainedChars: out ? kept.join('\n').length : 0 };
}
