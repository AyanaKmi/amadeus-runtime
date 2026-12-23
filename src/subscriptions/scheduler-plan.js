// 调度计划：只做纯决策，不读写数据库、不创建定时器、不发起抓取。
//
// scheduler.js 负责把这里的决策接到真实 store/check/定时器上；
// 这里只回答：哪些 host 互斥、启动时如何分散逾期项、当前能否启动、
// 一轮扫描如何处理游标/预算/公平性、下一次定时器延迟多少。
// 与 schedule-policy.js 的分工：后者回答"下一次什么时候检查"（间隔/窗口/退避），
// 本模块回答"调度器这一轮怎么做"。

export const STARTUP_SPREAD_MS = 300_000;
export const MIN_TIMER_DELAY_MS = 250;
export const IDLE_RETRY_MS = 30_000;
export const MAX_TIMER_DELAY_MS = 60_000;
export const TIMER_MARGIN_MS = 10;

function addUrlHost(hosts, value) {
  if (!value) return;
  try { hosts.add(new URL(value).host); } catch { /* 非法 URL 在校验期已拒 */ }
}

// 单条源实际会访问的 host：显式 URL 优先保留，并补齐无 URL / 平台源的内置默认 host。
export function sourceHosts(source) {
  const hosts = new Set();
  addUrlHost(hosts, source?.url);
  switch (source?.adapter) {
    case 'steam-news-api': hosts.add('api.steampowered.com'); break;
    case 'github-release': hosts.add('api.github.com'); break;
    case 'battlefield6-matches': hosts.add('api.battlefield6tracker.com'); break;
    case 'live-status':
      hosts.add(String(source.platform ?? 'bilibili').toLowerCase() === 'douyu'
        ? 'open.douyucdn.cn' : 'api.live.bilibili.com');
      break;
    case 'bilibili-dynamic': hosts.add('api.bilibili.com'); break;
    case 'mediawiki': addUrlHost(hosts, source.api); break;
    default: break;
  }
  return hosts;
}

export function subscriptionHosts(subscription) {
  const hosts = new Set();
  for (const source of subscription?.config?.sources ?? []) {
    for (const host of sourceHosts(source)) hosts.add(host);
  }
  return hosts;
}

// 启动后把"已经逾期"的订阅分散到未来 5 分钟内，避免重启瞬间全量轰炸。
export function startupSpread(overdue, nowMs) {
  return overdue.map((subscription, index) => ({
    id: subscription.id,
    spreadAt: new Date(nowMs + Math.round((index + 1) * (STARTUP_SPREAD_MS / (overdue.length + 1)))).toISOString()
  }));
}

export function canStart({ id, hosts }, { inFlight, busyHosts }) {
  if (inFlight.has(id)) return false;
  for (const host of hosts) {
    if (busyHosts.has(host)) return false;
  }
  return true;
}

export function needsReschedule(subscription, nowMs) {
  return Boolean(subscription) && !(Date.parse(subscription.nextCheckAt) > nowMs);
}

export function nextDelayMs({ nextDueAt, nowMs }) {
  const waitMs = nextDueAt ? Math.max(MIN_TIMER_DELAY_MS, Date.parse(nextDueAt) - nowMs) : IDLE_RETRY_MS;
  // +10ms 余量，避免"算到同一毫秒但比较用的是 <= 且 iso 截断"造成空转
  return Math.min(waitMs + TIMER_MARGIN_MS, MAX_TIMER_DELAY_MS);
}

// 一轮到期扫描的纯决策：按 pageSize/scanBudget 翻页，按游标续扫，
// 通过 tryStart 回调尝试占用并发/主机名额（返回 true 表示已启动）。
// 全量扫完（短页）时游标归零；预算耗尽时保留游标，下一轮接着往后扫。
export function scanDue({ fetchDue, tryStart, concurrency, active, scanCursor, scanBudget, pageSize }) {
  const resuming = scanCursor !== null;
  let cursor = scanCursor;
  let scanned = 0;
  let started = 0;
  const slots = Math.max(0, concurrency - active);
  let activeCount = active;
  while (activeCount < concurrency && scanned < scanBudget) {
    const limit = Math.min(pageSize, scanBudget - scanned);
    const due = fetchDue(limit, cursor);
    let processed = 0;
    scanned += due.length;
    for (const subscription of due) {
      if (activeCount >= concurrency) break;
      cursor = { nextCheckAt: subscription.nextCheckAt, id: subscription.id };
      processed += 1;
      if (tryStart(subscription)) {
        started += 1;
        activeCount += 1;
      }
    }
    if (processed === due.length && due.length < limit) {
      cursor = null;
      break;
    }
  }
  // Normal ticks start at the oldest due row. After a budget-limited scan,
  // continue toward the end until the cursor wraps, even across full ticks.
  if (!resuming && scanned < scanBudget && activeCount >= concurrency) cursor = null;
  return { scanCursor: cursor, scanned, started, slots };
}
