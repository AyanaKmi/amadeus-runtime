// 有界未读扫描：用 local id 游标分页读取未读消息，避免固定探测上限截断触发。
// 扫描只读不消费；调用方在每批之间让出事件循环并复核任务资格，确认有效后再 drain。
// Pure scan boundary: no timers, sessions, model calls or writes.

export const WAKE_SCAN_BATCH_SIZE = 500;

export function defaultWakeScanYield() {
  if (typeof setImmediate === 'function') {
    return new Promise((resolve) => setImmediate(resolve));
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function pageFrom(store, chatKey, afterId, limit, beforeId = Infinity) {
  if (typeof store?.peekUnreadAfter === 'function') {
    const page = store.peekUnreadAfter(chatKey, afterId, limit, beforeId);
    return (Array.isArray(page) ? page : [])
      .filter((entry) => Number(entry?.id) > afterId && Number(entry?.id) <= beforeId);
  }
  // Compatibility for legacy test doubles without the cursor API.
  const legacy = store?.peekUnread?.(chatKey, limit);
  return (Array.isArray(legacy) ? legacy : [])
    .filter((entry) => Number(entry?.id) > afterId && Number(entry?.id) <= beforeId)
    .slice(0, limit);
}

/**
 * Scan unread entries in local-id order with a stable cursor.
 *
 * Modes:
 * - verified: the batch is known to contain a trigger; a finite floor locates
 *   the earliest unread message at/after that floor across all pages.
 * - active: always respond; boundary is the earliest unread entry.
 * - unverified mechanical backlog: decide each entry once in page order until
 *   the first accepted trigger; its timestamp is the batch boundary.
 *
 * @param {object} options
 * @param {object} options.store ChatStore-like unread reader
 * @param {string} options.chatKey
 * @param {number} [options.batchSize]
 * @param {boolean} [options.verified]
 * @param {boolean} [options.active]
 * @param {number} [options.floorTs]
 * @param {number|null} [options.highWaterId] 本次扫描快照的 local id 上界（含）
 * @param {number|null} [options.beforeId] highWaterId 的别名
 * @param {(entry:object) => object|null} [options.decide]
 * @param {() => string|null} [options.checkInvalid]
 * @param {() => Promise<void>} [options.yieldControl]
 * @returns {Promise<{invalid:string|null,empty:boolean,scanned:number,pages:number,hasTrigger:boolean,batchFloorTs:number,decision:object|null,highWaterId:number|null}>}
 */
export async function scanWakeUnread({
  store,
  chatKey,
  batchSize = WAKE_SCAN_BATCH_SIZE,
  verified = false,
  active = false,
  floorTs = Infinity,
  highWaterId = null,
  beforeId = null,
  decide = null,
  checkInvalid = null,
  yieldControl = defaultWakeScanYield,
} = {}) {
  const limit = Math.max(1, Number(batchSize) || WAKE_SCAN_BATCH_SIZE);
  const yieldNow = typeof yieldControl === 'function' ? yieldControl : defaultWakeScanYield;
  const rawHighWater = highWaterId != null ? highWaterId : beforeId;
  const maxLocalId = rawHighWater != null && Number.isFinite(Number(rawHighWater))
    ? Number(rawHighWater)
    : Infinity;
  const effectiveHighWaterId = Number.isFinite(maxLocalId) ? maxLocalId : null;
  const invalidNow = () => {
    const reason = checkInvalid ? checkInvalid() : null;
    return reason || null;
  };
  const state = {
    invalid: null,
    empty: true,
    scanned: 0,
    pages: 0,
    hasTrigger: false,
    batchFloorTs: Infinity,
    decision: null,
    highWaterId: effectiveHighWaterId,
  };

  if (active && !verified) {
    await yieldNow();
    const invalidBefore = invalidNow();
    if (invalidBefore) return { ...state, invalid: invalidBefore };
    const page = pageFrom(store, chatKey, 0, 1, maxLocalId);
    const invalidAfter = invalidNow();
    if (invalidAfter) return { ...state, invalid: invalidAfter };
    state.pages = 1;
    const first = page.find((entry) => entry && Number.isFinite(Number(entry.id)));
    if (!first) return state;
    state.empty = false;
    state.scanned = 1;
    state.hasTrigger = true;
    state.batchFloorTs = Number(first.ts);
    if (decide) {
      const result = decide(first);
      if (result) state.decision = { ...result, sourceEntryId: first.id };
    }
    return state;
  }

  if (verified) {
    state.hasTrigger = true;
    if (!Number.isFinite(floorTs)) {
      // 无明确下界时沿用 drainUnread 全量取批语义；只需知道是否存在未读，
      // 不为边界计算加载全部历史。
      await yieldNow();
      const invalidBefore = invalidNow();
      if (invalidBefore) return { ...state, invalid: invalidBefore };
      const page = pageFrom(store, chatKey, 0, 1, maxLocalId);
      const invalidAfter = invalidNow();
      if (invalidAfter) return { ...state, invalid: invalidAfter };
      state.pages = 1;
      state.empty = page.length === 0;
      state.scanned = page.length ? 1 : 0;
      return state;
    }

    let cursor = 0;
    let minInWindowTs = Infinity;
    let inWindowCount = 0;
    while (true) {
      await yieldNow();
      const invalidBefore = invalidNow();
      if (invalidBefore) return { ...state, invalid: invalidBefore };
      const page = pageFrom(store, chatKey, cursor, limit, maxLocalId);
      const invalidAfter = invalidNow();
      if (invalidAfter) return { ...state, invalid: invalidAfter };
      state.pages += 1;
      if (!page.length) return state;

      let nextCursor = cursor;
      for (const entry of page) {
        const id = Number(entry?.id);
        if (!Number.isFinite(id) || id <= nextCursor) continue;
        nextCursor = id;
        state.scanned += 1;
        state.empty = false;
        const ts = Number(entry?.ts);
        if (Number.isFinite(ts) && ts >= floorTs) {
          inWindowCount += 1;
          if (ts < minInWindowTs) minInWindowTs = ts;
        }
      }
      if (nextCursor <= cursor) return state;
      cursor = nextCursor;
      if (inWindowCount > 0) state.batchFloorTs = minInWindowTs;
      if (cursor >= maxLocalId || page.length < limit) return state;
    }
  }

  let cursor = 0;
  while (true) {
    await yieldNow();
    const invalidBefore = invalidNow();
    if (invalidBefore) return { ...state, invalid: invalidBefore };
    const page = pageFrom(store, chatKey, cursor, limit, maxLocalId);
    const invalidAfter = invalidNow();
    if (invalidAfter) return { ...state, invalid: invalidAfter };
    state.pages += 1;
    if (!page.length) return state;

    let nextCursor = cursor;
    for (const entry of page) {
      const id = Number(entry?.id);
      if (!Number.isFinite(id) || id <= nextCursor) continue;
      nextCursor = id;
      state.scanned += 1;
      state.empty = false;
      const result = decide ? decide(entry) : null;
      if (result?.shouldWake) {
        state.hasTrigger = true;
        state.batchFloorTs = Number(entry.ts);
        state.decision = { ...result, sourceEntryId: entry.id };
        return state;
      }
    }
    if (nextCursor <= cursor) return state;
    cursor = nextCursor;
    if (cursor >= maxLocalId || page.length < limit) return state;
  }
}
