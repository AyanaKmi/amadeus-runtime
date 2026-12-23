// Public JSON memory repository adapter.
// Keeps the historical per-chat/per-member JSON layout as a host persistence
// adapter for the shared memory core (./store.js); business rules live there.
//
// Contract parity: the public adapter implements the same repository surface as
// the SQLite MemoryRepository (members, profiles, update state, impression
// history/contents, identity refs, verify/counts). Auxiliary state lives in the
// existing per-chat _meta.json so member files, legacy migration and backups
// keep their historical layout.
//
// Storage safety: chat directories and member filenames are derived with
// reversible lowercase encodings (or legacy numeric names for compatibility),
// never from untrusted separators. Every constructed path is validated to stay
// inside dataDir/memory, and symlink/junction entries are skipped rather than
// followed.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getConfig, getDataDir } from '../../runtime/public-config.js';
import { derivedVisible, parseStoredProvenance } from '../context-scope/application/derived.js';
import { contentDigest, normalizeImpressions, memberKeyFor, legacyMemberKeyFor } from './model.js';
import {
  PATH_CODES,
  PathBoundaryError,
  rejectWindowsUnsafeName,
  within,
  contains,
} from '../../capabilities/files/path-boundary.js';

const commitWrite = new AsyncLocalStorage();
// Matches the public SQLite repository default (platform placeholder chosen by
// the public export; explicit callers can still pass any platform).
const DEFAULT_PLATFORM = 'example';

const INVALID_MEMBER_KEY = 'JSON_MEMORY_INVALID_MEMBER_KEY';
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const MAX_CHAT_DIR_NAME_LENGTH = 120;
const MAX_MEMBER_FILE_STEM_LENGTH = 100;
const MAX_MEMBER_KEY_LENGTH = 200;
const WIN_CASE_INSENSITIVE = process.platform === 'win32';

function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** Lowercase RFC4648 base32 without padding (reversible for arbitrary UTF-8). */
function encodeBase32Lower(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
    value &= bits > 0 ? (1 << bits) - 1 : 0;
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32Lower(text) {
  if (typeof text !== 'string' || !text) return null;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of text) {
    const index = BASE32_ALPHABET.indexOf(ch);
    if (index < 0) return null;
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
      value &= bits > 0 ? (1 << bits) - 1 : 0;
    }
  }
  if (bits > 0 && value !== 0) return null; // non-canonical padding bits
  return Buffer.from(bytes);
}

function isNumericChatKey(chatKey) {
  return /^(group|private):[0-9]+$/.test(String(chatKey));
}

function legacyChatDirName(chatKey) {
  return String(chatKey).replace(/[^a-z0-9_]/gi, '_');
}

function chatDirName(chatKey) {
  const key = String(chatKey);
  const numeric = /^(group|private):([0-9]+)$/.exec(key);
  if (numeric) return `${numeric[1]}_${numeric[2]}`;
  const encoded = `ck_${encodeBase32Lower(key)}`;
  if (encoded.length <= MAX_CHAT_DIR_NAME_LENGTH) return encoded;
  return `ckh_${sha256Hex(key)}`;
}

function sameFileName(left, right) {
  return WIN_CASE_INSENSITIVE
    ? String(left).toLowerCase() === String(right).toLowerCase()
    : String(left) === String(right);
}

function sameResolvedPath(left, right) {
  return WIN_CASE_INSENSITIVE
    ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right);
}

function memberKeyForRecord(raw, fileKey) {
  const uid = String(raw?.userId ?? '').trim();
  const name = String(raw?.name ?? '').trim();
  if (uid || name) return memberKeyFor(uid, raw?.name);
  return fileKey;
}

function invalidMemberKeyError(reason, cause = null) {
  return Object.assign(new Error('Invalid memory memberKey'), {
    code: INVALID_MEMBER_KEY,
    reason: String(reason || 'invalid'),
    ...(cause ? { cause } : {}),
  });
}

/** Validate a logical memberKey before it can influence any lookup path. */
function validateMemberKey(value) {
  const key = String(value ?? '');
  if (!key) throw invalidMemberKeyError('empty');
  if (key.length > MAX_MEMBER_KEY_LENGTH) throw invalidMemberKeyError('too-long');
  if (key !== key.trim()) throw invalidMemberKeyError('whitespace');
  if (key.includes('..')) throw invalidMemberKeyError('dot-dot');
  if (key.startsWith('/') || key.startsWith('\\') || /^[A-Za-z]:/.test(key) || path.isAbsolute(key)) {
    throw invalidMemberKeyError('absolute');
  }
  try {
    rejectWindowsUnsafeName(key, { maxLength: MAX_MEMBER_KEY_LENGTH });
  } catch (error) {
    throw invalidMemberKeyError(error?.code || 'unsafe-name', error);
  }
  return key;
}

function normalizeProvidedMemberKey(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!text || !text.trim()) return '';
  if (text !== text.trim()) throw invalidMemberKeyError('whitespace');
  return validateMemberKey(text);
}

function resolveInputMemberKey({ memberKey, userId, name }) {
  const provided = normalizeProvidedMemberKey(memberKey);
  if (provided) return provided;
  return validateMemberKey(memberKeyFor(userId, name));
}

function memberFileNameFor({ userId = '', name = '', memberKey = '' } = {}) {
  const uid = String(userId ?? '').trim();
  const nm = String(name ?? '').trim();
  const key = String(memberKey ?? '').trim();
  let fileName;
  if (uid) {
    if (/^\d+$/.test(uid)) {
      fileName = uid.length <= MAX_MEMBER_FILE_STEM_LENGTH
        ? `${uid}.json`
        : `mh_${sha256Hex(`uid:${uid}`)}.json`;
    } else {
      const stem = `m_${encodeBase32Lower(uid)}`;
      fileName = stem.length <= MAX_MEMBER_FILE_STEM_LENGTH
        ? `${stem}.json`
        : `mh_${sha256Hex(`uid:${uid}`)}.json`;
    }
  } else if (nm) {
    const stem = `n_${encodeBase32Lower(nm)}`;
    fileName = stem.length <= MAX_MEMBER_FILE_STEM_LENGTH
      ? `${stem}.json`
      : `nh_${sha256Hex(`name:${nm}`)}.json`;
  } else {
    const validated = validateMemberKey(key || memberKeyFor('', ''));
    const stem = `k_${encodeBase32Lower(validated)}`;
    fileName = stem.length <= MAX_MEMBER_FILE_STEM_LENGTH
      ? `${stem}.json`
      : `kh_${sha256Hex(`key:${validated}`)}.json`;
  }
  try {
    rejectWindowsUnsafeName(fileName);
  } catch (error) {
    throw invalidMemberKeyError(error?.code || 'unsafe-filename', error);
  }
  return fileName;
}

function metaChatKeyHint(rawMeta) {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return null;
  const hints = [];
  const add = (value) => {
    if (typeof value === 'string' && value) hints.push(value);
  };
  add(rawMeta.chatKey);
  add(rawMeta.updateState?.chatKey);
  if (Array.isArray(rawMeta.history) && rawMeta.history.length) add(rawMeta.history[0]?.chatKey);
  if (Array.isArray(rawMeta.refs) && rawMeta.refs.length) add(rawMeta.refs[0]?.chatKey);
  if (rawMeta.profiles && typeof rawMeta.profiles === 'object' && !Array.isArray(rawMeta.profiles)) {
    for (const profile of Object.values(rawMeta.profiles)) {
      if (profile?.chatKey) {
        add(String(profile.chatKey));
        break;
      }
    }
  }
  return hints.length ? hints[0] : null;
}

function decodeEncodedChatDirName(dirName, rawMeta = null) {
  if (dirName.startsWith('ck_')) {
    const payload = dirName.slice(3);
    if (!payload) return { chatKey: null, kind: 'encoded', issue: 'chat-dir-invalid-encoding' };
    const bytes = decodeBase32Lower(payload);
    if (!bytes) return { chatKey: null, kind: 'encoded', issue: 'chat-dir-invalid-encoding' };
    const key = bytes.toString('utf8');
    if (!Buffer.from(key, 'utf8').equals(bytes)
      || encodeBase32Lower(key) !== payload
      || isNumericChatKey(key)
      || chatDirName(key) !== dirName) {
      return { chatKey: null, kind: 'encoded', issue: 'chat-dir-invalid-encoding' };
    }
    const metaKey = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
      && typeof rawMeta.chatKey === 'string' ? rawMeta.chatKey : '';
    if (metaKey && metaKey !== key) return { chatKey: key, kind: 'encoded', issue: 'chat-key-meta-mismatch' };
    return { chatKey: key, kind: 'encoded', issue: null };
  }
  if (dirName.startsWith('ckh_')) {
    const hex = dirName.slice(4);
    if (!/^[0-9a-f]{64}$/.test(hex)) return { chatKey: null, kind: 'hashed', issue: 'chat-dir-invalid-encoding' };
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
      return { chatKey: null, kind: 'hashed', issue: 'chat-key-meta-missing' };
    }
    const metaKey = typeof rawMeta.chatKey === 'string' ? rawMeta.chatKey : '';
    if (!metaKey) return { chatKey: null, kind: 'hashed', issue: 'chat-key-meta-missing' };
    if (sha256Hex(metaKey) !== hex) return { chatKey: null, kind: 'hashed', issue: 'chat-key-meta-mismatch' };
    if (chatDirName(metaKey) !== dirName) return { chatKey: null, kind: 'hashed', issue: 'chat-key-meta-mismatch' };
    return { chatKey: metaKey, kind: 'hashed', issue: null };
  }
  return null;
}

function classifyChatDirName(dirName, rawMeta = null) {
  const numeric = /^(group|private)_([0-9]+)$/.exec(dirName);
  if (numeric) {
    const chatKey = `${numeric[1]}:${numeric[2]}`;
    const metaKey = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
      && typeof rawMeta.chatKey === 'string' ? rawMeta.chatKey : '';
    if (metaKey && metaKey !== chatKey) return { chatKey, kind: 'numeric', issue: 'chat-key-meta-mismatch' };
    return { chatKey, kind: 'numeric', issue: null };
  }
  const encoded = decodeEncodedChatDirName(dirName, rawMeta);
  if (encoded) return encoded;
  const hint = metaChatKeyHint(rawMeta);
  if (hint) return { chatKey: hint, kind: 'legacy', issue: 'legacy-chat-key-conflict' };
  return { chatKey: null, kind: 'legacy', issue: null };
}

function safeChild(root, name) {
  rejectWindowsUnsafeName(name);
  const rootResolved = path.resolve(root);
  const target = path.resolve(rootResolved, name);
  if (!within(rootResolved, target)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  return target;
}

function trySafeChild(root, name) {
  try { return safeChild(root, name); } catch { return null; }
}

function assertStrictWithin(root, target) {
  const rootResolved = path.resolve(root);
  const targetResolved = path.resolve(target);
  if (!within(rootResolved, targetResolved)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  return targetResolved;
}

function lstatIfExists(target) {
  try { return fs.lstatSync(target); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

function lstatSafe(target) {
  try { return fs.lstatSync(target); } catch { return null; }
}

function isRealDirectory(target) {
  const stat = lstatSafe(target);
  return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
}

function isRegularFile(target) {
  const stat = lstatSafe(target);
  return Boolean(stat && stat.isFile() && !stat.isSymbolicLink());
}

function ensureSafeDirectory(root, dirPath) {
  const rootResolved = path.resolve(root);
  const targetResolved = path.resolve(dirPath);
  if (!contains(rootResolved, targetResolved)) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  let rootStat = lstatIfExists(rootResolved);
  if (!rootStat) {
    fs.mkdirSync(rootResolved, { recursive: true, mode: 0o700 });
    rootStat = fs.lstatSync(rootResolved);
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  const rel = path.relative(rootResolved, targetResolved);
  if (!rel) return rootResolved;
  const parts = rel.split(path.sep).filter(Boolean);
  let current = rootResolved;
  for (const part of parts) {
    rejectWindowsUnsafeName(part);
    current = path.join(current, part);
    let stat = lstatIfExists(current);
    if (!stat) {
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if (error?.code !== 'EEXIST') throw error; }
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new PathBoundaryError(PATH_CODES.UNSAFE);
  }
  return targetResolved;
}

function readJsonDetailed(file, root) {
  let target;
  try { target = assertStrictWithin(root, file); } catch { return { status: 'unsafe' }; }
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error', error };
  }
  if (stat.isSymbolicLink()) return { status: 'symlink', stat };
  if (!stat.isFile()) return { status: 'not-file', stat };
  try {
    let text = fs.readFileSync(target, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return { status: 'invalid', stat };
    return { status: 'ok', value: parsed, stat };
  } catch {
    return { status: 'invalid', stat };
  }
}

function readJson(file, fallback, root = null) {
  if (root) {
    const result = readJsonDetailed(file, root);
    return result.status === 'ok' ? result.value : fallback;
  }
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file, value, root = null) {
  const context = commitWrite.getStore();
  if (context) context.authority.assertScope(context.scope);
  let target = path.resolve(String(file));
  if (root) {
    target = assertStrictWithin(root, file);
    ensureSafeDirectory(root, path.dirname(target));
    const existing = lstatIfExists(target);
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
      throw new PathBoundaryError(PATH_CODES.UNSAFE);
    }
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 1), 'utf8');
    if (context) context.authority.commit(context.scope, () => fs.renameSync(tmp, target));
    else fs.renameSync(tmp, target);
  } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* leftover temp is not committed data */ } }
}

function unlinkRegularFileSafe(root, file) {
  let target;
  try { target = assertStrictWithin(root, file); } catch { return false; }
  const stat = lstatSafe(target);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  try { fs.unlinkSync(target); return true; } catch { return false; }
}

function removeTreeNoFollow(root, target) {
  const resolved = assertStrictWithin(root, target);
  const visit = (current) => {
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
      throw error;
    }
    if (stat.isSymbolicLink()) { fs.unlinkSync(current); return; }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(current)) visit(path.join(current, name));
      fs.rmdirSync(current);
      return;
    }
    fs.unlinkSync(current);
  };
  visit(resolved);
}

function readSetFor(chatKey, readSet) {
  return String(chatKey ?? '').startsWith('group:') ? null : readSet;
}

function entryVisible(entry, readSet) {
  if (!readSet || readSet.mode === 'all') return true;
  return derivedVisible({
    crossScope: entry?.crossScope === true,
    scopeId: entry?.scopeId ?? null,
    scopeIds: entry?.scopeIds ?? null,
  }, readSet);
}

function hasScopeTag(entry) {
  return entry?.crossScope === true
    || String(entry?.scopeId ?? '').trim() !== ''
    || (Array.isArray(entry?.scopeIds) && entry.scopeIds.length > 0);
}

/** Read-side provenance projection matching model.decodeProvenance shape. */
function entryProvenance(entry) {
  const parsed = parseStoredProvenance({
    scopeId: entry?.scopeId ?? null,
    scopeIds: entry?.scopeIds ?? null,
    crossScope: entry?.crossScope === true,
  });
  if (parsed.status === 'single') return { scopeId: parsed.scopeId, scopeIds: null, crossScope: false };
  if (parsed.status === 'multi') return { scopeId: null, scopeIds: [...parsed.scopeIds], crossScope: false };
  if (parsed.status === 'cross' || parsed.status === 'invalid') return { scopeId: null, scopeIds: null, crossScope: true };
  return { scopeId: null, scopeIds: null, crossScope: false };
}

function compareAsc(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  return left < right ? -1 : left > right ? 1 : 0;
}

function emptyUpdateState(chatKey) {
  return {
    chatKey: String(chatKey), lastMessageAt: 0, lastUpdateAt: 0, lastStableAt: 0,
    lastStatus: 'idle', lastError: null, watermarks: {}, dailyDate: '', dailyCount: 0,
    nextEligibleAt: 0, runningSince: null, updatedAt: 0,
  };
}

function normalizeUpdateState(chatKey, raw = null, fallbackUpdatedAt = 0) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const watermarks = source.watermarks && typeof source.watermarks === 'object' && !Array.isArray(source.watermarks)
    ? { ...source.watermarks } : {};
  return {
    chatKey: String(chatKey),
    lastMessageAt: Number(source.lastMessageAt) || 0,
    lastUpdateAt: Number(source.lastUpdateAt) || 0,
    lastStableAt: Number(source.lastStableAt) || 0,
    lastStatus: source.lastStatus ? String(source.lastStatus) : 'idle',
    lastError: source.lastError == null ? null : String(source.lastError),
    watermarks,
    dailyDate: source.dailyDate ? String(source.dailyDate) : '',
    dailyCount: Number(source.dailyCount) || 0,
    nextEligibleAt: Number(source.nextEligibleAt) || 0,
    runningSince: source.runningSince == null ? null : Number(source.runningSince),
    updatedAt: Number(source.updatedAt) || fallbackUpdatedAt || 0,
  };
}

function decodeProfile(chatKey, memberKey, stored) {
  if (!stored || typeof stored !== 'object') return null;
  return {
    chatKey: String(stored.chatKey || chatKey),
    memberKey: String(stored.memberKey || memberKey),
    revision: Number(stored.revision) || 0,
    stable: Array.isArray(stored.stable) ? stored.stable : [],
    recent: Array.isArray(stored.recent) ? stored.recent : [],
    candidates: Array.isArray(stored.candidates) ? stored.candidates : [],
    updatedAt: Number(stored.updatedAt) || 0,
    lastConfirmedAt: Number(stored.lastConfirmedAt) || 0,
    source: stored.source || 'derived',
  };
}

function decodeRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  return {
    impressionId: String(ref.impressionId ?? ''),
    personId: String(ref.personId ?? ''),
    platform: String(ref.platform ?? ''),
    platformUid: String(ref.platformUid ?? ''),
    chatKey: String(ref.chatKey ?? ''),
    scope: { kind: String(ref.scope?.kind ?? 'chat'), id: String(ref.scope?.id ?? '') },
    evidenceRef: ref.evidenceRef ?? null,
    linkRevision: ref.linkRevision === null || ref.linkRevision === undefined ? null : Number(ref.linkRevision),
    state: String(ref.state ?? 'active'),
    createdAt: Number(ref.createdAt) || 0,
    ...(ref.legacyUnresolved === true ? { legacyUnresolved: true } : {}),
  };
}

export class JsonMemoryRepository {
  #memoryDir;
  #now;
  #migrating = new Set();
  #identityResolver = null;

  constructor({ dataDir = getDataDir(), now = Date.now } = {}) {
    this.#memoryDir = path.join(String(dataDir), 'memory');
    this.#now = typeof now === 'function' ? now : Date.now;
  }

  get backend() { return 'json'; }
  get memoryDir() { return this.#memoryDir; }

  #chatDirPath(chatKey) {
    return safeChild(this.#memoryDir, chatDirName(chatKey));
  }

  #legacyDirPath(chatKey) {
    const oldName = legacyChatDirName(chatKey);
    if (!oldName) return null;
    try { return safeChild(this.#memoryDir, oldName); } catch { return null; }
  }

  #legacyFilePath(chatKey) {
    const oldName = legacyChatDirName(chatKey);
    if (!oldName) return null;
    try { return safeChild(this.#memoryDir, `${oldName}.json`); } catch { return null; }
  }

  #backupRootPath() {
    return safeChild(this.#memoryDir, 'backups');
  }

  #backupDirPath(chatKey) {
    return safeChild(this.#backupRootPath(), chatDirName(chatKey));
  }

  #readMeta(chatKey) {
    const dir = this.#chatDirPath(chatKey);
    if (!isRealDirectory(dir)) return {};
    const raw = readJson(path.join(dir, '_meta.json'), null, this.#memoryDir);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  #writeMeta(chatKey, raw) {
    const dir = this.#chatDirPath(chatKey);
    const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const next = { ...base, chatKey: String(chatKey) };
    writeJson(path.join(dir, '_meta.json'), next, this.#memoryDir);
  }

  #makeMemberEntry(dir, fileName, raw) {
    const fileKey = fileName.slice(0, -'.json'.length);
    return {
      fileName,
      filePath: path.join(dir, fileName),
      fileKey,
      raw,
      userId: String(raw?.userId ?? ''),
      name: String(raw?.name ?? ''),
      memberKey: memberKeyForRecord(raw, fileKey),
    };
  }

  #scanMemberEntries(chatKey, { dedupe = false } = {}) {
    const dir = this.#chatDirPath(chatKey);
    if (!isRealDirectory(dir)) return [];
    let names = [];
    try {
      names = fs.readdirSync(dir).filter(name => name.endsWith('.json') && name !== '_meta.json').sort();
    } catch { return []; }
    const out = [];
    for (const fileName of names) {
      const filePath = trySafeChild(dir, fileName);
      if (!filePath) continue;
      const stat = lstatSafe(filePath);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      const raw = readJson(filePath, null, this.#memoryDir);
      if (!raw || typeof raw !== 'object') continue;
      out.push(this.#makeMemberEntry(dir, fileName, raw));
    }
    if (!dedupe) return out;
    const bySignature = new Map();
    for (const entry of out) {
      const uid = entry.userId.trim();
      const nm = entry.name.trim();
      const signature = uid ? `uid:${uid}` : (nm ? `name:${nm}` : null);
      if (!signature) {
        bySignature.set(`file:${entry.fileName}`, entry);
        continue;
      }
      let canonicalName = null;
      try {
        canonicalName = memberFileNameFor({ userId: uid, name: nm, memberKey: entry.memberKey });
      } catch { canonicalName = null; }
      const preferred = canonicalName ? sameFileName(entry.fileName, canonicalName) : false;
      const existing = bySignature.get(signature);
      if (!existing) {
        bySignature.set(signature, entry);
        continue;
      }
      if (!preferred) continue;
      const existingUid = existing.userId.trim();
      const existingNm = existing.name.trim();
      let existingCanonical = null;
      try {
        existingCanonical = memberFileNameFor({ userId: existingUid, name: existingNm, memberKey: existing.memberKey });
      } catch { existingCanonical = null; }
      if (!existingCanonical || !sameFileName(existing.fileName, existingCanonical)) {
        bySignature.set(signature, entry);
      }
    }
    return [...bySignature.values()].sort((a, b) => compareAsc(a.fileName, b.fileName));
  }

  #memberFiles(chatKey) {
    return this.#scanMemberEntries(chatKey, { dedupe: true });
  }

  #memberDigestIndex(chatKey) {
    const index = new Map();
    for (const entry of this.#memberFiles(chatKey)) {
      for (const impression of Array.isArray(entry.raw?.impressions) ? entry.raw.impressions : []) {
        const content = String(impression?.content ?? '').trim();
        if (!content) continue;
        const digest = contentDigest(content);
        if (!index.has(digest)) index.set(digest, []);
        const list = index.get(digest);
        if (!list.some(item => item.memberKey === entry.memberKey)) {
          list.push({
            memberKey: entry.memberKey,
            userId: String(entry.raw?.userId ?? '').trim(),
            name: String(entry.raw?.name ?? '').trim(),
          });
        }
      }
    }
    return index;
  }

  #parseLegacyImpressionId(ref, chatKey) {
    if (!ref || typeof ref !== 'object') return null;
    const baseChat = String(ref.chatKey || chatKey || '');
    const id = String(ref.impressionId ?? '');
    const prefix = `${baseChat}:`;
    if (!baseChat || !id.startsWith(prefix)) return null;
    const rest = id.slice(prefix.length);
    const sep = rest.lastIndexOf(':');
    if (sep <= 0) return null;
    const key = rest.slice(0, sep);
    const digest = rest.slice(sep + 1);
    if (!/^[0-9a-f]{64}$/.test(digest)) return null;
    return { baseChat, key, digest };
  }

  // Legacy refs lack a raw userId field but carry platformUid. Only remap when
  // the old generated key equals the legacy formula for that explicit account
  // and the digest exists in that account's member file; otherwise leave the
  // record untouched and mark it unresolved (callers fail closed on pending).
  #normalizeLegacyRefs(chatKey, rawRefs) {
    if (!Array.isArray(rawRefs)) return rawRefs;
    let index = null;
    const out = [];
    const seen = new Map();
    for (const ref of rawRefs) {
      if (!ref || typeof ref !== 'object') { out.push(ref); continue; }
      let next = ref;
      const parsed = this.#parseLegacyImpressionId(ref, chatKey);
      const platformUid = String(ref.platformUid ?? '').trim();
      if (parsed && platformUid) {
        const desiredKey = memberKeyFor(platformUid, '');
        if (parsed.key !== desiredKey) {
          if (parsed.key === legacyMemberKeyFor(platformUid, '')) {
            if (!index) index = this.#memberDigestIndex(chatKey);
            const candidates = index.get(parsed.digest) ?? [];
            const match = candidates.find(item => item.userId === platformUid && item.memberKey === desiredKey);
            if (match) {
              next = {
                ...ref,
                impressionId: `${parsed.baseChat}:${desiredKey}:${parsed.digest}`,
                evidenceRef: `memory:${parsed.baseChat}:${desiredKey}:${parsed.digest}`,
              };
            } else {
              next = { ...ref, legacyUnresolved: true };
            }
          }
        }
      }
      const signature = next && typeof next === 'object'
        ? `${String(next.impressionId ?? '')}\u0000${String(next.personId ?? '')}`
        : null;
      if (signature && seen.has(signature)) {
        const priorIndex = seen.get(signature);
        const prior = out[priorIndex];
        if (prior?.state !== 'pending_review' && next?.state === 'pending_review') out[priorIndex] = next;
        continue;
      }
      if (signature) seen.set(signature, out.length);
      out.push(next);
    }
    return out;
  }

  // Legacy JSON history records were all written under the colliding old key,
  // and old putMember rewrites also overwrote their userId field. Re-associate
  // a record only when its content digest uniquely identifies one current
  // member file; ambiguous/missing evidence is left untouched (not guessed).
  #normalizeLegacyHistory(chatKey, rawHistory) {
    if (!Array.isArray(rawHistory)) return rawHistory;
    let index = null;
    return rawHistory.map(record => {
      if (!record || typeof record !== 'object') return record;
      const digest = String(record.digest ?? '') || contentDigest(String(record.content ?? '').trim());
      if (!index) index = this.#memberDigestIndex(chatKey);
      const candidates = index.get(digest) ?? [];
      if (candidates.length !== 1) return record;
      const match = candidates[0];
      if (record.memberKey === match.memberKey) return record;
      const legacyKey = match.userId
        ? legacyMemberKeyFor(match.userId, match.name)
        : legacyMemberKeyFor('', match.name);
      if (record.memberKey !== legacyKey) return record;
      return { ...record, memberKey: match.memberKey, userId: match.userId, active: true, endedAt: null };
    });
  }

  #normalizeLegacyMeta(chatKey, rawMeta) {
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
      return { meta: rawMeta, changed: false };
    }
    let changed = false;
    const next = { ...rawMeta };
    if (Array.isArray(rawMeta.history)) {
      const history = this.#normalizeLegacyHistory(chatKey, rawMeta.history);
      if (JSON.stringify(history) !== JSON.stringify(rawMeta.history)) {
        next.history = history;
        changed = true;
      }
    }
    if (Array.isArray(rawMeta.refs)) {
      const refs = this.#normalizeLegacyRefs(chatKey, rawMeta.refs);
      if (JSON.stringify(refs) !== JSON.stringify(rawMeta.refs)) {
        next.refs = refs;
        changed = true;
      }
    }
    return { meta: next, changed };
  }

  #backupMetaBeforeLegacyRewrite(chatKey) {
    const dir = this.#chatDirPath(chatKey);
    if (!isRealDirectory(dir)) return;
    const metaPath = path.join(dir, '_meta.json');
    if (!isRegularFile(metaPath)) return;
    const text = fs.readFileSync(metaPath, 'utf8');
    const backupRoot = this.#backupRootPath();
    ensureSafeDirectory(this.#memoryDir, backupRoot);
    const backupDir = this.#backupDirPath(chatKey);
    ensureSafeDirectory(this.#memoryDir, backupDir);
    const dst = safeChild(backupDir, `_meta.legacy-${sha256Hex(text).slice(0, 12)}.json`);
    if (!lstatSafe(dst)) fs.copyFileSync(metaPath, dst);
  }

  #memberEntryMatches(entry, { uid, nm, key }) {
    if (uid) return String(entry.raw?.userId ?? '').trim() === uid;
    if (nm) {
      return String(entry.raw?.userId ?? '').trim() === ''
        && String(entry.raw?.name ?? '').trim() === nm;
    }
    return entry.memberKey === key || entry.fileKey === key;
  }

  #findMemberEntry(chatKey, { userId = '', name = '', key = '', all = false } = {}) {
    const dir = this.#chatDirPath(chatKey);
    if (!isRealDirectory(dir)) return all ? [] : null;
    const uid = String(userId ?? '').trim();
    const nm = String(name ?? '').trim();
    const canonicalName = memberFileNameFor({ userId: uid, name: nm, memberKey: key });
    const canonicalPath = safeChild(dir, canonicalName);
    const target = { uid, nm, key };
    const matches = [];
    if (isRegularFile(canonicalPath)) {
      const rawDirect = readJson(canonicalPath, null, this.#memoryDir);
      if (rawDirect && typeof rawDirect === 'object') {
        const directEntry = this.#makeMemberEntry(dir, canonicalName, rawDirect);
        if (this.#memberEntryMatches(directEntry, target)) matches.push(directEntry);
      }
    }
    for (const entry of this.#scanMemberEntries(chatKey, { dedupe: false })) {
      if (sameFileName(entry.fileName, canonicalName)) continue;
      if (!this.#memberEntryMatches(entry, target)) continue;
      matches.push(entry);
    }
    if (all) return matches;
    return matches[0] ?? null;
  }

  #loadMemberRecord(chatKey, userId = '', name = '', key = '') {
    const uid = String(userId ?? '').trim();
    const nm = String(name ?? '').trim();
    let searchKey = key;
    if (!searchKey) searchKey = resolveInputMemberKey({ memberKey: '', userId, name });
    const entry = this.#findMemberEntry(chatKey, { userId: uid, name: nm, key: searchKey });
    const raw = entry?.raw ?? null;
    const rawUserId = String(raw?.userId ?? userId ?? '').trim();
    const resolvedUserId = String(raw?.userId ?? userId ?? '');
    const resolvedName = String(raw?.name ?? name ?? '');
    let memberKey = String(key ?? '').trim();
    if (memberKey) validateMemberKey(memberKey);
    if (!memberKey) {
      if (raw) {
        memberKey = memberKeyForRecord(raw, entry.fileKey);
      } else if (rawUserId || String(resolvedName).trim()) {
        memberKey = memberKeyFor(rawUserId, resolvedName);
      } else {
        memberKey = memberKeyFor('', resolvedName);
      }
      validateMemberKey(memberKey);
    }
    return {
      memberKey,
      userId: resolvedUserId,
      name: resolvedName,
      impressions: Array.isArray(raw?.impressions) ? raw.impressions : [],
      updatedAt: Number(raw?.updatedAt) || 0,
      lastConsolidatedAt: Number(raw?.lastConsolidatedAt) || 0,
      revision: Number(raw?.revision) || 0,
    };
  }

  #migrateDiscoveredLegacy() {
    let entries = [];
    try { entries = fs.readdirSync(this.#memoryDir, { withFileTypes: true }); } catch { return; }
    const candidates = new Set();
    for (const entry of entries) {
      const name = entry.name;
      if (name === 'backups') continue;
      const full = trySafeChild(this.#memoryDir, name);
      if (!full) continue;
      const stat = lstatSafe(full);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const rawMeta = readJson(path.join(full, '_meta.json'), null, this.#memoryDir) || {};
        const numeric = /^(group|private)_([0-9]+)$/.exec(name);
        if (numeric) {
          candidates.add(`${numeric[1]}:${numeric[2]}`);
          continue;
        }
        const encoded = decodeEncodedChatDirName(name, rawMeta);
        if (encoded?.chatKey && !encoded.issue) {
          candidates.add(encoded.chatKey);
          continue;
        }
        if (encoded && encoded.issue) continue;
        const hint = metaChatKeyHint(rawMeta);
        if (hint) candidates.add(hint);
      } else if (stat.isFile() && name.endsWith('.json')) {
        const numeric = /^(group|private)_([0-9]+)\.json$/.exec(name);
        if (numeric) {
          candidates.add(`${numeric[1]}:${numeric[2]}`);
          continue;
        }
        const raw = readJson(full, null, this.#memoryDir);
        const declared = typeof raw?.chatKey === 'string' ? raw.chatKey : '';
        if (declared) {
          const oldName = legacyChatDirName(declared);
          if (oldName && `${oldName}.json` === name) candidates.add(declared);
        }
      }
    }
    for (const chatKey of candidates) this.#migrateLegacy(chatKey);
  }

  #stateDirs() {
    let entries = [];
    try { entries = fs.readdirSync(this.#memoryDir, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const entry of entries.map(item => item.name).sort()) {
      if (entry === 'backups') continue;
      const full = trySafeChild(this.#memoryDir, entry);
      if (!full) continue;
      const stat = lstatSafe(full);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      const rawMeta = readJson(path.join(full, '_meta.json'), null, this.#memoryDir) || {};
      const classified = classifyChatDirName(entry, rawMeta);
      if (!classified.chatKey || classified.issue) continue;
      out.push({ dirName: entry, dir: full, rawMeta, chatKey: classified.chatKey });
    }
    return out;
  }

  #allChatKeys() {
    const keys = new Set(this.listChats());
    for (const entry of this.#stateDirs()) keys.add(entry.chatKey);
    return [...keys];
  }

  #synthesizeHistory(chatKey) {
    const now = this.#now();
    const records = [];
    let seq = 0;
    for (const { raw, memberKey } of this.#memberFiles(chatKey)) {
      const userId = String(raw.userId ?? '');
      const updatedAt = Number(raw.updatedAt) || now;
      for (const entry of Array.isArray(raw.impressions) ? raw.impressions : []) {
        const content = String(entry?.content ?? '');
        if (!content) continue;
        seq += 1;
        records.push({
          chatKey: String(chatKey),
          memberKey,
          userId,
          seq,
          digest: contentDigest(content),
          content,
          createdAt: Number(entry?.createdAt) || updatedAt,
          firstSeenAt: updatedAt,
          endedAt: null,
          active: true,
        });
      }
    }
    return records;
  }

  #historyRecords(chatKey) {
    this.#migrateLegacy(chatKey);
    const raw = this.#readMeta(chatKey);
    if (Array.isArray(raw.history)) {
      return this.#normalizeLegacyHistory(chatKey, raw.history)
        .filter(record => !record?.chatKey || String(record.chatKey) === String(chatKey))
        .map(record => ({ ...record, chatKey: String(record.chatKey || chatKey) }));
    }
    return this.#synthesizeHistory(chatKey);
  }

  getMember(chatKey, userId = '', name = '', memberKey = '') {
    const key = resolveInputMemberKey({ memberKey, userId, name });
    this.#migrateLegacy(chatKey);
    return this.#loadMemberRecord(chatKey, userId, name, key);
  }

  putMember(member = {}) {
    const chatKey = String(member?.chatKey ?? member?.chat_key ?? '');
    if (!chatKey) throw new Error('JsonMemoryRepository.putMember requires chatKey');
    const userId = String(member?.userId ?? '').trim();
    const name = String(member?.name ?? '');
    const nameTrim = name.trim();
    const key = resolveInputMemberKey({ memberKey: member?.memberKey, userId, name });
    this.#migrateLegacy(chatKey);
    const canonicalName = memberFileNameFor({ userId, name: nameTrim, memberKey: key });
    const dir = this.#chatDirPath(chatKey);
    const canonicalPath = safeChild(dir, canonicalName);
    const matches = this.#findMemberEntry(chatKey, { userId, name: nameTrim, key, all: true });
    const uniqueMatches = [];
    const seenFiles = new Set();
    for (const entry of matches) {
      if (seenFiles.has(entry.fileName)) continue;
      seenFiles.add(entry.fileName);
      uniqueMatches.push(entry);
    }
    const prevEntry = uniqueMatches.find(entry => sameFileName(entry.fileName, canonicalName)) || uniqueMatches[0] || null;
    const prevDoc = prevEntry?.raw ?? null;
    const now = this.#now();
    const impressions = normalizeImpressions(member?.impressions);
    const updatedAt = Number(member?.updatedAt) || now;
    const lastConsolidatedAt = Number(member?.lastConsolidatedAt) || 0;
    const documentBody = {
      userId: String(member?.userId ?? ''),
      name,
      impressions,
      updatedAt,
      lastConsolidatedAt,
    };
    const prevComparable = prevDoc ? {
      userId: String(prevDoc.userId ?? ''),
      name: String(prevDoc.name ?? ''),
      impressions: Array.isArray(prevDoc.impressions) ? prevDoc.impressions : [],
      updatedAt: Number(prevDoc.updatedAt) || 0,
      lastConsolidatedAt: Number(prevDoc.lastConsolidatedAt) || 0,
    } : null;
    const unchanged = Boolean(prevComparable && JSON.stringify(prevComparable) === JSON.stringify(documentBody));
    const prevRevision = Number(prevDoc?.revision) || 0;
    if (unchanged) {
      if (prevEntry && !sameFileName(prevEntry.fileName, canonicalName)) {
        writeJson(canonicalPath, prevDoc, this.#memoryDir);
        for (const entry of uniqueMatches) {
          if (sameFileName(entry.fileName, canonicalName)) continue;
          unlinkRegularFileSafe(this.#memoryDir, entry.filePath);
        }
      }
      return { memberKey: key, revision: prevRevision, added: 0, ended: 0, revived: 0, unchanged: true };
    }

    const rawMeta = this.#readMeta(chatKey);
    const normalized = this.#normalizeLegacyMeta(chatKey, rawMeta);
    const meta = normalized.meta;
    if (normalized.changed) this.#backupMetaBeforeLegacyRewrite(chatKey);
    if (!Array.isArray(meta.history)) meta.history = this.#synthesizeHistory(chatKey);
    let seqMax = meta.history.reduce((max, record) => Math.max(max, Number(record?.seq) || 0), 0);
    const nextSeq = () => { seqMax += 1; return seqMax; };
    let added = 0;
    let ended = 0;
    let revived = 0;
    const wanted = new Set(impressions.map(entry => contentDigest(entry.content)));
    for (const entry of impressions) {
      const digest = contentDigest(entry.content);
      const createdAt = Number(entry.createdAt) || now;
      const record = meta.history.find(item => item.chatKey === chatKey && item.memberKey === key && item.digest === digest);
      if (!record) {
        meta.history.push({
          chatKey, memberKey: key, userId, seq: nextSeq(), digest,
          content: entry.content, createdAt, firstSeenAt: now, endedAt: null, active: true,
        });
        added += 1;
      } else if (record.active === true) {
        record.content = entry.content;
        record.createdAt = createdAt;
        record.userId = userId;
      } else {
        record.active = true;
        record.endedAt = null;
        record.seq = nextSeq();
        record.content = entry.content;
        record.createdAt = createdAt;
        record.userId = userId;
        revived += 1;
      }
    }
    for (const record of meta.history) {
      if (record.chatKey !== chatKey || record.memberKey !== key) continue;
      if (record.active === true && !wanted.has(record.digest)) {
        record.active = false;
        record.endedAt = now;
        ended += 1;
      }
    }
    if (ended) {
      for (const record of meta.history) {
        if (record.chatKey === chatKey && record.memberKey === key && record.active !== true) record.userId = userId;
      }
    }

    this.#syncImpressionRefs(meta, { chatKey, key, userId, impressions, now });

    const revision = prevDoc ? prevRevision + 1 : 1;
    writeJson(canonicalPath, { ...documentBody, revision }, this.#memoryDir);
    this.#writeMeta(chatKey, meta);
    for (const entry of uniqueMatches) {
      if (sameFileName(entry.fileName, canonicalName)) continue;
      unlinkRegularFileSafe(this.#memoryDir, entry.filePath);
    }
    return { memberKey: key, revision, added, ended, revived, unchanged: false };
  }

  #syncImpressionRefs(meta, { chatKey, key, userId, impressions, now }) {
    if (typeof this.#identityResolver !== 'function' || !String(userId ?? '').trim()) return;
    let ref = null;
    try { ref = this.#identityResolver({ chatKey, userId: String(userId) }); } catch { ref = null; }
    if (!ref?.personId) return;
    const personId = String(ref.personId);
    const platform = String(ref.platform || DEFAULT_PLATFORM);
    const platformUid = String(ref.platformUid || userId);
    const [scopeKind, ...scopeRest] = String(chatKey).split(':');
    const scopeId = scopeRest.join(':');
    const linkRevision = ref.linkRevision === null || ref.linkRevision === undefined
      ? null : (Number.isSafeInteger(Number(ref.linkRevision)) ? Number(ref.linkRevision) : null);
    if (!Array.isArray(meta.refs)) meta.refs = [];
    for (const entry of impressions) {
      const digest = contentDigest(entry.content);
      const impressionId = `${chatKey}:${key}:${digest}`;
      const evidenceRef = `memory:${chatKey}:${key}:${digest}`;
      let record = meta.refs.find(item => item.impressionId === impressionId && item.personId === personId);
      if (!record) {
        record = {
          impressionId, personId, platform, platformUid, chatKey: String(chatKey),
          scope: { kind: scopeKind || 'chat', id: scopeId }, evidenceRef, linkRevision,
          state: 'active', createdAt: now,
        };
        meta.refs.push(record);
      } else {
        record.platform = platform;
        record.platformUid = platformUid;
        record.chatKey = String(chatKey);
        record.scope = { kind: scopeKind || 'chat', id: scopeId };
        record.evidenceRef = evidenceRef;
        record.linkRevision = linkRevision;
        record.state = record.state === 'pending_review' ? 'pending_review' : 'active';
      }
      for (const other of meta.refs) {
        if (other.impressionId === impressionId && other.personId !== personId && other.state === 'active') {
          other.state = 'pending_review';
        }
      }
    }
  }

  deleteMember(chatKey, userId = '', name = '') {
    this.#migrateLegacy(chatKey);
    const uid = String(userId ?? '').trim();
    const nm = String(name ?? '').trim();
    const key = validateMemberKey(memberKeyFor(userId, name));
    const dir = this.#chatDirPath(chatKey);
    const canonicalName = memberFileNameFor({ userId: uid, name: nm, memberKey: key });
    const canonicalPath = safeChild(dir, canonicalName);
    const deletePaths = new Set();
    for (const entry of this.#findMemberEntry(chatKey, { userId: uid, name: nm, key, all: true })) {
      deletePaths.add(entry.filePath);
    }
    if (isRegularFile(canonicalPath)) deletePaths.add(canonicalPath);
    const existed = deletePaths.size > 0;
    const metaFile = path.join(dir, '_meta.json');
    const metaExists = isRealDirectory(dir) && isRegularFile(metaFile);
    let meta = null;
    let changed = false;
    if (existed || metaExists) {
      const rawMeta = this.#readMeta(chatKey);
      const normalized = this.#normalizeLegacyMeta(chatKey, rawMeta);
      meta = normalized.meta;
      if (normalized.changed) this.#backupMetaBeforeLegacyRewrite(chatKey);
      if (!Array.isArray(meta.history) && existed) {
        meta.history = this.#synthesizeHistory(chatKey);
        changed = true;
      }
    }
    let deleted = false;
    for (const filePath of deletePaths) {
      if (unlinkRegularFileSafe(this.#memoryDir, filePath)) deleted = true;
    }
    if (meta) {
      if (Array.isArray(meta.history)) {
        const now = this.#now();
        for (const record of meta.history) {
          if (record.chatKey === chatKey && record.memberKey === key && record.active === true) {
            record.active = false;
            record.endedAt = now;
            changed = true;
          }
        }
      }
      if (meta.profiles && typeof meta.profiles === 'object' && Object.hasOwn(meta.profiles, key)) {
        delete meta.profiles[key];
        changed = true;
      }
      if (changed) this.#writeMeta(chatKey, meta);
    }
    return { deleted, memberKey: key };
  }

  memberCount(chatKey) {
    return this.listMembers(chatKey).length;
  }

  listMembers(chatKey) {
    this.#migrateLegacy(chatKey);
    const out = [];
    for (const { fileKey, raw, memberKey } of this.#memberFiles(chatKey)) {
      out.push({
        memberKey: memberKey || fileKey,
        userId: String(raw.userId ?? ''),
        name: String(raw.name ?? ''),
        impressions: Array.isArray(raw.impressions) ? raw.impressions : [],
        updatedAt: Number(raw.updatedAt) || 0,
        lastConsolidatedAt: Number(raw.lastConsolidatedAt) || 0,
        revision: Number(raw.revision) || 0,
      });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  listChats() {
    this.#migrateDiscoveredLegacy();
    const out = new Set();
    let entries = [];
    try { entries = fs.readdirSync(this.#memoryDir, { withFileTypes: true }); } catch { return []; }
    for (const name of entries.map(item => item.name).sort()) {
      const full = trySafeChild(this.#memoryDir, name);
      if (!full) continue;
      const stat = lstatSafe(full);
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (name === 'backups') continue;
        const rawMeta = readJson(path.join(full, '_meta.json'), null, this.#memoryDir) || {};
        const classified = classifyChatDirName(name, rawMeta);
        if (!classified.chatKey || classified.issue) continue;
        let hasMember = false;
        try {
          for (const file of fs.readdirSync(full)) {
            if (!file.endsWith('.json') || file === '_meta.json') continue;
            const filePath = trySafeChild(full, file);
            if (!filePath) continue;
            const fileStat = lstatSafe(filePath);
            if (fileStat && fileStat.isFile() && !fileStat.isSymbolicLink()) {
              hasMember = true;
              break;
            }
          }
        } catch { continue; }
        if (hasMember) out.add(classified.chatKey);
      } else if (stat.isFile()) {
        const numeric = /^(group|private)_([0-9]+)\.json$/.exec(name);
        if (numeric) out.add(`${numeric[1]}:${numeric[2]}`);
      }
    }
    return [...out].sort(compareAsc);
  }

  getMeta(chatKey) {
    this.#migrateLegacy(chatKey);
    const raw = this.#readMeta(chatKey);
    return { lastConsolidatedAt: Number(raw?.lastConsolidatedAt) || 0 };
  }

  putMeta(chatKey, meta = {}) {
    this.#migrateLegacy(chatKey);
    const prev = this.#readMeta(chatKey);
    const { chatKey: _previousChatKey, ...prevRest } = prev;
    const next = {
      ...prevRest,
      ...(meta && typeof meta === 'object' ? meta : {}),
      lastConsolidatedAt: Number(meta?.lastConsolidatedAt) || this.#now(),
    };
    this.#writeMeta(chatKey, next);
    return next;
  }

  deleteChat(chatKey) {
    this.#migrateLegacy(chatKey);
    const dir = this.#chatDirPath(chatKey);
    let deletedMembers = 0;
    let deleted = 0;
    let failed = false;
    const dirStat = lstatSafe(dir);
    if (dirStat) {
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        failed = true;
      } else {
        try {
          deletedMembers = fs.readdirSync(dir).filter(file => file.endsWith('.json') && file !== '_meta.json').length;
        } catch { /* directory not created yet */ }
        try {
          removeTreeNoFollow(this.#memoryDir, dir);
        } catch { failed = true; }
      }
    }
    const legacy = this.#legacyFilePath(chatKey);
    const legacyStat = legacy ? lstatSafe(legacy) : null;
    if (legacyStat && legacyStat.isFile() && !legacyStat.isSymbolicLink()) {
      let canDeleteLegacy = isNumericChatKey(chatKey);
      if (!canDeleteLegacy) {
        const parsed = readJson(legacy, null, this.#memoryDir);
        canDeleteLegacy = typeof parsed?.chatKey === 'string' && parsed.chatKey === String(chatKey);
      }
      if (canDeleteLegacy && unlinkRegularFileSafe(this.#memoryDir, legacy)) deleted += 1;
    }
    const backupDir = this.#backupDirPath(chatKey);
    const backupStat = lstatSafe(backupDir);
    if (backupStat) {
      if (backupStat.isSymbolicLink() || !backupStat.isDirectory()) {
        failed = true;
      } else {
        try {
          removeTreeNoFollow(this.#memoryDir, backupDir);
          deleted += 1;
        } catch { failed = true; }
      }
    }
    if (failed) {
      throw Object.assign(Error('会话印象未完全删除，请重新读取后核对'), {
        status: 503,
        code: 'MEMORY_DELETE_PARTIAL',
      });
    }
    return { deletedMembers };
  }

  purgeChat(chatKey) {
    this.#migrateLegacy(chatKey);
    const raw = this.#readMeta(chatKey);
    const members = this.#memberFiles(chatKey);
    const history = Array.isArray(raw.history)
      ? raw.history.filter(record => !record?.chatKey || String(record.chatKey) === String(chatKey))
      : this.#synthesizeHistory(chatKey);
    const deletedImpressions = history.length;
    const deletedRefs = Array.isArray(raw.refs) ? raw.refs.length : 0;
    const result = this.deleteChat(chatKey);
    return {
      deletedMembers: Number(result?.deletedMembers ?? members.length) || 0,
      deletedImpressions,
      deletedRefs,
    };
  }

  userImpressions(userId, { excludeChatKey = '', limit = 6, readSet = null } = {}) {
    const id = String(userId ?? '').trim();
    if (!id) return [];
    this.#migrateDiscoveredLegacy();
    const rows = [];
    for (const chatKey of this.listChats()) {
      if (chatKey === excludeChatKey) continue;
      this.#migrateLegacy(chatKey);
      const scope = readSetFor(chatKey, readSet);
      for (const { raw, memberKey } of this.#memberFiles(chatKey)) {
        if (String(raw.userId ?? '').trim() !== id) continue;
        for (const entry of Array.isArray(raw.impressions) ? raw.impressions : []) {
          const content = String(entry?.content ?? '');
          if (!content) continue;
          if (scope && !entryVisible(entry, scope)) continue;
          const digest = contentDigest(content);
          rows.push({
            chatKey,
            memberKey,
            digest,
            impressionId: `${chatKey}:${memberKey}:${digest}`,
            content,
            createdAt: Number(entry?.createdAt) || 0,
            ...entryProvenance(entry),
          });
        }
      }
    }
    rows.sort((a, b) => (b.createdAt - a.createdAt)
      || compareAsc(a.chatKey, b.chatKey)
      || compareAsc(a.memberKey, b.memberKey)
      || compareAsc(a.digest, b.digest));
    return rows.slice(0, Math.max(1, Math.min(200, Number(limit) || 6)));
  }

  /**
   * S8 identity references (same shape as SQLite memory_impression_refs).
   * No sidecar rows exist until an identity resolver is injected via
   * setIdentityResolver; querying without refs returns [] (ok + complete).
   */
  impressionRefs({ platformUid = null, platform = DEFAULT_PLATFORM, personId = null, chatKey = null, state = null, limit = 200 } = {}) {
    let refs = [];
    if (chatKey) {
      this.#migrateLegacy(chatKey);
      const raw = this.#readMeta(chatKey);
      refs = Array.isArray(raw.refs) ? this.#normalizeLegacyRefs(chatKey, raw.refs) : [];
    } else {
      this.#migrateDiscoveredLegacy();
      for (const entry of this.#stateDirs()) {
        if (Array.isArray(entry.rawMeta?.refs)) refs.push(...this.#normalizeLegacyRefs(entry.chatKey, entry.rawMeta.refs));
      }
    }
    const filtered = refs.map(decodeRef).filter(Boolean).filter(ref => {
      if (personId && ref.personId !== String(personId)) return false;
      if (platformUid && !(ref.platform === String(platform) && ref.platformUid === String(platformUid))) return false;
      if (chatKey && ref.chatKey !== String(chatKey)) return false;
      if (state && ref.state !== String(state)) return false;
      return true;
    });
    filtered.sort((a, b) => (b.createdAt - a.createdAt) || compareAsc(a.impressionId, b.impressionId));
    return filtered.slice(0, Math.max(1, Math.min(1000, Number(limit) || 200)));
  }

  setIdentityResolver(fn) {
    this.#identityResolver = typeof fn === 'function' ? fn : null;
  }

  markImpressionRefsPendingReview({ platform = DEFAULT_PLATFORM, platformUid = '', linkRevision = null } = {}) {
    if (!platformUid || linkRevision === null || linkRevision === undefined) return 0;
    this.#migrateDiscoveredLegacy();
    const targetPlatform = String(platform);
    const targetRevision = Number(linkRevision);
    let changed = 0;
    for (const entry of this.#stateDirs()) {
      const rawMeta = entry.rawMeta;
      if (!Array.isArray(rawMeta?.refs) || !rawMeta.refs.length) continue;
      let dirty = false;
      for (const ref of rawMeta.refs) {
        if (ref.platform === targetPlatform
          && ref.platformUid === String(platformUid)
          && Number(ref.linkRevision) === targetRevision
          && ref.state === 'active') {
          ref.state = 'pending_review';
          changed += 1;
          dirty = true;
        }
      }
      if (dirty) this.#writeMeta(entry.chatKey, rawMeta);
    }
    return changed;
  }

  impressionHistory({ chatKey = null, userId = null, limit = 200 } = {}) {
    const chatKeys = chatKey ? [String(chatKey)] : this.listChats();
    const rows = [];
    for (const key of chatKeys) {
      for (const record of this.#historyRecords(key)) {
        if (userId && String(record.userId ?? '') !== String(userId)) continue;
        rows.push({
          chatKey: String(record.chatKey || key),
          memberKey: String(record.memberKey ?? ''),
          userId: String(record.userId ?? ''),
          seq: Number(record.seq) || 0,
          content: String(record.content ?? ''),
          createdAt: Number(record.createdAt) || 0,
          firstSeenAt: Number(record.firstSeenAt) || 0,
          endedAt: record.endedAt === null || record.endedAt === undefined ? null : Number(record.endedAt),
          active: record.active === true,
        });
      }
    }
    rows.sort((a, b) => b.seq - a.seq);
    return rows.slice(0, Math.max(1, Math.min(5000, Number(limit) || 200)));
  }

  impressionContents({ chatKey = null, impressionIds = null, limit = 2000, readSet = null } = {}) {
    const ids = impressionIds ? new Set([...impressionIds].map(String)) : null;
    const chatKeys = chatKey ? [String(chatKey)] : this.listChats();
    const rows = [];
    for (const key of chatKeys) {
      this.#migrateLegacy(key);
      const scope = readSetFor(key, readSet);
      for (const { raw, memberKey } of this.#memberFiles(key)) {
        const userId = String(raw.userId ?? '');
        for (const entry of Array.isArray(raw.impressions) ? raw.impressions : []) {
          const content = String(entry?.content ?? '');
          if (!content) continue;
          if (scope && !entryVisible(entry, scope)) continue;
          const digest = contentDigest(content);
          rows.push({
            impressionId: `${key}:${memberKey}:${digest}`,
            chatKey: key,
            memberKey,
            userId,
            digest,
            content,
            createdAt: Number(entry?.createdAt) || 0,
            ...entryProvenance(entry),
          });
        }
      }
    }
    rows.sort((a, b) => (b.createdAt - a.createdAt)
      || compareAsc(a.chatKey, b.chatKey)
      || compareAsc(a.memberKey, b.memberKey)
      || compareAsc(a.digest, b.digest));
    const limited = rows.slice(0, Math.max(1, Math.min(5000, Number(limit) || 2000)));
    return ids ? limited.filter(row => ids.has(row.impressionId)) : limited;
  }

  deleteProfile(chatKey, memberKey) {
    this.#migrateLegacy(chatKey);
    const key = String(memberKey ?? '').trim();
    if (!key) return { deleted: false, memberKey: '' };
    const meta = this.#readMeta(chatKey);
    if (!meta.profiles || typeof meta.profiles !== 'object' || !Object.hasOwn(meta.profiles, key)) {
      return { deleted: false, memberKey: key };
    }
    delete meta.profiles[key];
    this.#writeMeta(chatKey, meta);
    return { deleted: true, memberKey: key };
  }

  getProfile(chatKey, memberKey) {
    this.#migrateLegacy(chatKey);
    const key = String(memberKey);
    const meta = this.#readMeta(chatKey);
    const stored = meta.profiles && typeof meta.profiles === 'object' ? meta.profiles[key] : null;
    return decodeProfile(chatKey, key, stored);
  }

  listProfiles(chatKey) {
    this.#migrateLegacy(chatKey);
    const key = String(chatKey);
    const meta = this.#readMeta(key);
    if (!meta.profiles || typeof meta.profiles !== 'object') return [];
    return Object.entries(meta.profiles)
      .map(([memberKey, stored]) => decodeProfile(key, memberKey, stored))
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  putProfile({ chatKey, memberKey, stable = [], recent = [], candidates = [], source = 'derived', now = this.#now() } = {}) {
    this.#migrateLegacy(String(chatKey));
    const key = String(chatKey);
    const member = String(memberKey);
    const at = Number(now) || this.#now();
    const meta = this.#readMeta(key);
    if (!meta.profiles || typeof meta.profiles !== 'object') meta.profiles = {};
    const current = meta.profiles[member];
    const revision = current ? (Number(current.revision) || 0) + 1 : 1;
    meta.profiles[member] = {
      chatKey: key,
      memberKey: member,
      revision,
      stable: Array.isArray(stable) ? stable : [],
      recent: Array.isArray(recent) ? recent : [],
      candidates: Array.isArray(candidates) ? candidates : [],
      updatedAt: at,
      lastConfirmedAt: at,
      source: String(source || 'derived'),
    };
    this.#writeMeta(key, meta);
    return { revision, memberKey: member };
  }

  getUpdateState(chatKey) {
    this.#migrateLegacy(String(chatKey));
    const key = String(chatKey);
    const meta = this.#readMeta(key);
    if (!meta.updateState || typeof meta.updateState !== 'object') return emptyUpdateState(key);
    return normalizeUpdateState(key, meta.updateState);
  }

  putUpdateState(chatKey, patch = {}) {
    const key = String(chatKey);
    this.#migrateLegacy(key);
    const current = this.getUpdateState(key);
    const next = { ...current, ...patch, chatKey: key, updatedAt: Number(patch.updatedAt ?? this.#now()) };
    const meta = this.#readMeta(key);
    meta.updateState = normalizeUpdateState(key, next, this.#now());
    this.#writeMeta(key, meta);
    return this.getUpdateState(key);
  }

  listUpdateStates() {
    this.#migrateDiscoveredLegacy();
    const out = [];
    for (const entry of this.#stateDirs()) {
      const state = entry.rawMeta?.updateState;
      if (!state || typeof state !== 'object') continue;
      out.push(normalizeUpdateState(entry.chatKey, state));
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  counts() {
    this.#migrateDiscoveredLegacy();
    const chats = new Set();
    let members = 0;
    let activeImpressions = 0;
    let impressionRows = 0;
    let impressionRefs = 0;
    let pendingImpressionRefs = 0;
    for (const chatKey of this.#allChatKeys()) {
      this.#migrateLegacy(chatKey);
      const files = this.#memberFiles(chatKey);
      if (files.length) chats.add(chatKey);
      members += files.length;
      const meta = this.#readMeta(chatKey);
      const history = Array.isArray(meta.history) ? meta.history : this.#synthesizeHistory(chatKey);
      impressionRows += history.length;
      activeImpressions += history.filter(record => record.active === true).length;
      const refs = Array.isArray(meta.refs) ? meta.refs : [];
      impressionRefs += refs.length;
      pendingImpressionRefs += refs.filter(ref => ref.state === 'pending_review').length;
    }
    return {
      chats: chats.size, members, activeImpressions,
      impressionRows, impressionRefs, pendingImpressionRefs,
    };
  }

  verify() {
    this.#migrateDiscoveredLegacy();
    let members = 0;
    const problems = [];
    let rootEntries = [];
    try { rootEntries = fs.readdirSync(this.#memoryDir, { withFileTypes: true }); } catch { rootEntries = []; }
    for (const name of rootEntries.map(item => item.name).sort()) {
      const full = trySafeChild(this.#memoryDir, name);
      if (!full) {
        problems.push({ dirName: name, reason: 'unsafe-entry-name' });
        continue;
      }
      const stat = lstatSafe(full);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        problems.push({ dirName: name, reason: 'symlink-entry' });
        continue;
      }
      if (name === 'backups') {
        if (!stat.isDirectory()) problems.push({ dirName: name, reason: 'backup-path-invalid' });
        continue;
      }
      if (stat.isDirectory()) {
        const metaResult = readJsonDetailed(path.join(full, '_meta.json'), this.#memoryDir);
        if (metaResult.status === 'symlink') {
          problems.push({ dirName: name, fileName: '_meta.json', reason: 'symlink-entry' });
        } else if (metaResult.status === 'invalid' || metaResult.status === 'not-file') {
          problems.push({ dirName: name, fileName: '_meta.json', reason: 'chat-meta-json-invalid' });
        } else if (metaResult.status === 'unsafe' || metaResult.status === 'error') {
          problems.push({ dirName: name, fileName: '_meta.json', reason: 'chat-meta-invalid' });
        }
        const rawMeta = metaResult.status === 'ok' ? metaResult.value : {};
        const classified = classifyChatDirName(name, rawMeta);
        if (classified.issue) {
          problems.push({ chatKey: classified.chatKey ?? null, dirName: name, reason: classified.issue });
          if (!classified.chatKey) continue;
          if (classified.issue === 'chat-key-meta-mismatch' || classified.issue === 'chat-key-meta-missing'
            || classified.issue === 'chat-dir-invalid-encoding' || classified.issue === 'legacy-chat-key-conflict') {
            continue;
          }
        }
        if (!classified.chatKey) {
          problems.push({
            dirName: name,
            reason: /^(group|private)_/i.test(name) ? 'legacy-chat-key-ambiguous' : 'unrecognized-chat-dir',
          });
          continue;
        }
        const chatKey = classified.chatKey;
        const history = Array.isArray(rawMeta.history)
          ? this.#normalizeLegacyHistory(chatKey, rawMeta.history)
          : null;
        let names = [];
        try { names = fs.readdirSync(full).sort(); } catch { names = []; }
        for (const file of names) {
          if (!file.endsWith('.json') || file === '_meta.json') continue;
          const filePath = trySafeChild(full, file);
          if (!filePath) {
            problems.push({ chatKey, memberKey: file.slice(0, -'.json'.length), reason: 'unsafe-member-file-name' });
            continue;
          }
          const fileResult = readJsonDetailed(filePath, this.#memoryDir);
          if (fileResult.status === 'symlink') {
            problems.push({ chatKey, memberKey: file.slice(0, -'.json'.length), reason: 'symlink-entry' });
            continue;
          }
          if (fileResult.status === 'not-file') {
            problems.push({ chatKey, memberKey: file.slice(0, -'.json'.length), reason: 'member-not-regular' });
            continue;
          }
          if (fileResult.status === 'invalid' || fileResult.status === 'error') {
            problems.push({ chatKey, memberKey: file.slice(0, -'.json'.length), reason: 'member-json-invalid' });
            continue;
          }
          if (fileResult.status !== 'ok') continue;
          const raw = fileResult.value;
          members += 1;
          if (!history) continue;
          const fileKey = file.slice(0, -'.json'.length);
          const memberKey = memberKeyForRecord(raw, fileKey);
          const expected = Array.isArray(raw?.impressions) ? raw.impressions.length : 0;
          const actual = history.filter(record => record.chatKey === chatKey
            && record.memberKey === memberKey && record.active === true).length;
          if (actual !== expected) {
            problems.push({ chatKey, memberKey, expected, actual, reason: 'projection-mismatch' });
          }
        }
        continue;
      }
      if (stat.isFile() && name.endsWith('.json')) {
        const numeric = /^(group|private)_([0-9]+)\.json$/.exec(name);
        if (numeric) {
          const chatKey = `${numeric[1]}:${numeric[2]}`;
          const result = readJsonDetailed(full, this.#memoryDir);
          if (result.status === 'ok') {
            problems.push({ chatKey, fileName: name, reason: 'legacy-single-file-unmigrated' });
          } else if (result.status === 'invalid' || result.status === 'not-file' || result.status === 'error') {
            problems.push({ chatKey, fileName: name, reason: 'legacy-single-file-invalid' });
          }
        } else {
          problems.push({ fileName: name, reason: 'legacy-chat-key-ambiguous' });
        }
      }
    }
    return { ok: problems.length === 0, members, problems: problems.slice(0, 20) };
  }

  hasScopedImpressions(chatKey) {
    return this.listMembers(chatKey).some(member => (member.impressions || []).some(hasScopeTag));
  }

  runWithCommitContext(context, fn) {
    return commitWrite.run(context, fn);
  }

  backupMember(chatKey, userId, name = '') {
    try {
      this.#migrateLegacy(chatKey);
      const uid = String(userId ?? '').trim();
      const nm = String(name ?? '').trim();
      const key = validateMemberKey(memberKeyFor(userId, name));
      const entry = this.#findMemberEntry(chatKey, { userId: uid, name: nm, key });
      if (!entry) return false;
      if (!isRegularFile(entry.filePath)) return false;
      const backupRoot = this.#backupRootPath();
      ensureSafeDirectory(this.#memoryDir, backupRoot);
      const backupDir = this.#backupDirPath(chatKey);
      ensureSafeDirectory(this.#memoryDir, backupDir);
      const dst = safeChild(backupDir, entry.fileName);
      const existing = lstatIfExists(dst);
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isFile()) return false;
        fs.rmSync(dst, { force: true });
      }
      fs.copyFileSync(entry.filePath, dst);
      return true;
    } catch { return false; }
  }

  backupChat(chatKey) {
    try {
      this.#migrateLegacy(chatKey);
      const dir = this.#chatDirPath(chatKey);
      if (!isRealDirectory(dir)) return false;
      const backupRoot = this.#backupRootPath();
      ensureSafeDirectory(this.#memoryDir, backupRoot);
      const backupDir = this.#backupDirPath(chatKey);
      const existingBackup = lstatSafe(backupDir);
      if (existingBackup) {
        if (existingBackup.isSymbolicLink() || !existingBackup.isDirectory()) return false;
        removeTreeNoFollow(this.#memoryDir, backupDir);
      }
      ensureSafeDirectory(this.#memoryDir, backupDir);
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.json')) continue;
        const src = trySafeChild(dir, file);
        if (!src || !isRegularFile(src)) continue;
        const dst = safeChild(backupDir, file);
        fs.copyFileSync(src, dst);
      }
      return true;
    } catch { return false; }
  }

  #mergeMemberDocuments(targetDoc, oldDoc) {
    const targetUid = String(targetDoc.userId ?? '').trim();
    const oldUid = String(oldDoc.userId ?? '').trim();
    const targetName = String(targetDoc.name ?? '');
    const oldName = String(oldDoc.name ?? '');
    if (targetUid && oldUid && targetUid !== oldUid) return null;
    if (!targetUid && !oldUid && targetName.trim() && oldName.trim() && targetName.trim() !== oldName.trim()) return null;
    const userId = String(targetDoc.userId ?? '') || String(oldDoc.userId ?? '');
    const name = targetName.trim() ? targetName : oldName;
    const targetImpressions = Array.isArray(targetDoc.impressions) ? targetDoc.impressions : [];
    const oldImpressions = Array.isArray(oldDoc.impressions) ? oldDoc.impressions : [];
    const seen = new Set(targetImpressions.map(entry => String(entry?.content ?? '')));
    const impressions = [...targetImpressions];
    for (const entry of oldImpressions) {
      const content = String(entry?.content ?? '');
      if (!content || seen.has(content)) continue;
      seen.add(content);
      impressions.push(entry);
    }
    return {
      ...targetDoc,
      userId,
      name,
      impressions,
      updatedAt: Math.max(Number(targetDoc.updatedAt) || 0, Number(oldDoc.updatedAt) || 0),
      lastConsolidatedAt: Math.max(Number(targetDoc.lastConsolidatedAt) || 0, Number(oldDoc.lastConsolidatedAt) || 0),
    };
  }

  #mergeMetaDocuments(targetMeta, oldMeta, chatKey) {
    const merged = { ...oldMeta, ...targetMeta };
    if (Array.isArray(targetMeta.history) || Array.isArray(oldMeta.history)) {
      const targetList = Array.isArray(targetMeta.history) ? targetMeta.history : [];
      const oldList = Array.isArray(oldMeta.history) ? oldMeta.history : [];
      const seen = new Set(targetList.map(record => JSON.stringify(record)));
      const history = [...targetList];
      for (const record of oldList) {
        const signature = JSON.stringify(record);
        if (seen.has(signature)) continue;
        seen.add(signature);
        history.push(record);
      }
      merged.history = history;
    }
    if (Array.isArray(targetMeta.refs) || Array.isArray(oldMeta.refs)) {
      const targetList = Array.isArray(targetMeta.refs) ? targetMeta.refs : [];
      const oldList = Array.isArray(oldMeta.refs) ? oldMeta.refs : [];
      const refSignature = ref => `${String(ref?.impressionId ?? '')}\u0000${String(ref?.personId ?? '')}`;
      const seen = new Set(targetList.map(refSignature));
      const refs = [...targetList];
      for (const ref of oldList) {
        const signature = refSignature(ref);
        if (seen.has(signature)) continue;
        seen.add(signature);
        refs.push(ref);
      }
      merged.refs = refs;
    }
    const targetProfiles = targetMeta.profiles && typeof targetMeta.profiles === 'object' && !Array.isArray(targetMeta.profiles)
      ? targetMeta.profiles : null;
    const oldProfiles = oldMeta.profiles && typeof oldMeta.profiles === 'object' && !Array.isArray(oldMeta.profiles)
      ? oldMeta.profiles : null;
    if (targetProfiles || oldProfiles) merged.profiles = { ...(oldProfiles || {}), ...(targetProfiles || {}) };
    merged.lastConsolidatedAt = Math.max(
      Number(targetMeta.lastConsolidatedAt) || 0,
      Number(oldMeta.lastConsolidatedAt) || 0,
    );
    merged.chatKey = String(chatKey);
    return merged;
  }

  #mergeLegacyDirInto(oldDir, newDir, chatKey) {
    let oldNames = [];
    try { oldNames = fs.readdirSync(oldDir).sort(); } catch { return; }
    const oldMetaPath = path.join(oldDir, '_meta.json');
    const newMetaPath = path.join(newDir, '_meta.json');
    // Both legacy and encoded dirs existed: merged data is preserved in the
    // encoded dir, while the legacy dir/_meta.json remains as an explicit
    // conflict marker for verify() (do not silently resolve the ambiguity).
    let unresolved = false;
    for (const name of oldNames) {
      if (name === '_meta.json') continue;
      const oldPath = trySafeChild(oldDir, name);
      const newPath = trySafeChild(newDir, name);
      if (!oldPath || !newPath) { unresolved = true; continue; }
      const oldStat = lstatSafe(oldPath);
      if (!oldStat || oldStat.isSymbolicLink() || !oldStat.isFile()) { unresolved = true; continue; }
      const newStat = lstatSafe(newPath);
      if (newStat && (newStat.isSymbolicLink() || !newStat.isFile())) { unresolved = true; continue; }
      if (!newStat) {
        try { fs.renameSync(oldPath, newPath); } catch { unresolved = true; }
        continue;
      }
      if (!name.endsWith('.json')) { unresolved = true; continue; }
      const targetResult = readJsonDetailed(newPath, this.#memoryDir);
      const oldResult = readJsonDetailed(oldPath, this.#memoryDir);
      if (targetResult.status !== 'ok' || oldResult.status !== 'ok') { unresolved = true; continue; }
      const merged = this.#mergeMemberDocuments(targetResult.value, oldResult.value);
      if (!merged) { unresolved = true; continue; }
      try {
        writeJson(newPath, merged, this.#memoryDir);
        unlinkRegularFileSafe(this.#memoryDir, oldPath);
      } catch { unresolved = true; }
    }
    const oldMetaResult = readJsonDetailed(oldMetaPath, this.#memoryDir);
    const newMetaResult = readJsonDetailed(newMetaPath, this.#memoryDir);
    if (oldMetaResult.status === 'ok') {
      if (newMetaResult.status === 'missing') {
        try { this.#writeMeta(chatKey, oldMetaResult.value); }
        catch { unresolved = true; }
      } else if (newMetaResult.status === 'ok') {
        const mergedMeta = this.#mergeMetaDocuments(newMetaResult.value, oldMetaResult.value, chatKey);
        try { this.#writeMeta(chatKey, mergedMeta); } catch { unresolved = true; }
      } else {
        unresolved = true;
      }
    } else if (oldMetaResult.status !== 'missing') {
      unresolved = true;
    }
    // The legacy directory is intentionally kept as a conflict marker (see
    // above); all safely mergeable files were moved/copied into the encoded dir.
  }

  #migrateLegacyDir(chatKey) {
    const oldName = legacyChatDirName(chatKey);
    if (!oldName) return;
    const newName = chatDirName(chatKey);
    if (oldName === newName) return;
    let oldDir;
    let newDir;
    try {
      oldDir = safeChild(this.#memoryDir, oldName);
      newDir = safeChild(this.#memoryDir, newName);
    } catch { return; }
    if (sameResolvedPath(oldDir, newDir)) return;
    if (!isRealDirectory(oldDir)) return;
    const oldMeta = readJson(path.join(oldDir, '_meta.json'), null, this.#memoryDir);
    const hint = metaChatKeyHint(oldMeta);
    if (!hint || hint !== String(chatKey)) return;
    const newStat = lstatSafe(newDir);
    if (newStat) {
      if (newStat.isSymbolicLink() || !newStat.isDirectory()) return;
      this.#mergeLegacyDirInto(oldDir, newDir, chatKey);
      return;
    }
    try {
      fs.renameSync(oldDir, newDir);
      if (oldMeta && typeof oldMeta === 'object' && !Array.isArray(oldMeta)) {
        try { this.#writeMeta(chatKey, oldMeta); } catch { /* metadata still carries hints */ }
      }
    } catch (error) {
      console.error('[memory] 旧记忆目录迁移失败:', error?.message ?? error);
    }
  }

  /** Historical single-file JSON -> per-member JSON migration, moved to backups/. */
  #migrateLegacySingleFile(chatKey) {
    const legacy = this.#legacyFilePath(chatKey);
    if (!legacy) return;
    const stat = lstatSafe(legacy);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
    const old = readJson(legacy, null, this.#memoryDir);
    if (!old) return;
    if (!isNumericChatKey(chatKey)) {
      const declared = typeof old.chatKey === 'string' ? old.chatKey : '';
      if (declared !== String(chatKey)) return;
    }
    try {
      const notes = getConfig().memberNotes || {};
      const nameToAccount = {};
      for (const [id, name] of Object.entries(notes)) {
        if (name) nameToAccount[String(name)] = String(id);
      }
      const groups = new Map();
      for (const entry of Array.isArray(old.memberImpression) ? old.memberImpression : []) {
        if (!entry?.content) continue;
        const target = String(entry.target || '').trim();
        const userId = /^\d{5,15}$/.test(target) ? target : (nameToAccount[target] || '');
        const content = String(entry.content).slice(0, 300);
        const key = memberKeyFor(userId, target || userId);
        if (!groups.has(key)) groups.set(key, { userId, name: target || userId, entries: [] });
        groups.get(key).entries.push({ content, createdAt: Number(entry.createdAt) || this.#now() });
      }
      for (const group of groups.values()) {
        const uid = String(group.userId ?? '').trim();
        const nameTrim = String(group.name ?? '').trim();
        const logicalKey = validateMemberKey(memberKeyFor(uid, group.name));
        const canonicalName = memberFileNameFor({ userId: uid, name: nameTrim, memberKey: logicalKey });
        const dir = this.#chatDirPath(chatKey);
        const canonicalPath = safeChild(dir, canonicalName);
        const existingEntry = this.#findMemberEntry(chatKey, { userId: uid, name: nameTrim, key: logicalKey });
        const existing = this.#loadMemberRecord(chatKey, group.userId, group.name, logicalKey);
        const seen = new Set((existing.impressions || []).map(entry => String(entry?.content ?? '')));
        const impressions = [...(existing.impressions || [])];
        for (const entry of group.entries) {
          if (seen.has(entry.content)) continue;
          seen.add(entry.content);
          impressions.push(entry);
        }
        if (!impressions.length) continue;
        writeJson(canonicalPath, {
          userId: String(group.userId ?? ''),
          name: existing.name || group.name,
          impressions,
          updatedAt: this.#now(),
          lastConsolidatedAt: Number(existing.lastConsolidatedAt) || 0,
        }, this.#memoryDir);
        if (existingEntry && !sameFileName(existingEntry.fileName, canonicalName)) {
          unlinkRegularFileSafe(this.#memoryDir, existingEntry.filePath);
        }
      }
      const backupRoot = this.#backupRootPath();
      ensureSafeDirectory(this.#memoryDir, backupRoot);
      const backup = safeChild(backupRoot, path.basename(legacy));
      const backupStat = lstatIfExists(backup);
      if (backupStat) {
        if (backupStat.isSymbolicLink() || !backupStat.isFile()) {
          throw new PathBoundaryError(PATH_CODES.UNSAFE);
        }
        fs.rmSync(backup, { force: true });
      }
      fs.renameSync(legacy, backup);
    } catch (error) {
      console.error('[memory] 旧记忆迁移失败:', error?.message ?? error);
    }
  }

  #migrateLegacy(chatKey) {
    const key = String(chatKey);
    if (this.#migrating.has(key)) return;
    this.#migrating.add(key);
    try {
      this.#migrateLegacyDir(key);
      this.#migrateLegacySingleFile(key);
    } finally {
      this.#migrating.delete(key);
    }
  }
}
