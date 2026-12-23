// 进程内存储计数器（无依赖，避免 errors.js ↔ observability.js 循环引用）。
//
// 只记录「本进程发生过什么」，不做持久化、不启动定时任务：
// - busy：SQLITE_BUSY / SQLITE_LOCKED 归类次数（S3b-P0 观测项）；
// - busyRetries：备份/事务层显式重试成功的次数；
// - failures：按基础设施码分类的失败次数；
// - openDatabases：当前打开的连接数（用于发现连接泄漏）。
//
// 计数器跨进程不累计是刻意选择：跨进程历史由 storage_metrics / storage_events
// 承载（core@3），进程内计数只解释「现在这一轮发生了什么」。

const MAX_CODE_KEYS = 64;

const state = {
  since: Date.now(),
  busy: 0,
  busyRetries: 0,
  failures: 0,
  failuresByCode: Object.create(null),
  openDatabases: 0,
  lastBusyAt: null,
  lastFailure: null,
  checkpoints: 0,
  backups: 0,
  restores: 0,
};

function bump(code) {
  if (Object.keys(state.failuresByCode).length < MAX_CODE_KEYS || Object.hasOwn(state.failuresByCode, code)) {
    state.failuresByCode[code] = (state.failuresByCode[code] ?? 0) + 1;
  }
}

/** 记录一次 SQLite 失败（只认基础设施码，业务错误不计入）。 */
export function noteStorageFailure(code, detail = null) {
  if (!code) return;
  state.failures += 1;
  bump(code);
  if (code === 'STORAGE_BUSY') {
    state.busy += 1;
    state.lastBusyAt = Date.now();
  }
  state.lastFailure = { code, at: Date.now(), detail };
}

export function noteBusyRetry(outcome = 'ok') {
  if (outcome === 'ok') state.busyRetries += 1;
}

export function noteCheckpoint() { state.checkpoints += 1; }
export function noteBackup() { state.backups += 1; }
export function noteRestore() { state.restores += 1; }

export function noteDatabaseOpened() { state.openDatabases += 1; }
export function noteDatabaseClosed() { state.openDatabases = Math.max(0, state.openDatabases - 1); }

/** 快照（调用方拿到的是拷贝，不能反改内部状态）。 */
export function storageCounters() {
  return {
    since: state.since,
    busy: state.busy,
    busyRetries: state.busyRetries,
    failures: state.failures,
    failuresByCode: { ...state.failuresByCode },
    openDatabases: state.openDatabases,
    lastBusyAt: state.lastBusyAt,
    lastFailure: state.lastFailure ? { ...state.lastFailure } : null,
    checkpoints: state.checkpoints,
    backups: state.backups,
    restores: state.restores,
  };
}

/** 仅测试使用：重置计数器（不影响已经写入 storage_metrics 的历史）。 */
export function resetStorageCounters() {
  state.since = Date.now();
  state.busy = 0;
  state.busyRetries = 0;
  state.failures = 0;
  state.failuresByCode = Object.create(null);
  state.openDatabases = 0;
  state.lastBusyAt = null;
  state.lastFailure = null;
  state.checkpoints = 0;
  state.backups = 0;
  state.restores = 0;
}
