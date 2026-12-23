// Source Health 只读投影（S2-S1）。
//
// 设计约束（与 S2-S0 调查结论一致）：
//   1. **纯函数**：不碰网络、不调模型、不写库；输入是 Store 已经读出的行，输出是契约对象。
//   2. **不新增状态机**：健康由 `subscriptions` + `sources` + 最近一次 `runs` 推导；
//      推导依据写进 `basis`，便于 Owner 看到"为什么这样判定"。
//   3. **四个维度分开**：lifecycle（启停）/ sourceHealth（来源）/ capability（通知资格）/
//      delivery（实际投递）各自成字段，不合并成一个 status。
//   4. **多源不掩盖**：每条 Source 单独给健康，聚合只做"任一源异常即 degraded"。
//   5. **关联等级**：EXACT / INFERRED / UNAVAILABLE；没有持久外键就不冒充精确。

export const SOURCE_HEALTH = Object.freeze({ HEALTHY: 'healthy', DEGRADED: 'degraded', UNKNOWN: 'unknown' });
export const LINKAGE = Object.freeze({ EXACT: 'EXACT', INFERRED: 'INFERRED', UNAVAILABLE: 'UNAVAILABLE' });

const DEFAULT_INTERVAL_SEC = 900;
const STALE_FACTOR = 3;

function toDate(now) {
  if (typeof now === 'function') return new Date(now());
  return now ? new Date(now) : new Date();
}

function intervalSecOf(subscription) {
  const raw = Number(subscription?.config?.schedule?.intervalSec);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_INTERVAL_SEC;
}

/** 单源健康：隔离/DEAD/异常态/连续失败优先；从未抓过 = unknown。 */
export function sourceHealthOf(source) {
  if (!source) return SOURCE_HEALTH.UNKNOWN;
  if (source.healthState === 'quarantined' || source.healthState === 'dead'
    || source.healthState === 'degraded') return SOURCE_HEALTH.DEGRADED;
  if (source.anomalyState || Number(source.anomalyStreak) > 0) return SOURCE_HEALTH.DEGRADED;
  if (Number(source.consecutiveFailures) > 0) return SOURCE_HEALTH.DEGRADED;
  if (!source.lastOkAt && !Number(source.fetchCount)) return SOURCE_HEALTH.UNKNOWN;
  return SOURCE_HEALTH.HEALTHY;
}

/**
 * 订阅级健康投影。
 * @param {object} input.subscription  store.get() 的订阅行
 * @param {object[]} input.sources     store.listSources() 的行
 * @param {object|null} input.lastRun  最近一次 runs 行（可空）
 * @param {Function|Date} input.now
 */
export function deriveHealth({ subscription, sources = [], lastRun = null, now = () => new Date() } = {}) {
  const at = toDate(now);
  const atMs = at.getTime();
  const intervalSec = intervalSecOf(subscription);
  const failureCount = Math.max(0, Number(subscription?.consecutiveFailures) || 0);

  const perSource = sources.map(source => ({
    sourceId: source.sourceId ?? source.id,
    adapter: source.adapter ?? null,
    health: sourceHealthOf(source),
    healthState: source.healthState ?? null,
    anomalyState: source.anomalyState ?? null,
    anomalyStreak: Number(source.anomalyStreak) || 0,
    anomalySince: source.anomalySince ?? null,
    consecutiveFailures: Number(source.consecutiveFailures) || 0,
    failingSince: source.failingSince ?? null,
    fetchCount: Number(source.fetchCount) || 0,
    notModifiedCount: Number(source.notModifiedCount) || 0,
    quarantineReason: source.quarantineReason ?? null,
    quarantineAt: source.quarantineAt ?? null,
    nextProbeAt: source.nextProbeAt ?? null,
    probeAttempts: Number(source.probeAttempts) || 0,
    anomalyAlertedAt: source.anomalyAlertedAt ?? null,
    lastAttemptAt: source.lastAttemptAt ?? null,
    lastAttemptResult: source.lastAttemptResult ?? null,
    lastAttemptCode: source.lastAttemptCode ?? null,
    lastOkAt: source.lastOkAt ?? null,
    // 内容年龄：最近一次真实成功快照的时刻（复用别人快照不算）。
    lastSuccessSnapshotAt: source.lastSuccessSnapshotAt ?? source.lastOkAt ?? null
  }));

  const degradedSources = perSource.filter(source => source.health === SOURCE_HEALTH.DEGRADED).map(source => source.sourceId);
  const lastSuccessMs = Date.parse(subscription?.lastSuccessAt ?? '');
  const hasChecked = Boolean(subscription?.lastCheckAt);
  // 按需订阅不进调度（scheduleMode=on-demand / config.schedule.mode=on-demand）：
  // 3×intervalSec 的"新鲜度"对它们没有意义，否则只要上次手动检查早于 45 分钟
  // 就会被判 stale → degraded，Owner 会长期看到假异常。真实失败仍按
  // anomalyState / consecutiveFailures 判定。
  const onDemand = subscription?.scheduleMode === 'on-demand'
    || subscription?.config?.schedule?.mode === 'on-demand';
  // 与历史 buildHealth 口径一致：没有 lastSuccessAt 视为 stale；有则按 3×间隔判断。
  const stale = !onDemand && (Number.isFinite(lastSuccessMs)
    ? atMs - lastSuccessMs > STALE_FACTOR * intervalSec * 1000
    : hasChecked);

  let health;
  const basis = [];
  if (!hasChecked || !sources.length) {
    health = SOURCE_HEALTH.UNKNOWN;
    basis.push(!hasChecked ? 'never-checked' : 'no-sources');
  } else {
    if (degradedSources.length) {
      health = SOURCE_HEALTH.DEGRADED;
      for (const source of perSource) {
        if (source.health === SOURCE_HEALTH.DEGRADED) {
          basis.push(`source:${source.sourceId}:${
            source.healthState === 'dead' ? `dead=${source.quarantineReason ?? 'unknown'}`
              : source.healthState === 'quarantined' ? `quarantined=${source.quarantineReason ?? 'unknown'}`
                : source.anomalyState ? `anomaly=${source.anomalyState}`
                  : Number(source.anomalyStreak) > 0 ? `anomaly=streak:${source.anomalyStreak}`
                    : source.healthState === 'degraded' ? 'degraded'
                      : `failures=${source.consecutiveFailures}`
          }`);
        }
      }
    }
    if (!degradedSources.length && failureCount > 0) {
      health = SOURCE_HEALTH.DEGRADED;
      basis.push(`failures:${failureCount}`);
    }
    if (!degradedSources.length && failureCount === 0 && stale) {
      health = SOURCE_HEALTH.DEGRADED;
      basis.push('stale');
    }
    if (health !== SOURCE_HEALTH.DEGRADED) health = SOURCE_HEALTH.HEALTHY;
    if (health === SOURCE_HEALTH.HEALTHY) basis.push(onDemand ? 'freshness:on-demand' : 'freshness:ok');
  }
  if (lastRun) basis.push(`last-run:${lastRun.result}${lastRun.errorCode ? `(${lastRun.errorCode})` : ''}`);
  if (subscription?.autoPausedReason) basis.push(`auto-paused:${subscription.autoPausedReason}`);

  // 历史兼容：state 保持 S1 的三值（paused/degraded/active），供既有 /health 消费方使用。
  const state = subscription?.enabled === false
    ? 'paused'
    : (failureCount >= 3 || stale || perSource.some(source => source.anomalyState
      || source.healthState === 'quarantined' || source.healthState === 'dead'))
      ? 'degraded'
      : 'active';

  const ratio = sources.length
    ? sources.reduce((sum, source) => {
      const fetchCount = Number(source.fetchCount) || 0;
      return sum + (fetchCount ? (Number(source.notModifiedCount) || 0) / fetchCount : 0);
    }, 0) / sources.length
    : 0;

  return {
    id: subscription?.id ?? null,
    state,
    health,
    basis,
    // P2 最小版：自动退役的可见证据（只暂停，原因码稳定；人工 resume 后清空）。
    autoPaused: subscription?.autoPausedReason
      ? { reason: subscription.autoPausedReason, at: subscription.autoPausedAt ?? null }
      : null,
    consecutiveFailures: failureCount,
    lastSuccessAt: subscription?.lastSuccessAt ?? null,
    lastCheckAt: subscription?.lastCheckAt ?? null,
    lastError: subscription?.lastError ?? null,
    notModifiedRatio: Number(ratio.toFixed(3)),
    nextCheckAt: subscription?.nextCheckAt ?? null,
    nextNormalCheckAt: subscription?.nextNormalCheckAt ?? null,
    lastRun: lastRun ? runProjection(lastRun) : null,
    sources: perSource
  };
}

/** 运行行的对外投影：只给诊断需要的字段，不暴露请求头/正文。 */
export function runProjection(run) {
  if (!run) return null;
  return {
    id: run.id ?? null,
    sourceId: run.sourceId ?? null,
    result: run.result ?? null,
    httpStatus: run.httpStatus ?? null,
    bytes: run.bytes ?? null,
    durationMs: run.durationMs ?? null,
    errorCode: run.errorCode ?? null,
    errorMessage: run.errorMessage ?? null,
    startedAt: run.startedAt ?? null,
    endedAt: run.endedAt ?? null
  };
}

/** 事件行的最小投影（诊断列表用；完整证据仍从 /events 读）。 */
export function eventProjection(event) {
  if (!event) return null;
  return {
    id: event.id ?? null,
    subscriptionId: event.subscriptionId ?? null,
    sourceId: event.sourceId ?? null,
    type: event.type ?? null,
    status: event.status ?? null,
    detectedAt: event.detectedAt ?? null,
    decisionCode: event.decisionCode ?? null,
    deliveryDecisionCode: event.deliveryDecisionCode ?? null,
    deliverySnapshotId: event.deliverySnapshotId ?? null,
    // P0：历史行没有关联字段时显式 null，不做时间近似。
    runId: event.runId ?? null,
    snapshotId: event.snapshotId ?? null,
    subscriptionRevision: event.subscriptionRevision ?? null,
    modelMode: event.modelMode ?? null,
    producer: event.producer ?? null,
    attempts: Number(event.attempts) || 0,
    notifiedAt: event.notifiedAt ?? null,
    receipt: event.deliveryReceipt ?? null
  };
}

/**
 * run ↔ event 关联等级。
 * P0 起事件有持久 `run_id`：同 id → EXACT；id 明确不同 → UNAVAILABLE。
 * 历史行（run_id=NULL）才回退到"同 source + detectedAt 落在 run 时间窗内 → INFERRED"；
 * 时间相近不足以冒充精确。
 */
export function linkageOf(run, event) {
  if (!run || !event) return LINKAGE.UNAVAILABLE;
  if (run.sourceId && event.sourceId && run.sourceId !== event.sourceId) return LINKAGE.UNAVAILABLE;
  if (event.runId && run.id) {
    return String(event.runId) === String(run.id) ? LINKAGE.EXACT : LINKAGE.UNAVAILABLE;
  }
  const start = Date.parse(run.startedAt ?? '');
  const end = Date.parse(run.endedAt ?? run.startedAt ?? '');
  const detected = Date.parse(event.detectedAt ?? '');
  if (![start, end, detected].every(Number.isFinite)) return LINKAGE.UNAVAILABLE;
  if (detected < start - 1000 || detected > end + 1000) return LINKAGE.UNAVAILABLE;
  return LINKAGE.INFERRED;
}

/**
 * 批量总览投影（纯函数）。
 * @param {object} input
 * @param {object[]} input.subscriptions
 * @param {Map<string, object[]>} input.sourcesBySubscription
 * @param {Map<string, object>} input.latestRunBySubscription
 * @param {Map<string, object>} input.latestEventBySubscription
 * @param {(subscription:object) => object|null} input.capabilityOf
 */
export function projectOverview({
  subscriptions = [], sourcesBySubscription = new Map(), latestRunBySubscription = new Map(),
  latestEventBySubscription = new Map(), capabilityOf = () => null, now = () => new Date()
} = {}) {
  const at = toDate(now);
  const items = subscriptions.map(subscription => {
    const sources = sourcesBySubscription.get(subscription.id) ?? [];
    const lastRun = latestRunBySubscription.get(subscription.id) ?? null;
    const lastEvent = latestEventBySubscription.get(subscription.id) ?? null;
    const health = deriveHealth({ subscription, sources, lastRun, now: at });
    let capability = null;
    try { capability = capabilityOf(subscription) ?? null; } catch { capability = null; }
    return {
      subscriptionId: subscription.id,
      name: subscription.name,
      kind: subscription.kind,
      lifecycle: {
        enabled: subscription.enabled !== false,
        scheduleMode: subscription.scheduleMode ?? 'scheduled',
        state: subscription.enabled === false ? 'paused' : 'active',
        // P2 最小版：自动退役原因（null = 不是自动停的）。
        autoPaused: health.autoPaused
      },
      adapters: [...new Set(sources.map(source => source.adapter).filter(Boolean))],
      sourceHealth: { state: health.health, basis: health.basis, degradedSources: health.sources.filter(s => s.health === 'degraded').map(s => s.sourceId) },
      sources: health.sources,
      capability,
      lastCheckedAt: health.lastCheckAt,
      lastSuccessAt: health.lastSuccessAt,
      nextCheckAt: health.nextCheckAt,
      consecutiveFailures: health.consecutiveFailures,
      lastError: health.lastError,
      latestRun: runProjection(lastRun),
      latestEvent: eventProjection(lastEvent),
      latestDeliveryOutcome: lastEvent?.deliveryReceipt ?? null,
      linkage: {
        runToEvent: linkageOf(lastRun, lastEvent),
        eventToDelivery: lastEvent?.deliveryReceipt ? LINKAGE.EXACT : LINKAGE.UNAVAILABLE
      }
    };
  });
  return { items, count: items.length, generatedAt: at.toISOString() };
}
