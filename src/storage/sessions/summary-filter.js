// 会话列表的服务端筛选（P5-C2）。只在只读查询里使用，不改变权限边界。
//
// 标签映射必须与共享运行状态展示的 STATUS / ABORT 保持一致：
// 旧页面的关键词搜索匹配 "chatKey + trigger + status + statusText"，其中
// statusText = 中文状态标签（aborted 时还拼接中止原因标签）。服务端只做同样的
// 子串匹配，不引入新的搜索语义。

export const SESSION_STATUS_LABELS = {
  waiting: '等待中', running: '运行中', done: '已完成', partial: '部分完成', noreply: '未回复',
  error: '失败', sent: '已发送', aborted: '已中止', discarded: '已丢弃', cancelled: '已取消', deleted: '已删除',
};

export const SESSION_ABORT_LABELS = {
  'bot-stopped': '机器人停止或重启', 'bot-paused': '机器人暂停', 'self-muted': '机器人被禁言',
  'model-unset': '未设置模型', 'no-unread': '触发消息已不在未读', 'user-abort': '手动中止',
  'agent-aborted': '运行中中止', 'chat-already-running': '该会话已在运行',
  'privacy-changed': '隐私或授权已变化', 'private-memory-source-changed': '跨会话记忆来源已变化',
  'private-memory-source-unavailable': '跨会话记忆来源不可用', 'private-memory-state-unavailable': '跨会话记忆授权无法确认',
  'private-memory-pending-review': '跨会话记忆待身份复核', 'shared-memory-source-changed': '共享记忆来源已变化',
  'shared-memory-target-out-of-scope': '共享记忆目标超出范围', 'shared-memory-pending-review': '共享记忆待身份复核',
  'group-share-revoked': '群记忆分享已撤销', 'share-state-unavailable': '共享记忆授权无法确认',
};

const MAX_Q = 120;

/** 归一化筛选参数：任何非法值都退回“不过滤”，不抛错（旧调用方无此参数）。 */
export function normalizeSummaryFilter(input) {
  const { scope, q } = input || {};
  const normalizedScope = scope === 'group' || scope === 'private' ? scope : 'all';
  const text = String(q ?? '').trim().slice(0, MAX_Q).toLowerCase();
  return { scope: normalizedScope, q: text };
}

export function hasSummaryFilter(filter) {
  return Boolean(filter && (filter.scope !== 'all' || filter.q));
}

/** 稳定签名：游标只在同一筛选条件下有效。 */
export function summaryFilterSignature(filter) {
  const f = normalizeSummaryFilter(filter);
  return `${f.scope}:${f.q}`;
}

/** 关键词命中的状态/中止原因：把中文标签还原成原始值，再交给 SQL。 */
function labelMatches(text, labels) {
  if (!text) return [];
  return Object.entries(labels).filter(([, label]) => label.toLowerCase().includes(text)).map(([key]) => key);
}

/**
 * 生成 SQL 片段与参数（不含表名前缀）。返回 { sql, params }；
 * sql 为空串表示不过滤。调用方负责把 sql 拼进 where 子句。
 */
export function buildSummaryWhere(filter) {
  const f = normalizeSummaryFilter(filter);
  const clauses = [];
  const params = [];
  if (f.scope === 'group') clauses.push("chat_key like 'group:%'");
  else if (f.scope === 'private') clauses.push("chat_key like 'private:%'");
  if (f.q) {
    const like = `%${f.q}%`;
    const statuses = new Set(labelMatches(f.q, SESSION_STATUS_LABELS));
    const reasons = labelMatches(f.q, SESSION_ABORT_LABELS);
    const parts = ['lower(chat_key) like ?', 'lower(trigger_summary) like ?', 'lower(status) like ?', 'lower(abort_reason) like ?'];
    params.push(like, like, like, like);
    if (statuses.size) {
      parts.push(`status in (${[...statuses].map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    if (reasons.size) {
      parts.push(`abort_reason in (${[...reasons].map(() => '?').join(',')})`);
      params.push(...reasons);
    }
    clauses.push(`(${parts.join(' or ')})`);
  }
  return { sql: clauses.length ? clauses.join(' and ') : '', params };
}

/** 内存行筛选：给未落库的活会话 / JSON 回退用，语义与 SQL 片段一致。 */
export function matchesSummaryRow(row, filter) {
  const f = normalizeSummaryFilter(filter);
  const key = String(row?.chatKey ?? row?.chat_key ?? '');
  if (f.scope === 'group' && !key.startsWith('group:')) return false;
  if (f.scope === 'private' && !key.startsWith('private:')) return false;
  if (!f.q) return true;
  const status = String(row?.status ?? '');
  const reason = String(row?.abortReason ?? row?.abort_reason ?? '');
  const haystack = [
    key,
    String(row?.trigger ?? row?.trigger_summary ?? ''),
    status,
    SESSION_STATUS_LABELS[status] || '',
    reason,
    SESSION_ABORT_LABELS[reason] || '',
  ].join(' ').toLowerCase();
  return haystack.includes(f.q);
}
