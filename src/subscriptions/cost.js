// 成本台账：每条订阅每天/每月花多少流量、每天检查多少次、事件产出率，
// 并给出"把间隔改成 X 之后会花多少"的投影。
//
// 为什么单独一层：抓取不是免费的——60s 档抓一个 57 KB 的 JSON 就是 ~82 MB/天。
// 这个模块只做计算，不做拦截；要不要限额由配置（subscriptions.budget）与调用方决定。
//
// 口径：
//   - bytesPerCheck 用 runs.bytes 的均值（窗口内），没有成功样本时退化为 0；
//   - bytesPerDay = bytesPerCheck × (86400 / intervalSec)，按"参数"算而不是按窗口总量除天数，
//     避免把停机/重启时间算成"省流量"；
//   - 投影只改间隔，不改源本身的响应大小。

const JITTER = 1.0; // 投影按标称间隔算，不含 0.85–1.15 抖动

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
}

function bytesPerDayAt(bytesPerCheck, intervalSec) {
  const interval = Math.max(10, Number(intervalSec) || 900);
  return Math.round(bytesPerCheck * (86400 / interval) * JITTER);
}

export function buildCostReport(store, { days = 7, now = new Date(), intervals = [300, 900, 1800, 3600, 21600], budget = {} } = {}) {
  const sinceIso = new Date(now.getTime() - days * 86400000).toISOString();
  const subscriptions = store.list();

  const rows = subscriptions.map(subscription => {
    const stats = store.runStats({ subscriptionId: subscription.id, sinceIso });
    const ok = stats.byResult.ok ?? { count: 0, bytes: 0, durationMs: 0 };
    const errorCount = stats.byResult.error?.count ?? 0;
    const checks = Object.values(stats.byResult).reduce((sum, item) => sum + item.count, 0);
    const bytesPerCheck = ok.count ? Math.round(ok.bytes / ok.count) : 0;
    const intervalSec = Number(subscription.config?.schedule?.intervalSec)
      || Number(subscription.config?.sources?.[0]?.intervalSec)
      || 900;
    const events = store.listEvents({ subscriptionId: subscription.id, limit: 500 }).items
      .filter(event => event.detectedAt >= sinceIso).length;

    return {
      id: subscription.id,
      adapter: (subscription.config?.sources ?? []).map(source => source.adapter).join(','),
      intervalSec,
      checks,
      ok: ok.count,
      errors: errorCount,
      errorRate: checks ? Number((errorCount / checks).toFixed(3)) : 0,
      bytesPerCheck,
      bytesPerDay: bytesPerDayAt(bytesPerCheck, intervalSec),
      bytesPerMonth: bytesPerDayAt(bytesPerCheck, intervalSec) * 30,
      cpuMsPerCheck: ok.count ? Math.round(ok.durationMs / ok.count) : 0,
      events,
      eventsPerDay: days > 0 ? Number((events / days).toFixed(2)) : 0,
      projections: intervals.map(candidate => ({
        intervalSec: candidate,
        bytesPerDay: bytesPerDayAt(bytesPerCheck, candidate),
        checksPerDay: Math.round(86400 / candidate)
      }))
    };
  });

  const totals = {
    subscriptions: rows.length,
    bytesPerDay: rows.reduce((sum, row) => sum + row.bytesPerDay, 0),
    bytesPerMonth: rows.reduce((sum, row) => sum + row.bytesPerMonth, 0),
    checksPerDay: rows.reduce((sum, row) => sum + Math.round(86400 / row.intervalSec), 0),
    events: rows.reduce((sum, row) => sum + row.events, 0)
  };
  const maxBytesPerDay = Number(budget.maxBytesPerDay) || 0;
  const maxChecksPerDay = Number(budget.maxChecksPerDay) || 0;
  totals.budget = {
    maxBytesPerDay,
    maxChecksPerDay,
    overBytes: maxBytesPerDay > 0 && totals.bytesPerDay > maxBytesPerDay,
    overChecks: maxChecksPerDay > 0 && totals.checksPerDay > maxChecksPerDay
  };

  return { generatedAt: now.toISOString(), windowDays: days, intervals, totals, subscriptions: rows };
}

export function formatCostReport(report) {
  const lines = [];
  const pad = (cells, widths) => cells.map((cell, index) => String(cell ?? '').padEnd(widths[index])).join(' ');
  lines.push('');
  lines.push(`订阅成本台账 · 窗口 ${report.windowDays} 天`);
  lines.push('');
  const widths = [20, 22, 8, 10, 11, 11, 10, 9];
  lines.push(pad(['id', 'adapter', '间隔', '字节/次', '字节/天', '字节/月', '耗时/次', '事件/天'], widths));
  lines.push('-'.repeat(widths.reduce((sum, width) => sum + width + 1, 0)));
  for (const row of report.subscriptions) {
    lines.push(pad([
      row.id, row.adapter, `${Math.round(row.intervalSec)}s`,
      formatBytes(row.bytesPerCheck), formatBytes(row.bytesPerDay), formatBytes(row.bytesPerMonth),
      `${row.cpuMsPerCheck}ms`, row.eventsPerDay
    ], widths));
  }
  lines.push('');
  lines.push(`合计：约 ${formatBytes(report.totals.bytesPerDay)}/天（${formatBytes(report.totals.bytesPerMonth)}/月）· 每天 ${report.totals.checksPerDay} 次检查 · 窗口内事件 ${report.totals.events}`);
  lines.push('');
  lines.push('间隔 → 流量投影（只改间隔，不改源响应大小）：');
  for (const candidate of report.intervals) {
    const perSub = report.subscriptions
      .map(row => `${row.id}=${formatBytes(row.projections.find(item => item.intervalSec === candidate)?.bytesPerDay ?? 0)}/天`)
      .join('  ');
    lines.push(`  ${String(candidate).padStart(5)}s  ${perSub}`);
  }
  lines.push('');
  return lines.join('\n');
}
