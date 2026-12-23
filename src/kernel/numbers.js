// Minimal explicit numbers policy kernel.
// No implicit String()/Number() coercion on arbitrary objects or booleans.
// Scope: strict positive safe-integer validation, config positive-integer
// parsing, domain truncation normalization (with explicit min/max), and
// explicit default application. No universal parseNumber/normalizeFiniteNumber.
// Zero imports, zero third-party dependencies.

export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const CANONICAL_POSITIVE_INTEGER = /^[1-9]\d*$/;
const DECIMAL_TEXT = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/**
 * Strict positive safe-integer predicate. Numbers only; no coercion.
 */
export function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Configuration parser: accepts a positive safe integer number or a trimmed
 * canonical base-10 positive integer string (no leading zero, sign, decimal,
 * exponent, hex, empty string, boolean, null/undefined, array/object).
 * Returns null when invalid; callers apply defaults explicitly with `??`.
 */
export function parsePositiveSafeIntegerConfig(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!CANONICAL_POSITIVE_INTEGER.test(text)) return null;
    const number = Number(text);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  }
  return null;
}

/**
 * Domain normalization for metadata where truncation toward zero is explicitly
 * intended (e.g. media/vision pixel sizes, frame counts, byte caps).
 * Accepts a finite number or a trimmed plain decimal string only. Rejects
 * booleans, nulls, arrays, objects, NaN/Infinity, hex/exponent strings, and
 * values whose truncated result is outside [min, max] (max capped at safe int).
 * Returns null when invalid; callers apply defaults explicitly with `??`.
 */
export function normalizePositiveIntegerTrunc(value, { min = 1, max = MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(min) || min < 1) throw new RangeError('min must be a positive safe integer');
  if (!Number.isSafeInteger(max) || max < min) throw new RangeError('max must be a safe integer >= min');
  let number;
  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!DECIMAL_TEXT.test(text)) return null;
    number = Number(text);
  } else {
    return null;
  }
  if (!Number.isFinite(number) || number <= 0) return null;
  const truncated = Math.trunc(number);
  if (!Number.isSafeInteger(truncated) || truncated < min || truncated > max) return null;
  return truncated;
}

/**
 * Explicit default application layer: parsers return null, callers do
 * `parse(value) ?? fallback`; never use `||` on numeric results.
 */
export function applyDefault(parsed, fallback) {
  return parsed === null || parsed === undefined ? fallback : parsed;
}
