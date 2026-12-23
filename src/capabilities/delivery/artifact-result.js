// Artifact delivery result contract: classify the artifact_deliver tool result
// into delivery facts shared by the delivery ledger/tool facts and artifact
// consumers. Artifact receipts may be confirmed without a transport message ID.
//
// Single owner of the artifact uncertain-error vocabulary and result parsing;
// artifact-delivery.js and tool-fact consumers reuse these helpers instead of
// keeping parallel copies.
import { normalizeDeliveryState } from './states.js';

/** Error codes whose artifact_deliver result means "outcome unknown", never failed. */
export const DELIVERY_UNCERTAIN_ERROR = 'delivery-uncertain';
export const RECEIPT_FAILED_ERROR = 'receipt-failed';
export const UNCERTAIN_ARTIFACT_ERRORS = new Set([DELIVERY_UNCERTAIN_ERROR, RECEIPT_FAILED_ERROR]);

/** Derive the artifact delivery state from a parsed tool payload, with fallback. */
export function artifactDeliveryState(parsed, fallbackState = null) {
  if (!parsed || typeof parsed !== 'object') return fallbackState;
  const direct = normalizeDeliveryState(parsed.deliveryState ?? parsed.state);
  if (direct) return direct;
  const error = typeof parsed.error === 'string' ? parsed.error : '';
  if (parsed.ok === true) return 'sent';
  if (parsed.ok === false) return UNCERTAIN_ARTIFACT_ERRORS.has(error) ? 'unknown' : 'failed';
  return fallbackState;
}

/**
 * Parse artifact_deliver structured result into success/failure/unknown.
 * Guard rejection or non-JSON text returns null (isError stays a tool failure).
 */
export function classifyArtifactDeliveryResult(content, args = {}, callId = null) {
  let parsed;
  try { parsed = typeof content === 'string' ? JSON.parse(content) : content; } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.ok !== 'boolean') return null;
  const argsObject = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const artifactId = typeof parsed.artifactId === 'string' ? parsed.artifactId : null;
  const key = typeof argsObject.key === 'string' ? argsObject.key : null;
  const name = typeof parsed.name === 'string' ? parsed.name : (typeof argsObject.file === 'string' ? argsObject.file : null);
  const canonicalKey = artifactId || (key ? `key:${key}` : (callId || 'artifact'));
  if (parsed.ok === true) return { ok: true, canonicalKey, artifactId, key };
  const state = typeof parsed.state === 'string' ? parsed.state : null;
  const error = typeof parsed.error === 'string' ? parsed.error : null;
  const uncertain = state === 'unknown' || UNCERTAIN_ARTIFACT_ERRORS.has(error);
  const reasonCode = uncertain ? 'delivery-uncertain' : 'delivery-incomplete';
  return {
    ok: false, canonicalKey, artifactId, key,
    pending: {
      kind: 'artifact',
      artifactId,
      key,
      name,
      state: state ?? (uncertain ? 'unknown' : 'failed'),
      status: uncertain ? 'unknown' : 'failed',
      error: error ?? (uncertain ? 'delivery-uncertain' : 'delivery-failed'),
      reasonCode,
    },
  };
}
