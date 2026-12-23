// node:sqlite 适配层：本文件是唯一允许 import 'node:sqlite' 的模块。
//
// 目的：上层（db / transaction / migrations / backup）只依赖这里的薄接口，
// node:sqlite 仍是 experimental，API 变动时只需改这一个文件。
// 参考：storage-target-architecture.md §8 第 3 条。

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let native = null;
let nativeError = null;

/** 懒加载 node:sqlite，失败时保留原因而不是在模块加载期崩溃。 */
function loadNative() {
  if (native || nativeError) return native;
  try {
    native = require('node:sqlite');
  } catch (error) {
    nativeError = error;
    return null;
  }
  return native;
}

/** 运行时的静态能力信息（不打开数据库）。 */
export function runtimeInfo() {
  const mod = loadNative();
  return {
    supported: typeof mod?.DatabaseSync === 'function',
    error: mod ? null : String(nativeError?.message ?? 'node:sqlite unavailable'),
    nodeVersion: process.versions.node,
    electronVersion: process.versions.electron ?? null,
  };
}

/**
 * 探测运行时是否真的能建库、读版本号。
 * 不使用真实业务路径，只开 `:memory:`。
 */
export function probeRuntime() {
  const mod = loadNative();
  const base = runtimeInfo();
  if (!base.supported) return { ...base, sqliteVersion: null };
  let handle = null;
  try {
    handle = new mod.DatabaseSync(':memory:');
    const row = handle.prepare('select sqlite_version() as version').get();
    return { ...base, sqliteVersion: String(row.version) };
  } catch (error) {
    return { ...base, supported: false, sqliteVersion: null, error: String(error?.message ?? error) };
  } finally {
    try { handle?.close(); } catch { /* 探测句柄关闭失败不影响结论 */ }
  }
}

/** 打开底层连接。`timeout` 直接映射 busy_timeout。 */
export function openHandle(file, { readOnly = false, timeout = 0 } = {}) {
  const mod = loadNative();
  if (typeof mod?.DatabaseSync !== 'function') {
    throw new Error('node:sqlite is not available in this runtime');
  }
  return new mod.DatabaseSync(file, { readOnly, timeout });
}

export function isHandleOpen(handle) {
  return Boolean(handle?.isOpen);
}

export function exec(handle, sql) {
  return handle.exec(sql);
}

export function prepare(handle, sql) {
  return handle.prepare(sql);
}

export function closeHandle(handle) {
  return handle.close();
}

/** 在线备份：node:sqlite 的 backup() 是 Promise，必须 await。 */
export function backupTo(handle, destination) {
  const mod = loadNative();
  if (typeof mod?.backup !== 'function') {
    return Promise.reject(new Error('node:sqlite backup() is not available in this runtime'));
  }
  return mod.backup(handle, destination);
}

/** 数据库文件的 SQLite 版本（已打开连接）。 */
export function sqliteVersion(handle) {
  try {
    return String(handle.prepare('select sqlite_version() as version').get().version);
  } catch {
    return null;
  }
}
