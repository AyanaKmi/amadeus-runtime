// 调度器：只服务"订阅检查"，不做通用定时器。
//
// 与项目里既有调度的关系（设计 §4.2 硬边界）：
//   - reminders 负责"到点提醒我"，CycleRun 负责"周期性整理"，两者都不做外部源抓取；
//   - 本调度器只回答一个问题：哪条订阅的 next_check_at 到期了。
//
// 三条护栏（设计 §6.2）：
//   1. 全局并发 ≤ limit（默认 4），每 host 并发 ≤ 1；
//   2. 间隔抖动 0.85–1.15，避免整点精确请求；
//   3. 连续失败按指数退避，上限 6 小时。

import { intervalFor, nextAt } from './schedule-policy.js';
import { canStart, needsReschedule, nextDelayMs, scanDue, startupSpread, subscriptionHosts } from './scheduler-plan.js';

export function createScheduler({ store, check, now = () => Date.now(), log = () => {}, concurrency = 2, jitter = 0.15 } = {}) {
  let running = false;
  let timer = null;
  let active = 0;
  let stopped = false;
  let lastTickAt = 0;
  let scanCursor = null;
  const pageSize = Math.max(1, concurrency * 4);
  const scanBudget = pageSize * 4;
  const hostBusy = new Set();
  // 正在检查的订阅：next_check_at 要等检查结束才重排，这期间再 tick 会重复抓同一条
  // （实测 bf6 在一个 1.2s 的检查里被连抓两次）。按订阅 id 去重，host 去重不够用 ——
  // 没有 url 的源（如 bf6 战报）根本没 host 可占。
  const inFlight = new Set();
  // 在途检查 Promise：stop() 需要等它们收尾，之后模块才能安全关闭独立 SQLite。
  const pending = new Set();

  async function tick() {
    if (stopped) return;
    lastTickAt = Date.now();
    const result = scanDue({
      fetchDue: (limit, cursor) => store.due(limit, cursor),
      tryStart: startCheck,
      concurrency, active, scanCursor, scanBudget, pageSize
    });
    scanCursor = result.scanCursor;
    if (running) scheduleNext();
    return { scanned: result.scanned, started: result.started, slots: result.slots };
  }

  function startCheck(subscription) {
    const hosts = subscriptionHosts(subscription);
    if (!canStart({ id: subscription.id, hosts }, { inFlight, busyHosts: hostBusy })) return false;
    hosts.forEach(host => hostBusy.add(host));
    inFlight.add(subscription.id);
    active += 1;
    // 正常路径由 service 用同一套 schedule-policy 写回下一次时间（未来时刻）。
    // 这里只在"检查抛错 / 注入的替身没写回"时兜底推进——否则 next_check_at 停在过去，
    // 同一个 tick 会反复取到它，形成紧循环。
    const task = Promise.resolve()
      .then(() => check(subscription))
      .catch(error => log(`[subscriptions] 检查失败 ${subscription.id}: ${error?.message ?? error}`))
      .finally(() => {
        active -= 1;
        inFlight.delete(subscription.id);
        hosts.forEach(host => hostBusy.delete(host));
        if (!stopped) rescheduleIfDue(subscription.id);
        pending.delete(task);
      });
    pending.add(task);
    return true;
  }

  function rescheduleIfDue(id) {
    if (stopped) return;
    try {
      const fresh = store.get(id);
      const at = now();
      if (needsReschedule(fresh, at)) {
        store.setNextCheckAt({ id: fresh.id, nextCheckAt: nextAt(fresh, at, jitter) });
      }
    } catch (error) {
      log(`[subscriptions] 重排下次检查失败 ${id}: ${error?.message ?? error}`);
    }
  }

  function scheduleNext() {
    if (stopped) return;
    // 手动 runOnce 与定时器共享同一调度器：重排前清掉旧定时器，避免重复定时器累积。
    if (timer) { clearTimeout(timer); timer = null; }
    const nextDueAt = store.nextDueAt();
    // 定时器延迟与 store.nextDueAt 的墙钟一致，沿用 Date.now()（不是注入的调度时钟 now()）。
    timer = setTimeout(() => { timer = null; tick(); }, nextDelayMs({ nextDueAt, nowMs: Date.now() }));
    timer.unref?.();
  }

  return {
    start() {
      if (running) return;
      running = true;
      stopped = false;
      scanCursor = null;
      // 启动后先把"已经逾期"的订阅分散到未来 5 分钟内，避免重启瞬间全量轰炸。
      // 只动启用且按计划调度的订阅；按需订阅不参与轮询；只写 next_check_at，不碰 revision。
      const at = now();
      const overdue = store.list({ enabled: true }).filter(subscription =>
        !subscription.deletedAt
        && subscription.scheduleMode !== 'on-demand'
        && subscription.config?.schedule?.mode !== 'on-demand'
        && Date.parse(subscription.nextCheckAt) <= at);
      const spread = startupSpread(overdue, at);
      overdue.forEach((subscription, index) => {
        store.setNextCheckAt({ id: subscription.id, nextCheckAt: spread[index].spreadAt });
      });
      scheduleNext();
    },
    stop() {
      stopped = true;
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
      // 同步清理定时器；有在途检查时返回 drain Promise，调用方可等待后关库。
      if (!pending.size) return null;
      return Promise.allSettled([...pending]).then(() => undefined);
    },
    drain() { return Promise.allSettled([...pending]).then(() => undefined); },
    runOnce: tick,
    get running() { return running; },
    get active() { return active; },
    get lastTickAt() { return lastTickAt; },
    nextAt: (subscription, from = now()) => nextAt(subscription, from, jitter),
    intervalFor: (subscription, from = now()) => intervalFor(subscription, from)
  };
}
