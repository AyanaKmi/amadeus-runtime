// R07/B06 unified citation locator projection.
// Only real, evidenced fields are copied; missing fields are omitted instead of fabricated.
import { isPositiveSafeInteger } from '../../kernel/numbers.js';
import { citationLabel } from './citation-label.js';

export const CITATION_FIELDS = Object.freeze([
  'sourceType', 'sourceId', 'title', 'itemId', 'chunkId', 'revision',
  'page', 'sheet', 'rowRange', 'slide', 'paragraph', 'url', 'publishedAt', 'retrievedAt'
]);

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const cleanText = (value, max = 512) => {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
};
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const cleanRevision = value => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const text = cleanText(value, 128);
    return text || undefined;
  }
  return undefined;
};
const validTimestamp = value => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === 'string') {
    const text = cleanText(value, 64);
    if (!text) return undefined;
    return Number.isNaN(Date.parse(text)) ? undefined : text;
  }
  return undefined;
};
const validUrl = value => {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > 2048) return undefined;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    // Do not keep embedded credentials in citation URLs.
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
};
const normalizeRange = (input) => {
  let start;
  let end;
  if (Array.isArray(input) && input.length === 2) {
    [start, end] = input;
  } else if (typeof input === 'string') {
    const match = input.trim().match(/^(\d+)\s*[-–~]\s*(\d+)$/);
    if (!match) return undefined;
    start = Number(match[1]);
    end = Number(match[2]);
  } else if (plainObject(input)) {
    start = input.start ?? input.from ?? input.rowStart ?? input.lineStart;
    end = input.end ?? input.to ?? input.rowEnd ?? input.lineEnd;
  } else {
    return undefined;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return undefined;
  return { start, end };
};

/**
 * Build the unified citation locator shape from heterogeneous source hits.
 * Missing or invalid values are dropped; rowRange is never invented.
 *
 * @param {object} input
 * @returns {object} citation locator containing only evidenced fields
 */
export function buildCitationLocator(input = {}) {
  const raw = plainObject(input) ? input : {};
  const locator = plainObject(raw.locator) ? raw.locator : {};
  const citation = {};

  const sourceType = cleanText(raw.sourceType ?? raw.source?.type, 48);
  if (sourceType) citation.sourceType = sourceType;
  const sourceId = cleanText(raw.sourceId ?? raw.source?.id ?? raw.refId ?? raw.fileId ?? raw.docId, 160);
  if (sourceId) citation.sourceId = sourceId;
  const title = cleanText(raw.title ?? raw.fileName ?? raw.name, 300);
  if (title) citation.title = title;
  const itemId = cleanText(raw.itemId, 160);
  if (itemId) citation.itemId = itemId;
  const chunkId = cleanText(raw.chunkId, 200);
  if (chunkId) citation.chunkId = chunkId;
  const revision = cleanRevision(raw.revision ?? raw.version);
  if (revision !== undefined) citation.revision = revision;

  const page = raw.page ?? locator.page;
  if (isPositiveSafeInteger(page)) citation.page = page;
  const sheet = cleanText(raw.sheet ?? locator.sheet, 200);
  if (sheet) citation.sheet = sheet;
  const rowRange = normalizeRange(raw.rowRange ?? locator.rowRange
    ?? (locator.rowStart !== undefined || locator.rowEnd !== undefined
      ? { start: locator.rowStart ?? locator.rowEnd, end: locator.rowEnd ?? locator.rowStart }
      : (isPositiveSafeInteger(locator.row) ? { start: locator.row, end: locator.row } : undefined)));
  if (rowRange) citation.rowRange = rowRange;
  const slide = raw.slide ?? locator.slide;
  if (isPositiveSafeInteger(slide)) citation.slide = slide;
  const paragraph = raw.paragraph ?? locator.paragraph;
  if (isPositiveSafeInteger(paragraph)) citation.paragraph = paragraph;
  const url = validUrl(raw.url ?? locator.url);
  if (url) citation.url = url;
  const publishedAt = validTimestamp(raw.publishedAt);
  if (publishedAt) citation.publishedAt = publishedAt;
  const retrievedAt = validTimestamp(raw.retrievedAt);
  if (retrievedAt) citation.retrievedAt = retrievedAt;
  return citation;
}

/** Human-readable locator suffix without inventing missing locator fields. */
export function formatLocatorSuffix(citation = {}) {
  const parts = [];
  if (citation.page) parts.push(`第${citation.page}页`);
  if (citation.sheet) parts.push(`工作表 ${citation.sheet}`);
  if (citation.rowRange) parts.push(`第${citation.rowRange.start}-${citation.rowRange.end}行`);
  if (citation.slide) parts.push(`第${citation.slide}张幻灯片`);
  if (citation.paragraph) parts.push(`第${citation.paragraph}段`);
  return parts.length ? `（${parts.join('，')}）` : '';
}

/**
 * Reuse the formal corpus citation label style.
 * @param {object} input citation locator or source card
 * @param {{org?: string, importedAt?: string|number}} [options]
 */
export function renderCitationLabel(input = {}, options = {}) {
  const citation = plainObject(input.citation) ? input.citation : buildCitationLocator(input);
  return citationLabel({
    title: citation.title,
    org: options.org ?? input.org,
    importedAt: options.importedAt ?? input.importedAt ?? citation.retrievedAt ?? citation.publishedAt
  });
}

/** Formal label + optional readable excerpt locator. */
export function renderCitation(input = {}, options = {}) {
  const citation = plainObject(input.citation) ? input.citation : buildCitationLocator(input);
  const label = renderCitationLabel(input, options);
  if (options.includeLocator === false) return label;
  const suffix = formatLocatorSuffix(citation);
  if (!suffix) return label;
  return label.replace(/】$/, `】${suffix}`);
}

export function validateCitationLocator(citation) {
  if (!plainObject(citation)) return false;
  return Object.keys(citation).every(key => CITATION_FIELDS.includes(key));
}
