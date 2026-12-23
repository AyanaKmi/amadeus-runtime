// 噪声与成本报告：把订阅库读成"这一周值不值得看、要花多少"的数字。
//
// 需求来自 P0：只记录不推送的阶段，要回答
//   「真实更新几条、误报几条、无变化率多少、有没有源静默失明、每天花多少流量」。
//
// 口径说明（2026-11-18 修正）：
//   - **无变化率** = `sources.not_modified_count / sources.fetch_count`，包含 304 与
//     "200 但块全同"两种；**不能再用 runs 里的 http_status=304 计数**——Steam / BF6 /
//     大多数 JSON 接口根本不返回 ETag，那个比例恒为 0，会让人误判"源没在抓"。
//   - **流量**用 `runs.bytes` 聚合（runStats），按"字节/次 × 每天检查次数"估算每天/每月，
//     而不是把窗口内总量除以窗口天数（窗口里有停机、重启，会低估）。
//
// 纯读：不写库、不清理数据、不发送。CLI 与模拟器共用同一份实现。

/**
 * @param store    openSubscriptionStore 的返回值
 * @param options.dataDir  仅用于展示
 * @param options.days     统计窗口
 */
export function buildNoiseReport(store, { dataDir = '', days = 7, now = new Date() } = {}) {
  const subscriptions = store.list();
  const sinceIso = new Date(now.getTime() - days * 86400000).toISOString();

  const rows = subscriptions.map(subscription => {
    const stats = store.runStats({ subscriptionId: subscription.id, sinceIso });
    const counts = Object.fromEntries(Object.entries(stats.byResult).map(([key, value]) => [key, value.count]));
    const checks = Object.values(counts).reduce((sum, value) => sum + value, 0);
    const okCount = counts.ok ?? 0;
    const bytes = Object.values(stats.byResult).reduce((sum, value) => sum + value.bytes, 0);
    const durationMs = Object.values(stats.byResult).reduce((sum, value) => sum + value.durationMs, 0);
    const bytesPerCheck = okCount ? Math.round(bytes / okCount) : 0;

    const sources = store.listSources(subscription.id);
    const fetchCount = sources.reduce((sum, source) => sum + (source.fetchCount ?? 0), 0);
    const notModifiedCount = sources.reduce((sum, source) => sum + (source.notModifiedCount ?? 0), 0);
    const unchangedRatio = fetchCount ? Number((notModifiedCount / fetchCount).toFixed(3)) : null;

    const intervalSec = Number(subscription.config?.schedule?.intervalSec)
      || Number(subscription.config?.sources?.[0]?.intervalSec)
      || 900;
    const checksPerDay = Math.round(86400 / intervalSec);
    const bytesPerDay = bytesPerCheck * checksPerDay;

    const events = store.listEvents({ subscriptionId: subscription.id, limit: 500 }).items
      .filter(event => event.detectedAt >= sinceIso);

    return {
      id: subscription.id,
      name: subscription.name,
      kind: subscription.kind,
      enabled: subscription.enabled,
      tier: subscription.config?.schedule?.tier ?? '',
      intervalSec,
      checksPerDay,
      networks: (subscription.config?.sources ?? []).map(source => source.network ?? 'direct'),
      checks,
      ok: okCount,
      notModified: counts.not_modified ?? 0,
      unchangedRatio,
      error: counts.error ?? 0,
      anomaly: counts.anomaly ?? 0,
      errorCodes: stats.errors,
      anomalyKinds: stats.anomalies ?? [],
      events: events.length,
      eventsByStatus: events.reduce((acc, event) => {
        acc[event.status] = (acc[event.status] ?? 0) + 1;
        return acc;
      }, {}),
      bytes,
      bytesPerCheck,
      bytesPerDay,
      durationMs,
      suspects: sources.filter(source => source.anomalyState).map(source => ({
        sourceId: source.id,
        adapter: source.adapter,
        anomalyState: source.anomalyState,
        consecutiveFailures: source.consecutiveFailures
      })),
      lastSuccessAt: subscription.lastSuccessAt,
      lastError: subscription.lastError
    };
  });

  return {
    generatedAt: now.toISOString(),
    dataDir,
    windowDays: days,
    totals: {
      subscriptions: rows.length,
      checks: rows.reduce((sum, row) => sum + row.checks, 0),
      events: rows.reduce((sum, row) => sum + row.events, 0),
      errors: rows.reduce((sum, row) => sum + row.error, 0),
      anomalies: rows.reduce((sum, row) => sum + row.anomaly, 0),
      bytesPerDay: rows.reduce((sum, row) => sum + row.bytesPerDay, 0),
      byStatus: store.countByStatus()
    },
    subscriptions: rows
  };
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
}

export function formatNoiseReport(report) {
  const lines = [];
  const pad = (cells, widths) => cells.map((cell, index) => String(cell ?? '').padEnd(widths[index])).join(' ');
  lines.push('');
  lines.push(`订阅噪声报告 · ${report.generatedAt.slice(0, 19).replace('T', ' ')} · 窗口 ${report.windowDays} 天`);
  lines.push(`库：${report.dataDir ? `${report.dataDir}\\subscriptions.db` : '(未指定)'}`);
  lines.push('');
  if (!report.subscriptions.length) {
    lines.push('（没有订阅）先在控制台或 /api/subscriptions 建一条，再回来看。');
    lines.push('');
    return lines.join('\n');
  }
  const widths = [20, 5, 4, 6, 7, 6, 6, 6, 9, 11];
  lines.push(pad(['id', 'kind', '档', '检查', '无变化率', '事件', '错误', '可疑', '流量/天', '网络'], widths));
  lines.push('-'.repeat(widths.reduce((sum, width) => sum + width + 1, 0)));
  for (const row of report.subscriptions) {
    lines.push(pad([
      row.id, row.kind, row.tier, row.checks,
      row.unchangedRatio === null ? '-' : `${Math.round(row.unchangedRatio * 100)}%`,
      row.events, row.error, row.anomaly,
      formatBytes(row.bytesPerDay),
      [...new Set(row.networks)].join(',')
    ], widths));
  }
  lines.push('');
  lines.push(`合计：检查 ${report.totals.checks}，事件 ${report.totals.events}，错误 ${report.totals.errors}，可疑 ${report.totals.anomalies}，估算流量 ${formatBytes(report.totals.bytesPerDay)}/天`);
  lines.push(`事件状态分布：${JSON.stringify(report.totals.byStatus)}`);

  const errorCodes = report.subscriptions.flatMap(row => row.errorCodes.map(item => ({ id: row.id, ...item })));
  if (errorCodes.length) {
    lines.push('');
    lines.push('错误分布：');
    for (const item of errorCodes) lines.push(`  · ${item.id} ${item.code} × ${item.count}`);
  }

  const anomalyKinds = report.subscriptions.flatMap(row => (row.anomalyKinds ?? []).map(item => ({ id: row.id, ...item })));
  if (anomalyKinds.length) {
    lines.push('');
    lines.push('可疑原因分布：');
    for (const item of anomalyKinds) lines.push(`  · ${item.id} ${item.kind} × ${item.count}`);
  }

  const suspects = report.subscriptions.flatMap(row => row.suspects.map(source => ({ id: row.id, ...source })));
  if (suspects.length) {
    lines.push('');
    lines.push('可疑源（可能已经"静默失明"，先修这些）：');
    for (const source of suspects) {
      lines.push(`  · ${source.id} ${source.adapter} → ${source.anomalyState}（连续失败 ${source.consecutiveFailures}）`);
    }
  }

  const silent = report.subscriptions.filter(row => row.checks > 0 && row.events === 0);
  if (silent.length) {
    lines.push('');
    lines.push(`窗口内 0 事件的订阅（${silent.length}）：${silent.map(row => row.id).join(', ')}`);
    lines.push('  → 要么确实没更新，要么源已经抓不到内容；看 无变化率 和 lastSuccessAt 区分。');
  }
  lines.push('');
  return lines.join('\n');
}
