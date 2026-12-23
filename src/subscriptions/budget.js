// AI 预算观测：只计数 + 报警，不拦截调用。
// 固定阈值先按产品默认值；后续要调只改这里或配置注入，不改调用链。

export const BUDGET_ALERT_DEFAULTS = Object.freeze({
  subscriptionCalls: 100,
  subscriptionTokens: 150000,
  globalCalls: 2000,
  globalTokens: 3000000,
  warningRatio: 0.8
});

function dayKeyOf(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  const pad = number => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function readCounter(store, key) {
  const state = store.getState?.(key) ?? null;
  return {
    calls: Math.max(0, Number(state?.calls) || 0),
    tokens: Math.max(0, Number(state?.tokens) || 0)
  };
}

function alertOnce(store, key, at) {
  if (store.getState?.(key)) return false;
  store.setState?.(key, { sentAt: at });
  return true;
}

/**
 * 记录一次真实模型调用。返回本轮新触发的报警；同一阈值同一天只报一次。
 * @param {object} input
 * @param {object} input.store
 * @param {string} input.subscriptionId
 * @param {{total_tokens?:number|null}|null} input.usage
 * @param {Date|string} input.now
 * @param {object} input.thresholds
 */
export function recordAnalysisUsage({ store, subscriptionId = '', usage = null, now = new Date(), thresholds = BUDGET_ALERT_DEFAULTS } = {}) {
  if (!store || !subscriptionId) return { alerts: [], usage: { calls: 0, tokens: 0 } };
  const date = now instanceof Date ? now : new Date(now);
  const day = dayKeyOf(date);
  const tokens = Math.max(0, Number(usage?.total_tokens) || 0);
  const subKey = `analysis.usage:sub:${subscriptionId}:${day}`;
  const globalKey = `analysis.usage:global:${day}`;
  const sub = readCounter(store, subKey);
  const global = readCounter(store, globalKey);
  sub.calls += 1; sub.tokens += tokens;
  global.calls += 1; global.tokens += tokens;
  store.setState?.(subKey, { ...sub, updatedAt: date.toISOString() });
  store.setState?.(globalKey, { ...global, updatedAt: date.toISOString() });

  const alerts = [];
  const check = (scope, metric, used, limit, keyPrefix) => {
    if (!Number.isFinite(limit) || limit <= 0) return;
    for (const ratio of [thresholds.warningRatio ?? 0.8, 1]) {
      const threshold = Math.ceil(limit * ratio);
      if (used < threshold) continue;
      const key = `${keyPrefix}:${day}:${metric}:${threshold}`;
      if (alertOnce(store, key, date.toISOString())) {
        alerts.push({ scope, metric, used, limit, threshold, ratio, day });
      }
    }
  };
  check('subscription', 'calls', sub.calls, thresholds.subscriptionCalls, `analysis.alert:sub:${subscriptionId}`);
  check('subscription', 'tokens', sub.tokens, thresholds.subscriptionTokens, `analysis.alert:sub:${subscriptionId}`);
  check('global', 'calls', global.calls, thresholds.globalCalls, 'analysis.alert:global');
  check('global', 'tokens', global.tokens, thresholds.globalTokens, 'analysis.alert:global');
  return { alerts, usage: { calls: sub.calls, tokens: sub.tokens }, global: { calls: global.calls, tokens: global.tokens } };
}

export function formatBudgetAlert({ alerts = [], subscription = null } = {}) {
  if (!alerts.length) return '';
  const label = subscription?.name ? `${subscription.name}（${subscription.id}）` : (subscription?.id ?? '订阅');
  const lines = alerts.map(alert => {
    const metric = alert.metric === 'tokens' ? 'tokens' : '调用次数';
    const scope = alert.scope === 'global' ? '全局' : label;
    return `${scope}：${alert.day} ${metric} ${alert.used} / 阈值 ${alert.threshold}（上限 ${alert.limit}）`;
  });
  return ['订阅 AI 预算提醒（未拦截，仅报警）', ...lines, '如需停止，请手动暂停对应订阅。'].join('\n');
}
