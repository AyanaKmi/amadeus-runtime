// Delivery item statuses that still hold an operation/asset reference.
export const ACTIVE_DELIVERY_ITEM_STATUSES = Object.freeze(['pending', 'sending', 'unknown']);
// Delivery item statuses that settle an operation and no longer need protection.
export const TERMINAL_DELIVERY_ITEM_STATUSES = Object.freeze(['sent', 'deduped', 'rejected', 'failed', 'skipped', 'abandoned']);
const ACTIVE_ITEM_STATUSES = new Set(ACTIVE_DELIVERY_ITEM_STATUSES);
const TERMINAL_ITEM_STATUSES = new Set(TERMINAL_DELIVERY_ITEM_STATUSES);

export function isActiveDeliveryItemStatus(status) {
  return ACTIVE_ITEM_STATUSES.has(String(status ?? ''));
}

export function isTerminalDeliveryItemStatus(status) {
  return TERMINAL_ITEM_STATUSES.has(String(status ?? ''));
}

/**
 * Project a domain's durable evidence before replay or recovery.
 * Each caller owns its key, authorization and storage transaction. A receipt
 * can confirm delivery without a transport message ID.
 */
export function deliveryAttemptDisposition({ outcome = null, hasIntent = false, inFlight = false } = {}) {
  if (outcome === 'sent' || outcome === 'deduped') return { state: 'sent', block: 'already-sent' };
  if (outcome === 'unknown') return { state: 'unknown', block: 'unknown-hold' };
  if (inFlight) return { state: outcome, block: 'in-flight' };
  if (hasIntent && outcome === null) return { state: 'unknown', block: 'unknown-hold' };
  return { state: outcome, block: null };
}
