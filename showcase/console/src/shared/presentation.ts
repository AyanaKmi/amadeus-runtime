/**
 * Shared presentation helpers for renderer view models.
 * Pure functions only: no DOM, API, or state imports.
 */

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'running';

export type Rec = Record<string, any>;

export function isRec(value: unknown): value is Rec {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function rec(value: unknown): Rec {
  return isRec(value) ? value : {};
}

export function firstValue(...values: unknown[]): unknown {
  for (const value of values) if (value !== undefined && value !== null) return value;
  return undefined;
}

export function firstString(...values: unknown[]): string {
  for (const value of values) if (typeof value === 'string' && value.trim() !== '') return value;
  return '';
}

export function firstNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

export function firstBool(...values: unknown[]): boolean | null {
  for (const value of values) {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
  }
  return null;
}

export function compactJson(value: unknown, max = 180): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.length > max ? value.slice(0, max) + '…' : value;
  try {
    const text = JSON.stringify(value);
    return text.length > max ? text.slice(0, max) + '…' : text;
  } catch { return String(value); }
}

export function errorText(
  error: unknown,
  fallback: (value: unknown) => string = (value) => compactJson(value, 240)
): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  const value = rec(error);
  const code = firstString(value.code, value.errorCode);
  const message = firstString(value.message, value.detail, value.error);
  if (code && message && code !== message) return `${code} · ${message}`;
  return code || message || fallback(error);
}

export function fmtNumber(value: unknown, fallback = '—'): string {
  const n = firstNumber(value);
  return n == null ? fallback : n.toLocaleString('zh-CN');
}

export function fmtBytes(value: unknown, fallback = '—'): string {
  const bytes = firstNumber(value);
  if (bytes == null || bytes < 0) return fallback;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 100 ? size.toFixed(0) : size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${units[unit]}`;
}

export function fmtMs(value: unknown, fallback = '—'): string {
  const ms = firstNumber(value);
  if (ms == null) return fallback;
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${ms >= 100 ? Math.round(ms) : ms.toFixed(1)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export interface FmtTimeOptions {
  /** Out-of-range finite numbers return fallback instead of "Invalid Date". */
  invalidNumericFallback?: boolean;
}

export function fmtTime(value: unknown, fallback = '—', options: FmtTimeOptions = {}): string {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime()) && options.invalidNumericFallback) return fallback;
    return date.toLocaleString('zh-CN');
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN');
  }
  return fallback;
}
