// Read-only delivery parity: compare the session.sent projection with the
// delivery ledger for the same run. This does not write either side and never
// inspects message text; it only counts delivered kinds.
import { isLedgerItemNewlyDelivered } from '../../capabilities/delivery/ledger-view.js';

const KEYS = ['text', 'image', 'file', 'sticker', 'other'];

const emptyCounts = () => ({ total: 0, text: 0, image: 0, file: 0, sticker: 0, other: 0 });

function addCount(counts, key) {
  counts.total += 1;
  counts[key] += 1;
}

function sessionKind(entry) {
  const type = String(entry?.type ?? 'text');
  if (type === 'text') return 'text';
  if (type === 'image' || type === 'video') return 'image';
  if (type === 'file') return 'file';
  if (type === 'sticker') return 'sticker';
  return 'other';
}

function itemKind(item) {
  const kind = String(item?.kind ?? '');
  if (kind === 'text') return 'text';
  if (kind === 'image' || kind === 'video' || kind === 'composite') return 'image';
  if (kind === 'file') return 'file';
  if (kind === 'sticker') return 'sticker';
  return 'other';
}

/**
 * @param {object} input
 * @param {object} input.session hydrated session payload
 * @param {Array} [input.operations] turn-view projected operations (with items)
 * @param {boolean} [input.ledgerAvailable] false when the ledger repo is absent
 */
export function compareDeliveryParity({ session, operations = [], ledgerAvailable = true } = {}) {
  const sent = emptyCounts();
  for (const entry of Array.isArray(session?.sent) ? session.sent : []) addCount(sent, sessionKind(entry));

  if (!ledgerAvailable) {
    return { state: 'UNAVAILABLE', reason: 'ledger-unavailable', sent, ledger: null, delta: null, mismatchKinds: [] };
  }

  const ledger = emptyCounts();
  for (const operation of Array.isArray(operations) ? operations : []) {
    for (const item of Array.isArray(operation?.items) ? operation.items : []) {
      if (isLedgerItemNewlyDelivered(item)) addCount(ledger, itemKind(item));
    }
  }

  const delta = {};
  const mismatchKinds = [];
  for (const key of KEYS) {
    delta[key] = sent[key] - ledger[key];
    if (delta[key] !== 0) mismatchKinds.push(key);
  }
  return {
    state: mismatchKinds.length ? 'MISMATCH' : 'MATCH',
    reason: mismatchKinds.length ? 'count-mismatch' : null,
    sent,
    ledger,
    delta,
    mismatchKinds,
  };
}
