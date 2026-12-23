// Run-scoped read eligibility for chat context.
//
// This module is deliberately pure: it turns a plain, serializable descriptor
// (what a Run may read) into predicates shared by Prompt history, the CEI
// snapshot, direct message lookups, forward snapshots and media tools. It does
// not read ChatStore, configuration or the clock (callers pass `now`), so the
// same rules can be reused by persistent rules later.
//
// Identity: `chatKey + localId` is authoritative. `mid` is a projection used by
// direct lookups (findByMid / read_forward / get_message_images); a mid only
// counts inside its own chatKey. Time ranges exclude [from, to): a message at
// `from` is hidden, a message at `to` is visible.
import { MAX_RANGE_MS, normalizeTimezone, parseShieldWindow, wallTimeToEpoch } from '../../runtime/time-window.js';

export { parseShieldWindow, wallTimeToEpoch };

export const READ_SCOPE_VERSION = 1;
export const MAX_EXCLUDED_IDS = 256;
export const MAX_EXCLUDED_RANGES = 8;

const CHAT_KEY_RE = /^(?:group|private):[^\s:]+$/u;
const MID_RE = /^-?\d+$/u;

function invalid(message, code = 'INVALID_READ_SCOPE') {
  return Object.assign(new Error(message), { code });
}

function positiveInt(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function normalizeRange(range) {
  if (!range || typeof range !== 'object' || Array.isArray(range)) throw invalid('range must be an object');
  const from = Number(range.from);
  const to = Number(range.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw invalid('range requires finite from < to');
  // `from: 0` is the explicit "all history before to" selector; it is not a
  // bounded user window and must not be rejected by the seven-day guard.
  if (from !== 0 && to - from > MAX_RANGE_MS) throw invalid('range exceeds seven days');
  return Object.freeze({ from, to, timeZone: normalizeTimezone(range.timeZone) });
}

function normalizeIds(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw invalid('excludedLocalIds must be an array');
  const ids = [];
  const seen = new Set();
  for (const value of list) {
    const id = positiveInt(value);
    if (id == null) throw invalid('excludedLocalIds contains an invalid local id');
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length > MAX_EXCLUDED_IDS) throw invalid('too many excluded local ids');
  }
  return ids.sort((a, b) => a - b);
}

function normalizeMids(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw invalid('excludedMids must be an array');
  const mids = [];
  const seen = new Set();
  for (const value of list) {
    const mid = String(value ?? '').trim();
    if (!MID_RE.test(mid)) throw invalid('excludedMids contains an invalid message id');
    if (seen.has(mid)) continue;
    seen.add(mid);
    mids.push(mid);
    if (mids.length > MAX_EXCLUDED_IDS) throw invalid('too many excluded message ids');
  }
  return mids;
}

/**
 * Validate and freeze a serializable read-scope descriptor.
 * Returns null when the descriptor carries no exclusions.
 *
 * @param {object|null} input
 * @param {{chatKey?: string}} [options]
 */
export function normalizeReadScope(input, { chatKey = null } = {}) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw invalid('read scope must be an object');
  if (input.version != null && Number(input.version) !== READ_SCOPE_VERSION) throw invalid('unsupported read scope version');
  const key = String(input.chatKey ?? chatKey ?? '').trim();
  if (!CHAT_KEY_RE.test(key)) throw invalid('read scope requires a chatKey');
  if (chatKey != null && String(key) !== String(chatKey)) throw invalid('read scope chatKey mismatch');
  const excludedLocalIds = normalizeIds(input.excludedLocalIds);
  const excludedMids = normalizeMids(input.excludedMids);
  const floorTs = (() => {
    const value = Number(input.floorTs);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  })();
  const ranges = (() => {
    if (input.ranges == null) return [];
    if (!Array.isArray(input.ranges)) throw invalid('ranges must be an array');
    if (input.ranges.length > MAX_EXCLUDED_RANGES) throw invalid('too many time ranges');
    return input.ranges.map(normalizeRange);
  })();
  if (!excludedLocalIds.length && !excludedMids.length && !ranges.length && !floorTs) return null;
  const revision = positiveInt(input.revision) ?? 1;
  const issuedAt = Number.isFinite(Number(input.issuedAt)) ? Number(input.issuedAt) : 0;
  return Object.freeze({
    version: READ_SCOPE_VERSION,
    chatKey: key,
    revision,
    issuedBy: String(input.issuedBy ?? '').trim(),
    issuedAt,
    source: String(input.source ?? 'run').trim() || 'run',
    floorTs,
    excludedLocalIds: Object.freeze(excludedLocalIds),
    excludedMids: Object.freeze(excludedMids),
    ranges: Object.freeze(ranges),
  });
}

/** Union two or more already-normalized descriptors for the same chat. */
export function mergeReadScopes(scopes = []) {
  const rows = (Array.isArray(scopes) ? scopes : [scopes]).filter(Boolean);
  if (!rows.length) return null;
  const chatKey = String(rows[0].chatKey ?? '');
  const ids = new Set();
  const mids = new Set();
  const ranges = [];
  let revision = 1;
  let issuedAt = 0;
  let floorTs = 0;
  for (const row of rows) {
    if (String(row.chatKey ?? '') !== chatKey) throw invalid('cannot merge read scopes from different chats');
    revision = Math.max(revision, positiveInt(row.revision) ?? 1);
    issuedAt = Math.max(issuedAt, Number(row.issuedAt) || 0);
    floorTs = Math.max(floorTs, Number(row.floorTs) || 0);
    for (const id of row.excludedLocalIds || []) ids.add(Number(id));
    for (const mid of row.excludedMids || []) mids.add(String(mid));
    for (const range of row.ranges || []) ranges.push(range);
  }
  return normalizeReadScope({
    version: READ_SCOPE_VERSION, chatKey, revision: revision + 1, issuedAt,
    issuedBy: rows.map(row => row.issuedBy).filter(Boolean).join(','),
    source: rows.length === 1 ? rows[0].source : 'merged',
    floorTs,
    excludedLocalIds: [...ids], excludedMids: [...mids], ranges,
  });
}

function normalizeNodeTimestamp(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  // ExternalProtocol forward nodes use seconds; ChatStore snapshots use milliseconds.
  return number < 1e12 ? Math.round(number * 1000) : Math.round(number);
}

/**
 * Compile a descriptor into the read predicates used by one Run.
 * The returned object is immutable and carries `chatKey`; predicates only apply
 * to rows of that chat, so a scope can never hide another chat by accident.
 */
export function compileReadEligibility(input) {
  const scope = input == null ? null
    : (input.version === READ_SCOPE_VERSION && Object.isFrozen(input) ? input : normalizeReadScope(input));
  if (!scope) return null;
  const ids = new Set(scope.excludedLocalIds);
  const mids = new Set(scope.excludedMids);
  const ranges = scope.ranges;
  const floorTs = Number(scope.floorTs) || 0;
  const hasIds = mids.size > 0 || ids.size > 0;
  const hasRanges = ranges.length > 0;
  const hasFloor = floorTs > 0;
  const belongs = (chatKey) => chatKey == null || String(chatKey) === scope.chatKey;
  const timeHidden = (ts) => {
    const value = Number(ts);
    if (!Number.isFinite(value)) return false;
    if (hasFloor && value < floorTs) return true;
    return ranges.some((range) => value >= range.from && value < range.to);
  };

  function hiddenReason(chatKey, row) {
    if (!row || !belongs(chatKey)) return null;
    if (row.id != null && ids.has(Number(row.id))) return 'message';
    if (row.mid != null && mids.has(String(row.mid))) return 'message';
    if (hasFloor && Number(row.ts ?? row.time ?? row.timestamp) < floorTs) return 'floor';
    if (hasRanges && timeHidden(row.ts ?? row.time ?? row.timestamp)) return 'time';
    return null;
  }

  function forwardNodeStatus(chatKey, node) {
    if (!belongs(chatKey)) return { status: 'visible', reason: null };
    const sourceMid = node?.sourceMid ?? node?.message_id ?? node?.messageId ?? null;
    const ts = normalizeNodeTimestamp(node?.ts ?? node?.time ?? node?.timestamp);
    if (sourceMid != null && mids.has(String(sourceMid))) return { status: 'hidden', reason: 'message' };
    if (ts != null && hasFloor && ts < floorTs) return { status: 'hidden', reason: 'floor' };
    if (ts != null && timeHidden(ts)) return { status: 'hidden', reason: 'time' };
    // Inside a scoped Run an unverifiable node cannot be assumed safe.
    if (hasIds && sourceMid == null) return { status: 'unknown', reason: 'missing-source-id' };
    if ((hasRanges || hasFloor) && ts == null) return { status: 'unknown', reason: 'missing-time' };
    return { status: 'visible', reason: null };
  }

  const eligibility = {
    scope,
    chatKey: scope.chatKey,
    revision: scope.revision,
    isEmpty: false,
    hasIds,
    hasRanges,
    hasFloor,
    hiddenReason,
    visible: (chatKey, row) => hiddenReason(chatKey, row) == null,
    excludesId(chatKey, id) {
      if (!belongs(chatKey) || id == null) return false;
      return ids.has(Number(id));
    },
    excludesMid(chatKey, mid) {
      if (!belongs(chatKey) || mid == null) return false;
      return mids.has(String(mid));
    },
    excludesTs(chatKey, ts) {
      return belongs(chatKey) && timeHidden(ts);
    },
    filter(chatKey, rows) {
      if (!belongs(chatKey)) return Array.isArray(rows) ? rows.slice() : [];
      return (Array.isArray(rows) ? rows : []).filter(row => hiddenReason(chatKey, row) == null);
    },
    forwardNodeStatus,
    describe() {
      return {
        version: READ_SCOPE_VERSION, chatKey: scope.chatKey, revision: scope.revision,
        source: scope.source, floorTs, excludedLocalIds: scope.excludedLocalIds.length,
        excludedMids: scope.excludedMids.length, ranges: ranges.length,
        issuedAt: scope.issuedAt,
      };
    },
  };
  return Object.freeze(eligibility);
}

