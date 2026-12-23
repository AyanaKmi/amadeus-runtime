// Read-only projection of persisted delivery ledger items/operations.
// One authority for "what does this ledger item status mean" shared by
// turn-view coverage/summary and delivery parity; no writes, no transmission.

const COVERAGE_DELIVERED_STATUSES = new Set(['sent', 'deduped', 'skipped']);
const UNRESOLVED_STATUSES = new Set(['unknown', 'failed', 'rejected', 'pending', 'sending', 'abandoned']);
const FAILED_STATUSES = new Set(['failed', 'rejected']);
const PENDING_STATUSES = new Set(['pending', 'sending']);

/** Whether an item status counts as resolved-delivered for coverage/ledger summary. */
export function isLedgerStatusResolvedDelivered(status) {
  return COVERAGE_DELIVERED_STATUSES.has(String(status ?? ''));
}

/** Whether an item status still has unresolved delivery evidence. */
export function isLedgerStatusUnresolved(status) {
  return UNRESOLVED_STATUSES.has(String(status ?? ''));
}

/** Bucket used by ledgerSummaryOf. */
export function ledgerStatusBucket(status) {
  const value = String(status ?? '');
  if (COVERAGE_DELIVERED_STATUSES.has(value)) return 'sent';
  if (FAILED_STATUSES.has(value)) return 'failed';
  if (value === 'unknown') return 'unknown';
  if (PENDING_STATUSES.has(value)) return 'pending';
  return 'other';
}

/**
 * Whether a ledger item is a newly confirmed delivery for parity counting.
 * Deduped hits are not new deliveries even though the item row may say `sent`.
 */
export function isLedgerItemNewlyDelivered(item) {
  if (String(item?.status ?? '') !== 'sent') return false;
  if (item?.detail?.deduped === true) return false;
  const attempts = Array.isArray(item?.attempts) ? item.attempts : [];
  const last = attempts.length ? attempts[attempts.length - 1] : null;
  if (last) {
    const outcome = String(last.outcome ?? '');
    if (outcome === 'deduped' || outcome === 'skipped') return false;
  }
  return true;
}

/** Bounded read-only summary of ledger operations (used by turn-view). */
export function summarizeLedgerOperations(operations = []) {
  const summary = { operations: 0, items: 0, sent: 0, failed: 0, unknown: 0, pending: 0, other: 0 };
  const list = Array.isArray(operations) ? operations : [];
  summary.operations = list.length;
  for (const operation of list) {
    for (const item of Array.isArray(operation?.items) ? operation.items : []) {
      summary.items += 1;
      summary[ledgerStatusBucket(item?.status)] += 1;
    }
  }
  return summary;
}
