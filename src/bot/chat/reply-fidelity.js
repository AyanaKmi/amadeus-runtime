// 回复保真：核对"模型说做了什么"与"工具说做了什么"。
//
// 为什么需要：2026-12-07 的实例里，x_subscribe 明确返回"本群已经有同一份内容的订阅…
// 没有重复创建"（state=reused-existing），同一轮的回复却写成"我改成代理出口重新挂了一遍"。
// 工具输出就在上下文里，模型仍然把否定态升级成了完成态——这类改写会让用户以为问题已修复，
// 从而不再复查（那次订阅实际仍为 direct，两次抓取都超时）。
//
// 设计约束：
//   - 纯函数，不读会话、不发消息；只回答"这一轮该不该记一条冲突"。
//   - **只记录不拦截**（MVP）：先攒命中率，确认没有误伤再决定是否改写回复。
//   - 不返回回复原文，只返回动作类别与 state，避免把聊天内容复制进证据表。

export const MUTATION_STATES = Object.freeze(['created', 'updated', 'deleted', 'reused-existing', 'unchanged', 'failed']);

// 工具明确表示"没有产生变更"的状态。只有出现其中之一，才需要核对完成态措辞。
const NOOP_STATES = new Set(['reused-existing', 'unchanged', 'failed']);

// 完成态措辞 → 需要哪个 state 才能成立。宁可用固定词表，也不做语义推断。
const CLAIM_RULES = Object.freeze([
  { kind: 'deletion', needs: 'deleted', pattern: /(?:已|已经)(?:删除|取消|撤销)(?:了|掉)?|删掉了/ },
  { kind: 'update', needs: 'updated', pattern: /(?:已|已经)(?:重新(?:挂|建|订阅)|改|修改|更新|调整|切换|设置|换成)|改成|换成了|重新挂(?:上|了)/ },
  { kind: 'creation', needs: 'created', pattern: /(?:已|已经)(?:新建|创建|建好|订阅|挂上|加上)|订阅(?:好了|完成)/ }
]);

/**
 * @param {{ toolStates?: Array<{ name?: string, state?: string }>, texts?: string[] }} input
 * @returns {{ states: string[], conflicts: Array<{ kind: string, needs: string }> }}
 */
export function evaluateReplyFidelity({ toolStates = [], texts = [] } = {}) {
  const states = toolStates.map(item => item?.state).filter(state => MUTATION_STATES.includes(state));
  if (!states.length) return { states, conflicts: [] };
  const has = new Set(states);
  if (!states.some(state => NOOP_STATES.has(state))) return { states, conflicts: [] };

  const conflicts = [];
  const seen = new Set();
  for (const text of texts) {
    const source = String(text ?? '');
    if (!source) continue;
    for (const rule of CLAIM_RULES) {
      if (has.has(rule.needs)) continue;
      if (!rule.pattern.test(source)) continue;
      const key = `${rule.kind}:${rule.needs}`;
      if (seen.has(key)) continue;
      seen.add(key);
      conflicts.push({ kind: rule.kind, needs: rule.needs });
    }
  }
  return { states, conflicts };
}
