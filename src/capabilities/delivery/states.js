// Platform-neutral delivery fact vocabulary shared by senders, media/artifact
// delivery adapters, and run-level aggregation. This module owns only the
// state names and pure predicates; it performs no transport or persistence.

/** Top-level DeliveryOutcome states (see outcome.js). */
export const DELIVERY_OUTCOME_STATES = Object.freeze(['sent', 'deduped', 'partial', 'failed', 'unknown']);
const OUTCOME_STATES = new Set(DELIVERY_OUTCOME_STATES);

/** Part/item statuses that prove the object reached the user (or was already there). */
export const CONFIRMED_DELIVERY_PART_STATUSES = Object.freeze(['sent', 'already_sent']);
const CONFIRMED_PART = new Set(CONFIRMED_DELIVERY_PART_STATUSES);

export function normalizeDeliveryState(value) {
  const state = String(value ?? '');
  return OUTCOME_STATES.has(state) ? state : null;
}

/** Whether a per-part / per-item status counts as confirmed delivery. */
export function isConfirmedDeliveryPartStatus(status) {
  return CONFIRMED_PART.has(String(status ?? ''));
}

/** Map a part/item status to a canonical fact state without inventing success. */
export function normalizePartDeliveryState(status) {
  const value = String(status ?? '');
  if (CONFIRMED_PART.has(value)) return 'sent';
  if (value === 'deduped') return 'deduped';
  if (value === 'partial') return 'partial';
  if (value === 'rejected' || value === 'budget_rejected' || value === 'failed') return 'failed';
  if (value === 'skipped' || value === 'cancelled') return 'skipped';
  if (value === 'not_sent' || value === 'pending' || value === 'sending' || value === 'abandoned') return 'pending';
  if (value.startsWith('unknown')) return 'unknown';
  return null;
}

/** Derive the aggregate delivery state of one visual delivery payload. */
export function deliveryStateFromVisualPayload(record) {
  if (!record || typeof record !== 'object') return null;
  const direct = normalizeDeliveryState(record.deliveryState ?? record.state);
  if (direct) return direct;
  if (typeof record.allConfirmed !== 'boolean') return null;
  if (record.allConfirmed === true) return 'sent';
  const statuses = Array.isArray(record.results) ? record.results.map(item => String(item?.status ?? '')) : [];
  const pending = Array.isArray(record.pending) ? record.pending.map(item => String(item?.status ?? '')) : [];
  if (statuses.some(status => CONFIRMED_PART.has(status))) return 'partial';
  if ([...statuses, ...pending].some(status => status.startsWith('unknown'))) return 'unknown';
  if (statuses.length || pending.length) return 'failed';
  return 'unknown';
}

/**
 * Flatten results + pending of a visual delivery payload into ordered
 * `{ part, status }` facts. `results` wins over `pending` for the same part.
 */
export function collectVisualDeliveryParts(record) {
  const parts = new Map();
  const results = Array.isArray(record?.results) ? record.results : [];
  for (const item of results) {
    if (item && typeof item.part === 'string') parts.set(item.part, String(item.status ?? ''));
  }
  const pending = Array.isArray(record?.pending) ? record.pending : [];
  for (const item of pending) {
    if (item && typeof item.part === 'string' && !parts.has(item.part)) parts.set(item.part, String(item.status ?? ''));
  }
  return [...parts.entries()].map(([part, status]) => ({ part, status }));
}

/**
 * Classify a run-level pending delivery projection (visual or artifact) into
 * what the pending fact actually proves:
 * - uncertain: result unknown, must hold and not auto-resend
 * - failed: explicit failure / rejection not delivered
 * - pending: not attempted yet (e.g. rendered but never sent)
 */
export function classifyPendingDeliveryItem(item) {
  if (!item || typeof item !== 'object') return { kind: 'unknown', state: 'unknown', uncertain: true };
  if (item.kind === 'artifact') {
    const state = normalizeDeliveryState(item.state) ?? normalizeDeliveryState(item.status);
    const error = String(item.error ?? '');
    const uncertain = item.reasonCode === 'delivery-uncertain' || state === 'unknown'
      || error === 'delivery-uncertain' || error === 'receipt-failed';
    if (uncertain) return { kind: 'artifact', state: 'unknown', uncertain: true };
    if (state === 'failed' || item.status === 'failed') return { kind: 'artifact', state: 'failed', uncertain: false };
    return { kind: 'artifact', state: 'pending', uncertain: false };
  }
  const parts = Array.isArray(item.parts) ? item.parts : [];
  const states = parts.map(part => normalizePartDeliveryState(part?.status));
  const uncertain = states.length > 0 && states.every(state => state === 'unknown');
  const failed = states.length > 0 && states.every(state => state === 'failed' || state === 'unknown')
    && states.some(state => state === 'failed');
  if (uncertain) return { kind: 'visual', state: 'unknown', uncertain: true };
  if (failed) return { kind: 'visual', state: 'failed', uncertain: false };
  if (states.some(state => state === 'unknown')) return { kind: 'visual', state: 'unknown', uncertain: false };
  return { kind: 'visual', state: 'pending', uncertain: false };
}
