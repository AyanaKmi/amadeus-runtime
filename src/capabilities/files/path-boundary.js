// Stateless path and file-identity primitives shared by file/media domains.
//
// Narrow contract:
// - No configuration reads, no authorization decisions, no TTL/quota/business policy.
// - Callers keep their own authorization, own error codes (map PATH_* errors) and
//   own lifecycle rules.
// - Directory checks validate every ancestor (lstat: real directory, never a
//   symlink/junction), reject Windows-unsafe segments, and verify realpath identity.
// - Regular-file reads use lstat + O_NOFOLLOW + pre/post handle identity checks
//   (dev/ino/size/mtime/ctime, nlink=1) and re-check directory boundaries.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';

export const PATH_CODES = Object.freeze({
  UNSAFE: 'PATH_UNSAFE',
  UNSAFE_NAME: 'PATH_UNSAFE_NAME',
  NOT_REGULAR: 'PATH_NOT_REGULAR',
  TOO_LARGE: 'PATH_TOO_LARGE',
  CHANGED: 'PATH_CHANGED',
});

export class PathBoundaryError extends Error {
  constructor(code, detail = null) {
    super(code);
    this.name = 'PathBoundaryError';
    this.code = code;
    if (detail) this.detail = detail;
  }
}

export function isPathBoundaryError(error) {
  return error instanceof PathBoundaryError
    || (typeof error?.code === 'string' && error.code.startsWith('PATH_'));
}

const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;
const INVALID_NAME_CHARS = /[\x00-\x1f\x7f<>:"/\\|?*]/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const WIN = process.platform === 'win32';

export function isWindowsReservedName(name) {
  return RESERVED_WINDOWS_NAME.test(String(name ?? ''));
}

/**
 * Validate a single file/directory name. Rejects empty, over-long, control or
 * shell-unsafe characters, path separators, ADS colon, trailing dot/space and
 * Windows reserved device names. Pure string check; never touches the disk.
 */
export function rejectWindowsUnsafeName(name, { maxLength = 255 } = {}) {
  if (typeof name !== 'string' || !name || name.length > maxLength || name.trim() !== name
    || INVALID_NAME_CHARS.test(name) || /[. ]$/.test(name)
    || name === '.' || name === '..' || isWindowsReservedName(name)) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE_NAME);
  }
  return name;
}

function assertSegment(part) {
  if (!part || part === '.' || part === '..' || part.includes(':') || CONTROL_CHARS.test(part)) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  if (WIN && (/[. ]$/.test(part) || isWindowsReservedName(part))) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
}

function assertLeafName(name) {
  if (!name || name === '.' || name === '..' || name.includes(':') || CONTROL_CHARS.test(name)
    || (WIN && (/[. ]$/.test(name) || isWindowsReservedName(name)))) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
}

/** Validate and normalize an absolute local path (rejects UNC/device/ADS/control chars). */
export function normalizeAbsolutePath(target) {
  if (typeof target !== 'string' || !target || CONTROL_CHARS.test(target)) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  if (!path.isAbsolute(target) || target.startsWith('\\\\') || target.startsWith('//')) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  if (WIN && !/^[A-Za-z]:[\\/]/.test(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  if (target.replace(/^[A-Za-z]:/, '').includes(':')) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  return path.resolve(target);
}

/** Strict containment: target is inside root (not equal to root). */
export function within(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string' || !root || !target) return false;
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** True when target equals root or is nested inside root. */
export function contains(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string' || !root || !target) return false;
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** True when two roots are equal or one contains the other. */
export function overlaps(left, right) {
  return contains(left, right) || contains(right, left);
}

/**
 * Resolve a relative path (single or nested) strictly under root. Rejects
 * absolute paths, drive/UNC prefixes, empty/`.`/`..` segments, ADS, and
 * Windows-unsafe segments. Pure string validation (no disk I/O).
 */
export function resolveWithin(root, relative, { allowRoot = false } = {}) {
  const base = normalizeAbsolutePath(root);
  if (typeof relative !== 'string' || !relative || relative.length > 1024 || CONTROL_CHARS.test(relative)) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  if (relative.startsWith('/') || relative.startsWith('\\') || /^[A-Za-z]:/.test(relative)) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  const segments = relative.split(/[\\/]/);
  if (!segments.length || segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  for (const segment of segments) assertSegment(segment);
  const target = path.resolve(base, ...segments);
  if (within(base, target)) return target;
  if (allowRoot && path.relative(base, target) === '') return target;
  throw new PathBoundaryError(PATH_CODES.UNSAFE);
}

function rootAndParts(resolved) {
  const root = path.parse(resolved).root;
  return { root, parts: resolved.slice(root.length).split(path.sep).filter(Boolean) };
}

/**
 * Validate every ancestor of target: each existing segment must be a real
 * directory (never a symlink/junction), and the final target realpath must
 * match. When create=true, missing segments are created with mode 0o700.
 * ENOENT is rethrown unchanged when the target is missing and create=false
 * (or allowMissing=true returns the lexical resolved path after validating
 * the ancestors that do exist).
 */
export async function resolveRealRoot(target, { create = false, allowMissing = false } = {}) {
  const resolved = normalizeAbsolutePath(target);
  const { root, parts } = rootAndParts(resolved);
  let current = root;
  for (const part of parts) {
    assertSegment(part);
    current = path.join(current, part);
    let stat;
    try {
      stat = await fsp.lstat(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (!create) {
        if (allowMissing) return resolved;
        throw error;
      }
      try { await fsp.mkdir(current, { mode: 0o700 }); }
      catch (mkdirError) { if (mkdirError?.code !== 'EEXIST') throw mkdirError; }
      stat = await fsp.lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  const real = await fsp.realpath(resolved);
  if (path.relative(resolved, real) !== '') throw new PathBoundaryError(PATH_CODES.UNSAFE);
  return resolved;
}

/** Synchronous variant of resolveRealRoot (for sync domain APIs). */
export function resolveRealRootSync(target, { create = false, allowMissing = false } = {}) {
  const resolved = normalizeAbsolutePath(target);
  const { root, parts } = rootAndParts(resolved);
  let current = root;
  for (const part of parts) {
    assertSegment(part);
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (!create) {
        if (allowMissing) return resolved;
        throw error;
      }
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (mkdirError) { if (mkdirError?.code !== 'EEXIST') throw mkdirError; }
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  const real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  if (path.relative(resolved, real) !== '') throw new PathBoundaryError(PATH_CODES.UNSAFE);
  return resolved;
}

/** Check a directory and all ancestors; target must exist unless create=true. */
export async function checkedDirectory(target, { create = false } = {}) {
  return resolveRealRoot(target, { create, allowMissing: false });
}

export function checkedDirectorySync(target, { create = false } = {}) {
  return resolveRealRootSync(target, { create, allowMissing: false });
}

export function isRegularFileStat(stat) {
  return Boolean(stat) && typeof stat.isFile === 'function' && stat.isFile()
    && !(typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) && stat.nlink === 1;
}

export function sameFileIdentity(before, after) {
  return Boolean(before && after) && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

/** lstat a regular, non-symlink, single-link leaf. ENOENT is rethrown unchanged. */
export async function regularFileStat(target, { maxBytes = Infinity } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  assertLeafName(path.basename(target));
  const stat = await fsp.lstat(target);
  if (!isRegularFileStat(stat)) throw new PathBoundaryError(PATH_CODES.NOT_REGULAR);
  if (stat.size > maxBytes) throw new PathBoundaryError(PATH_CODES.TOO_LARGE);
  return stat;
}

export function regularFileStatSync(target, { maxBytes = Infinity } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  assertLeafName(path.basename(target));
  const stat = fs.lstatSync(target);
  if (!isRegularFileStat(stat)) throw new PathBoundaryError(PATH_CODES.NOT_REGULAR);
  if (stat.size > maxBytes) throw new PathBoundaryError(PATH_CODES.TOO_LARGE);
  return stat;
}

/**
 * Read a regular file under checked ancestors with O_NOFOLLOW and pre/post
 * identity checks. Missing files throw the raw ENOENT error; unsafe/link/size
 * /replacement failures throw PathBoundaryError (TOO_LARGE / NOT_REGULAR /
 * UNSAFE / CHANGED).
 */
export async function readRegularFile(target, { maxBytes = Infinity } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  const dir = path.dirname(target);
  await checkedDirectory(dir);
  const before = await regularFileStat(target, { maxBytes });
  const handle = await fsp.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = await handle.stat();
    if (!isRegularFileStat(opened) || !sameFileIdentity(before, opened)) {
      throw new PathBoundaryError(PATH_CODES.CHANGED);
    }
    if (opened.size > maxBytes) throw new PathBoundaryError(PATH_CODES.TOO_LARGE);
    const buffer = Buffer.alloc(opened.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    await checkedDirectory(dir);
    const leaf = await fsp.lstat(target);
    const after = await handle.stat();
    if (!isRegularFileStat(leaf) || !isRegularFileStat(after) || !sameFileIdentity(opened, leaf)
      || !sameFileIdentity(opened, after) || count !== opened.size
      || path.relative(target, await fsp.realpath(target)) !== '') {
      throw new PathBoundaryError(PATH_CODES.CHANGED);
    }
    return buffer.subarray(0, count);
  } finally {
    await handle.close();
  }
}

/** Synchronous variant of readRegularFile (same checks and error semantics). */
export function readRegularFileSync(target, { maxBytes = Infinity } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  const dir = path.dirname(target);
  checkedDirectorySync(dir);
  const before = regularFileStatSync(target, { maxBytes });
  const fd = fs.openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!isRegularFileStat(opened) || !sameFileIdentity(before, opened)) {
      throw new PathBoundaryError(PATH_CODES.CHANGED);
    }
    if (opened.size > maxBytes) throw new PathBoundaryError(PATH_CODES.TOO_LARGE);
    const buffer = Buffer.alloc(opened.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const bytesRead = fs.readSync(fd, buffer, count, buffer.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    checkedDirectorySync(dir);
    const leaf = fs.lstatSync(target);
    const after = fs.fstatSync(fd);
    const real = fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
    if (!isRegularFileStat(leaf) || !isRegularFileStat(after) || !sameFileIdentity(opened, leaf)
      || !sameFileIdentity(opened, after) || count !== opened.size
      || path.relative(target, real) !== '') {
      throw new PathBoundaryError(PATH_CODES.CHANGED);
    }
    return buffer.subarray(0, count);
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/**
 * Create a new file exclusively (wx) under checked ancestors. EEXIST is
 * rethrown unchanged so callers can implement their own busy/retry semantics.
 */
export async function createExclusiveFile(target, data, { mode = 0o600, sync = false } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  assertLeafName(path.basename(target));
  await checkedDirectory(path.dirname(target));
  const handle = await fsp.open(target, 'wx', mode);
  try {
    await handle.writeFile(data);
    if (sync) await handle.sync();
  } finally {
    await handle.close();
  }
}

export function createExclusiveFileSync(target, data, { mode = 0o600, sync = false } = {}) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  assertLeafName(path.basename(target));
  checkedDirectorySync(path.dirname(target));
  const fd = fs.openSync(target, 'wx', mode);
  try {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    let written = 0;
    while (written < payload.length) {
      written += fs.writeSync(fd, payload, written, payload.length - written);
    }
    if (sync) fs.fsyncSync(fd);
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/** Remove a fixed regular leaf after re-validating directory + leaf identity. */
export async function unlinkRegularFile(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  const dir = path.dirname(target);
  await checkedDirectory(dir);
  const before = await regularFileStat(target);
  const after = await fsp.lstat(target);
  if (!isRegularFileStat(after) || !sameFileIdentity(before, after)) {
    throw new PathBoundaryError(PATH_CODES.CHANGED);
  }
  await checkedDirectory(dir);
  await fsp.unlink(target);
}

export function unlinkRegularFileSync(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  const dir = path.dirname(target);
  checkedDirectorySync(dir);
  const before = regularFileStatSync(target);
  const after = fs.lstatSync(target);
  if (!isRegularFileStat(after) || !sameFileIdentity(before, after)) {
    throw new PathBoundaryError(PATH_CODES.CHANGED);
  }
  checkedDirectorySync(dir);
  fs.unlinkSync(target);
}
