// One decision per triggering message. The accepted decision travels with the batch.
// Pure boundary: no timers, stores, sessions, plugins or network requests.
import { resolveContextTier } from './prompt.js';

/** 转发内容是否是这批触发消息的全部来源（只看显式带 forward 卡片的消息）。 */
function forwardOnly(input) {
  const entries = Array.isArray(input?.triggerEntries) ? input.triggerEntries.filter(Boolean) : [];
  return entries.length > 0 && entries.every((e) => e.forward && typeof e.forward === 'object');
}

/**
 * 合并转发的投递策略（`forward.proactiveReply`）：
 * - 私聊：照常自动回应（`privateAuto`，默认开）；
 * - 群聊：触发批里全是带转发卡片的 AI 原创内容、且没有 @ 时，只有
 *   `proactiveReply.enabled` 才回应，否则按未触发处理（标已读、不调模型）。
 *
 * ⚠️ 这是在通用档位判定之后再加的一道收窄：已被 @、拍一拍、活跃期、私聊、
 *    或批里还有真人发言时，行为完全不变。
 */
export function decideForwardDelivery({ decision, input = {}, cfg = null } = {}) {
  if (!decision?.shouldRespond) return decision;
  const policy = cfg ?? {};
  const enabled = policy.enabled === true;
  const privateAuto = policy.privateAuto !== false;
  const reason = String(decision.reason || '');
  if (input.isPrivate) return privateAuto ? decision : blocked(decision, '转发投递：私聊自动回应已关闭');
  if (input.activeTopic) return decision;
  if (reason === '被艾特' || reason === '拍了拍我') return decision;
  // 只拦"除转发以外没有任何召唤信号"的批次：没有转发卡片、或批里有真人发言时，
  // 这条消息里有没有 @ 都按原逻辑 —— 真人一起说话时转发只是背景。
  // （档位 4「全部响应」不受此收窄，否则等于改变用户显式配置的回应档位。）
  if (reason === '全部响应' || reason === '私聊消息') return decision;
  if (!forwardOnly(input)) return decision;
  return enabled ? decision : blocked(decision, '转发投递：群聊只 @ 时回应');
}

function blocked(decision, reason) {
  return { ...decision, shouldRespond: false, shouldWake: false, suppressedBy: 'forward-proactive-reply', suppressReason: reason };
}

export function decideWake({ activeTopic = null, ...input }) {
  const result = activeTopic
    ? { tier: 3, count: Math.max(0, Number(input.cfg?.historyCount) || 160),
        reason: `活跃期（话题：${activeTopic}）`, shouldRespond: true }
    : resolveContextTier(input);
  const delivered = decideForwardDelivery({
    decision: { ...result, shouldWake: result.shouldRespond, verified: result.shouldRespond, activeTopic },
    input: { ...input, activeTopic },
    cfg: input.forwardPolicy ?? null,
  });
  return Object.freeze(delivered);
}
