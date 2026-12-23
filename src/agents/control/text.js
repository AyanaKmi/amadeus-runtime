// Shared bounded text handling for external-agent results and approval displays.
// Pure functions only: no transport, task store or logging.
import { redactSensitiveText } from '../../../shared/redaction.js';

export const MAX_RESULT_CHARACTERS = 4000;
export const MAX_RESULT_JSON_BYTES = 12 * 1024;

const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** Deterministic normalization + shared obvious-credential redaction. Not a general DLP. */
export function sanitizeText(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toWellFormed().replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    .replace(CONTROL, '').trim();
  return redactSensitiveText(normalized) || undefined;
}

/**
 * Bound by both Unicode code points and serialized JSON bytes. The suffix is
 * appended only when truncation actually happened.
 */
export function boundText(value, {
  maxCharacters = MAX_RESULT_CHARACTERS,
  maxJsonBytes = MAX_RESULT_JSON_BYTES,
  suffix = '\n……（结果过长，已截断）'
} = {}) {
  const normalized = sanitizeText(value);
  if (!normalized) return undefined;
  const points = [];
  let bytes = 2, truncated = false;
  for (const point of normalized) {
    const size = Buffer.byteLength(JSON.stringify(point)) - 2;
    if (points.length >= maxCharacters || bytes + size > maxJsonBytes) { truncated = true; break; }
    points.push(point); bytes += size;
  }
  if (!truncated) return points.join('');
  const suffixPoints = Array.from(suffix), suffixBytes = Buffer.byteLength(JSON.stringify(suffix)) - 2;
  while (points.length + suffixPoints.length > maxCharacters || bytes + suffixBytes > maxJsonBytes) {
    if (!points.length) return undefined;
    bytes -= Buffer.byteLength(JSON.stringify(points.pop())) - 2;
  }
  return points.join('').trimEnd() + suffix;
}

/** Existing result-summary contract: <=4000 code points, <=12 KiB JSON. */
export function extractResultSummary(value) {
  return boundText(value);
}

/** Smaller display budget for notifications/approvals; same redaction rules. */
export function boundedDisplay(value, maxCharacters = 1000) {
  return boundText(value, { maxCharacters, suffix: '\n……（内容过长，已截断）' });
}
