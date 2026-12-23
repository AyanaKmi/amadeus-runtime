// Durable atomic file primitives + cross-process file lock (WP10).
//
// Scope: small JSON documents (credentials, lifecycle manifests) and snapshot
// staging helpers. SQLite durability still belongs to db.js/adapter.js.
//
// Contract:
// - writeDurableFileSync: temp file in target directory -> write -> fsync(file)
//   -> rename -> fsync(directory, best effort on Windows). On failure the tmp
//   file is removed; the previous target bytes stay intact.
// - appendDurableSync: append + fsync before returning.
// - withExclusiveFileLockSync: `wx` lock file with owner token + pid; stale
//   locks (dead pid or older than staleMs) are reclaimed; timeout throws
//   code STORAGE_LOCK_TIMEOUT. The critical section must stay synchronous.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const STORAGE_LOCK_TIMEOUT = 'STORAGE_LOCK_TIMEOUT';

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  try { Atomics.wait(sleepCell, 0, 0, Math.max(1, ms)); }
  catch { /* fallback: short spin if Atomics.wait is unavailable */ }
}

export function fsyncDirectorySync(directory) {
  let fd = null;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
    return true;
  } catch (error) {
    // Windows does not expose a portable directory fsync; unsupported errors
    // are expected there. The file fsync + same-directory rename still hold.
    if (process.platform === 'win32') return false;
    throw error;
  } finally {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* best effort */ }
  }
}

export function writeDurableFileSync(file, data, { mode = 0o600, dirMode = null, fsyncDir = true } = {}) {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  if (dirMode !== null) fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  else fs.mkdirSync(dir, { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
    if (fsyncDir) fsyncDirectorySync(dir);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

export function appendDurableSync(file, data, { mode = 0o600, dirMode = null, fsyncDir = true } = {}) {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  const existed = fs.existsSync(target);
  if (dirMode !== null) fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  else fs.mkdirSync(dir, { recursive: true });
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let fd = null;
  try {
    fd = fs.openSync(target, 'a', mode);
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (!existed && fsyncDir) fsyncDirectorySync(dir);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    throw error;
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    // EPERM means the process exists but we cannot signal it: fail closed.
    return true;
  }
}

function tryAcquireLock(lockPath, token, { staleMs, clock, pid }) {
  const body = JSON.stringify({ pid, token, createdAt: clock() });
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    created = true;
    fs.writeSync(fd, `${body}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    return { acquired: true };
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (created) { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } }
    if (error?.code !== 'EEXIST') return { acquired: false, error };
  }
  // Lock exists: inspect owner for stale reclaim.
  let raw = null;
  let stat = null;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
    stat = fs.statSync(lockPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { acquired: false, retry: true };
    return { acquired: false, error };
  }
  let owner = null;
  try { owner = JSON.parse(raw); } catch { owner = null; }
  const age = stat ? Math.max(0, clock() - stat.mtimeMs) : 0;
  const ownerPid = Number(owner?.pid);
  const stale = !owner
    ? age > staleMs
    : (!processAlive(ownerPid) || age > staleMs);
  if (stale) {
    try {
      const again = fs.readFileSync(lockPath, 'utf8');
      if (again === raw) fs.unlinkSync(lockPath);
    } catch { /* another waiter reclaimed it */ }
    return { acquired: false, retry: true };
  }
  return { acquired: false, retry: true };
}

export function withExclusiveFileLockSync(targetFile, fn, {
  timeoutMs = 2000,
  staleMs = 30000,
  clock = Date.now,
  pid = process.pid,
  lockFile = null,
} = {}) {
  if (typeof fn !== 'function') throw new TypeError('withExclusiveFileLockSync requires a function');
  const lockPath = lockFile ? path.resolve(lockFile) : `${path.resolve(targetFile)}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomUUID();
  const startedAt = clock();
  for (;;) {
    const attempt = tryAcquireLock(lockPath, token, { staleMs, clock, pid });
    if (attempt.acquired) break;
    if (attempt.error) throw attempt.error;
    if (clock() - startedAt >= timeoutMs) {
      const error = Object.assign(new Error(`lock timeout after ${timeoutMs}ms: ${lockPath}`), {
        code: STORAGE_LOCK_TIMEOUT, detail: { lockFile: lockPath, timeoutMs },
      });
      throw error;
    }
    sleepSync(10);
  }
  try {
    return fn();
  } finally {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      let owner = null;
      try { owner = JSON.parse(raw); } catch { owner = null; }
      if (owner?.token === token) fs.unlinkSync(lockPath);
    } catch { /* lock already removed/replaced; never delete another owner's lock */ }
  }
}
