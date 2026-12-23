// R08 temporary document RAG for authorized FileRefs.
// Ephemeral, in-memory, scope-isolated (chatKey + sessionId), never persisted into permanent Corpus.
// Supports PDF/DOCX/XLSX/PPTX/TXT/MD with format-aware chunking, lexical index, optional semantic
// index via the existing Embedding Provider interface, and pure lexical fallback.
import { createHash } from 'node:crypto';
import { isPositiveSafeInteger } from '../../kernel/numbers.js';
import { TEMP_RAG_FORMAT_ALIASES, TEMP_RAG_EXTENSION_FORMATS } from '../../../shared/file-eligibility.js';
import { buildCitationLocator } from './citation-locator.js';

export const TEMP_RAG_CHUNK_VERSION = 'temp-doc-chunk-v1';
export const TEMP_RAG_FORMATS = Object.freeze(['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md']);
export const DEFAULT_TEMP_RAG_LIMITS = Object.freeze({
  maxCharsPerChunk: 1000,
  maxChunksPerDocument: 400,
  maxTotalChunks: 2000,
  maxDocuments: 32,
  maxTotalIndexChars: 250000,
  maxInputTextChars: 500000,
  maxQueryChars: 512,
  maxTopK: 20,
  cacheMaxEntries: 16,
  defaultTtlMs: 30 * 60 * 1000,
  searchTimeoutMs: 2000
});

const RRF_K = 60;

export class TempRagError extends Error {
  constructor(code, message = undefined) {
    super(message || code);
    this.name = 'TempRagError';
    this.code = code;
  }
  toJSON() { return { code: this.code, message: this.message }; }
}

const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value, max = 512) => String(value ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);
const cleanBlockText = (value) => String(value ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
const boundedInt = (value, fallback, min, max) =>
  (Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback);

const LIMITS_KEYS = Object.keys(DEFAULT_TEMP_RAG_LIMITS);
function resolveLimits(overrides = {}) {
  const source = plainObject(overrides) ? overrides : {};
  const limits = { ...DEFAULT_TEMP_RAG_LIMITS };
  for (const key of LIMITS_KEYS) {
    const value = source[key];
    if (isPositiveSafeInteger(value)) limits[key] = value;
  }
  limits.maxCharsPerChunk = Math.max(16, Math.min(8000, limits.maxCharsPerChunk));
  limits.maxQueryChars = Math.max(16, Math.min(4096, limits.maxQueryChars));
  limits.maxTopK = Math.max(1, Math.min(100, limits.maxTopK));
  limits.cacheMaxEntries = Math.max(0, Math.min(256, limits.cacheMaxEntries));
  return limits;
}

export function detectDocumentFormat({ format, fileName, name, extension } = {}) {
  const rawFormat = cleanText(format).toLowerCase();
  if (rawFormat) {
    const mapped = TEMP_RAG_FORMAT_ALIASES[rawFormat];
    if (!mapped) throw new TempRagError('UNSUPPORTED_FORMAT', `unsupported document format: ${rawFormat}`);
    return mapped;
  }
  const rawName = cleanText(fileName ?? name).toLowerCase();
  const ext = cleanText(extension ?? (rawName.includes('.') ? `.${rawName.split('.').pop()}` : '')).toLowerCase();
  const mapped = TEMP_RAG_EXTENSION_FORMATS[ext];
  if (!mapped) throw new TempRagError('UNSUPPORTED_FORMAT', 'unsupported document extension');
  return mapped;
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

function splitText(text, maxChars) {
  const input = String(text ?? '');
  if (!input) return [];
  const codePoints = Array.from(input);
  if (codePoints.length <= maxChars) return [input];
  const parts = [];
  let cursor = 0;
  while (cursor < codePoints.length) {
    let end = Math.min(codePoints.length, cursor + maxChars);
    if (end < codePoints.length) {
      const minEnd = cursor + Math.floor(maxChars * 0.55);
      let boundary = -1;
      for (let index = end; index >= minEnd; index -= 1) {
        const ch = codePoints[index - 1];
        const prev = codePoints[index - 2];
        if (ch === '\n' && prev === '\n') { boundary = index; break; }
      }
      if (boundary < 0) {
        for (let index = end; index >= minEnd; index -= 1) {
          if (codePoints[index - 1] === '\n') { boundary = index; break; }
        }
      }
      if (boundary < 0) {
        for (let index = end; index >= minEnd; index -= 1) {
          const ch = codePoints[index - 1];
          if ('。！？；.!?;，, '.includes(ch)) { boundary = index; break; }
        }
      }
      if (boundary > cursor) end = boundary;
    }
    const part = codePoints.slice(cursor, end).join('').trim();
    if (part) parts.push(part);
    cursor = end;
  }
  return parts;
}

function normalizeHeadingPath(value) {
  if (!Array.isArray(value)) return [];
  return value.map(entry => cleanText(entry, 200)).filter(Boolean).slice(0, 16);
}

const BLOCKED_META_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const META_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CONFLICT_FIELDS = Object.freeze(['conflictKey', 'value', 'claim', 'contradicts', 'conflictsWith']);

function sanitizeMetaValue(value, depth = 0, maxString = 500) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    return cleaned ? cleaned.slice(0, maxString) : undefined;
  }
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value.slice(0, 16)) {
      const clean = sanitizeMetaValue(item, depth + 1, maxString);
      if (clean !== undefined) out.push(clean);
    }
    return out;
  }
  if (plainObject(value)) {
    const out = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (++count > 32) break;
      if (!META_KEY_RE.test(key) || BLOCKED_META_KEYS.has(key)) continue;
      const clean = sanitizeMetaValue(item, depth + 1, maxString);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return undefined;
}

function sanitizeMetadata(raw) {
  if (!plainObject(raw)) return {};
  const clean = sanitizeMetaValue(raw, 0);
  return plainObject(clean) ? clean : {};
}

function cloneMetadata(raw) {
  return sanitizeMetadata(raw);
}

function sanitizeConflictScalar(value) {
  if (typeof value === 'string') {
    const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    return cleaned ? cleaned.slice(0, 500) : undefined;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  return undefined;
}

function extractConflictFields(meta, top = null) {
  const out = {};
  const read = key => {
    if (top && plainObject(top) && Object.prototype.hasOwnProperty.call(top, key) && top[key] !== undefined) return top[key];
    if (plainObject(meta) && Object.prototype.hasOwnProperty.call(meta, key) && meta[key] !== undefined) return meta[key];
    return undefined;
  };
  const conflictKey = read('conflictKey');
  if (typeof conflictKey === 'string' && conflictKey.trim()) out.conflictKey = conflictKey.trim().slice(0, 200);
  for (const key of ['value', 'claim']) {
    const value = sanitizeConflictScalar(read(key));
    if (value !== undefined) out[key] = value;
  }
  for (const key of ['contradicts', 'conflictsWith']) {
    const raw = read(key);
    if (!Array.isArray(raw)) continue;
    const values = raw
      .map(item => (typeof item === 'number' && Number.isFinite(item) ? String(item) : typeof item === 'string' ? item.trim().slice(0, 200) : ''))
      .filter(Boolean)
      .slice(0, 16);
    if (values.length) out[key] = values;
  }
  return out;
}

function mergeSegmentMetadata(segment, base = {}) {
  return sanitizeMetadata({
    ...(plainObject(segment?.meta) ? segment.meta : {}),
    ...base
  });
}

function normalizeSegmentLocator(raw) {
  const out = {};
  if (!plainObject(raw)) return out;
  for (const key of ['page', 'slide', 'paragraph', 'table', 'row', 'rowStart', 'rowEnd', 'lineStart', 'lineEnd']) {
    const value = raw[key];
    if (key === 'sheet') continue;
    if (isPositiveSafeInteger(value)) out[key] = value;
  }
  if (typeof raw.sheet === 'string' && raw.sheet.trim()) out.sheet = cleanText(raw.sheet, 200);
  if (plainObject(raw.rowRange)) {
    const range = { start: raw.rowRange.start, end: raw.rowRange.end };
    if (isPositiveSafeInteger(range.start) && isPositiveSafeInteger(range.end) && range.end >= range.start) out.rowRange = range;
  }
  if (plainObject(raw.lineRange)) {
    const range = { start: raw.lineRange.start, end: raw.lineRange.end };
    if (isPositiveSafeInteger(range.start) && isPositiveSafeInteger(range.end) && range.end >= range.start) out.lineRange = range;
  }
  return out;
}

function normalizeSegments(rawSegments) {
  if (!Array.isArray(rawSegments)) return [];
  const segments = [];
  for (const raw of rawSegments) {
    if (!plainObject(raw)) continue;
    const text = cleanBlockText(raw.text ?? raw.content ?? '');
    if (!text.trim()) continue;
    const rawMeta = {};
    if (plainObject(raw.metadata)) Object.assign(rawMeta, raw.metadata);
    if (plainObject(raw.meta)) Object.assign(rawMeta, raw.meta);
    for (const key of CONFLICT_FIELDS) {
      if (raw[key] !== undefined && rawMeta[key] === undefined) rawMeta[key] = raw[key];
    }
    segments.push({
      kind: cleanText(raw.kind ?? raw.type, 32) || 'section',
      locator: normalizeSegmentLocator(raw.locator),
      text,
      headingPath: normalizeHeadingPath(raw.headingPath ?? raw.headings),
      cells: Array.isArray(raw.cells) ? raw.cells : undefined,
      meta: sanitizeMetadata(rawMeta),
      index: Number.isSafeInteger(raw.index) ? raw.index : segments.length
    });
  }
  return segments;
}

function rawDocumentText(input, limits) {
  const raw = input.text ?? input.content ?? '';
  if (typeof raw !== 'string') return { text: '', truncated: false };
  const codePoints = Array.from(raw);
  if (codePoints.length > limits.maxInputTextChars) {
    return { text: codePoints.slice(0, limits.maxInputTextChars).join(''), truncated: true };
  }
  return { text: raw, truncated: false };
}

function coreChunk(kind, text, locator, headingPath, extra = {}) {
  const metadata = sanitizeMetadata(extra.metadata);
  const conflict = extractConflictFields(metadata, extra);
  return {
    kind,
    text: text.trim(),
    locator: { ...locator },
    headingPath: headingPath.slice(),
    tableHeader: extra.tableHeader ? cleanText(extra.tableHeader, 400) : null,
    metadata,
    ...conflict
  };
}

function chunkPagedSegments(segments, format, limits) {
  const chunks = [];
  for (const segment of segments) {
    const locator = {};
    if (format === 'pdf' && isPositiveSafeInteger(segment.locator.page)) locator.page = segment.locator.page;
    if (format === 'pptx' && isPositiveSafeInteger(segment.locator.slide)) locator.slide = segment.locator.slide;
    for (const part of splitText(segment.text, limits.maxCharsPerChunk)) {
      chunks.push(coreChunk(segment.kind || (format === 'pdf' ? 'page' : 'slide'), part, locator,
        segment.headingPath, {
          tableHeader: segment.meta?.tableHeader,
          metadata: mergeSegmentMetadata(segment, { format, segmentIndex: segment.index })
        }));
    }
  }
  return chunks;
}

function chunkDocxSegments(segments, limits) {
  const chunks = [];
  for (const segment of segments) {
    const locator = {};
    if (isPositiveSafeInteger(segment.locator.paragraph)) locator.paragraph = segment.locator.paragraph;
    if (isPositiveSafeInteger(segment.locator.table)) locator.table = segment.locator.table;
    if (isPositiveSafeInteger(segment.locator.row)) locator.row = segment.locator.row;
    let tableHeader = segment.meta?.tableHeader ? cleanText(segment.meta.tableHeader, 400) : null;
    const baseMetadata = { format: 'docx', segmentIndex: segment.index, kind: segment.kind };
    if (segment.kind === 'table' || segment.kind === 'row') {
      if (!tableHeader) {
        const firstLine = segment.text.split(/\r?\n/).map(line => cleanText(line, 400)).find(Boolean);
        tableHeader = firstLine || null;
      }
      if (segment.kind === 'table') baseMetadata.tableHeader = true;
    }
    const metadata = mergeSegmentMetadata(segment, baseMetadata);
    for (const part of splitText(segment.text, limits.maxCharsPerChunk)) {
      chunks.push(coreChunk(segment.kind, part, locator, segment.headingPath, { tableHeader, metadata }));
    }
  }
  return chunks;
}

function chunkXlsxSegments(segments, limits) {
  const chunks = [];
  const headers = new Map();
  let group = null;

  const flush = () => {
    if (!group) return;
    const locator = {};
    if (group.sheet) locator.sheet = group.sheet;
    if (group.startRow) locator.rowRange = { start: group.startRow, end: group.endRow ?? group.startRow };
    const header = headers.get(group.sheet || '') || group.tableHeader || null;
    for (const part of splitText(group.text, limits.maxCharsPerChunk)) {
      chunks.push(coreChunk('row', part, locator, group.headingPath, {
        tableHeader: group.tableHeader || header,
        metadata: mergeSegmentMetadata({ meta: group.meta }, {
          format: 'xlsx', sheet: group.sheet || null, rowRange: locator.rowRange ?? null
        })
      }));
    }
    group = null;
  };

  for (const segment of segments) {
    const metaSignature = JSON.stringify(segment.meta ?? {});
    const sheet = cleanText(segment.locator.sheet ?? segment.meta?.sheet, 200);
    const row = isPositiveSafeInteger(segment.locator.row) ? segment.locator.row
      : isPositiveSafeInteger(segment.locator.rowStart) ? segment.locator.rowStart : null;
    const rowEnd = isPositiveSafeInteger(segment.locator.rowEnd) ? segment.locator.rowEnd : row;
    const headerText = segment.meta?.tableHeader ? cleanText(segment.meta.tableHeader, 400) : null;
    const sheetKey = sheet || '';
    if (!headers.has(sheetKey) && segment.meta?.tableHeader) headers.set(sheetKey, headerText);
    if (!headers.has(sheetKey) && row !== null) headers.set(sheetKey, cleanText(segment.text.split(/\r?\n/)[0], 400));
    const tableHeader = headerText || headers.get(sheetKey) || null;
    const headingPath = segment.headingPath.length
      ? segment.headingPath
      : (sheet ? [sheet] : []);
    const text = segment.text.trim();
    const rangeEnd = rowEnd && row ? Math.max(row, rowEnd) : row;
    if (group && group.sheet === sheet && row !== null && group.endRow !== null
      && row === group.endRow + 1
      && group.metaSignature === metaSignature
      && group.headingPath.join('\u0000') === headingPath.join('\u0000')
      && group.text.length + 1 + text.length <= limits.maxCharsPerChunk) {
      group.text += `\n${text}`;
      group.endRow = rangeEnd;
      continue;
    }
    if (group) flush();
    if (row === null) {
      for (const part of splitText(text, limits.maxCharsPerChunk)) {
        const locator = sheet ? { sheet } : {};
        chunks.push(coreChunk('row', part, locator, headingPath, {
          tableHeader: tableHeader || null,
          metadata: mergeSegmentMetadata(segment, { format: 'xlsx', sheet: sheet || null, rowRange: null })
        }));
      }
      continue;
    }
    if (text.length > limits.maxCharsPerChunk) {
      const locator = { sheet, rowRange: { start: row, end: rangeEnd } };
      if (!sheet) delete locator.sheet;
      for (const part of splitText(text, limits.maxCharsPerChunk)) {
        chunks.push(coreChunk('row', part, locator, headingPath, {
          tableHeader: tableHeader || null,
          metadata: mergeSegmentMetadata(segment, { format: 'xlsx', sheet: sheet || null, rowRange: locator.rowRange })
        }));
      }
      continue;
    }
    group = {
      sheet, startRow: row, endRow: rangeEnd, text, headingPath,
      tableHeader: tableHeader || null,
      meta: cloneMetadata(segment.meta), metaSignature
    };
  }
  flush();
  return chunks;
}

function chunkRawTextLines(text, format, limits) {
  const lines = text.split(/\r?\n/);
  const chunks = [];
  const headingStack = [];
  let buffer = [];
  let bufferStart = null;
  let bufferEnd = null;
  let bufferHeading = [];
  let bufferLength = 0;

  const flush = () => {
    if (!buffer.length) return;
    const joined = buffer.join('\n').trim();
    if (joined) {
      const start = bufferStart;
      const end = bufferEnd;
      const parts = Array.from(joined).length <= limits.maxCharsPerChunk
        ? [joined]
        : splitText(joined, limits.maxCharsPerChunk);
      for (const part of parts) {
        chunks.push(coreChunk('text', part, { lineRange: { start, end } }, bufferHeading, {
          metadata: { format }
        }));
      }
    }
    buffer = [];
    bufferStart = null;
    bufferEnd = null;
    bufferHeading = [];
    bufferLength = 0;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index];
    if (format === 'md') {
      let cursor = 0;
      let leadingSpaces = 0;
      while (leadingSpaces < 3 && cursor < line.length && /\s/.test(line[cursor])) {
        cursor += 1;
        leadingSpaces += 1;
      }
      const hashStart = cursor;
      while (cursor < line.length && cursor - hashStart < 6 && line[cursor] === '#') cursor += 1;
      const level = cursor - hashStart;
      const wsStart = cursor;
      while (cursor < line.length && /\s/.test(line[cursor])) cursor += 1;
      if (level > 0 && cursor > wsStart) {
        flush();
        const bodyStart = cursor === line.length ? cursor - 1 : cursor;
        let headingText = line.slice(bodyStart).trimEnd();
        let headingEnd = headingText.length;
        while (headingEnd > 1 && headingText.charCodeAt(headingEnd - 1) === 35) headingEnd -= 1;
        headingText = headingText.slice(0, headingEnd).trimEnd();
        const title = cleanText(headingText, 200);
        while (headingStack.length && headingStack[headingStack.length - 1].level >= level) headingStack.pop();
        if (title) headingStack.push({ level, title });
        continue;
      }
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const currentHeading = headingStack.map(entry => entry.title);
    const headingChanged = buffer.length > 0
      && bufferHeading.join('\u0000') !== currentHeading.join('\u0000');
    if (headingChanged) flush();
    const codePoints = Array.from(line);
    if (codePoints.length > limits.maxCharsPerChunk) {
      flush();
      for (const part of splitText(line, limits.maxCharsPerChunk)) {
        chunks.push(coreChunk('text', part, { lineRange: { start: lineNumber, end: lineNumber } },
          currentHeading, { metadata: { format } }));
      }
      continue;
    }
    if (buffer.length && bufferLength + 1 + line.length > limits.maxCharsPerChunk) flush();
    if (!buffer.length) {
      bufferStart = lineNumber;
      bufferHeading = currentHeading;
    }
    buffer.push(line);
    bufferEnd = lineNumber;
    bufferLength += (buffer.length > 1 ? 1 : 0) + line.length;
  }
  flush();
  return chunks;
}

function chunkTextSegments(segments, format, limits) {
  const chunks = [];
  for (const segment of segments) {
    const locator = {};
    if (isPositiveSafeInteger(segment.locator.lineStart)) {
      const start = segment.locator.lineStart;
      const end = isPositiveSafeInteger(segment.locator.lineEnd) ? segment.locator.lineEnd : start;
      locator.lineRange = { start, end: Math.max(start, end) };
    } else if (segment.locator.lineRange) {
      locator.lineRange = { ...segment.locator.lineRange };
    }
    const headingPath = segment.headingPath;
    for (const part of splitText(segment.text, limits.maxCharsPerChunk)) {
      chunks.push(coreChunk('text', part, locator, headingPath, {
        tableHeader: segment.meta?.tableHeader,
        metadata: mergeSegmentMetadata(segment, { format, segmentIndex: segment.index })
      }));
    }
  }
  return chunks;
}

function hashInputContent(input, normalizedSegments) {
  const hash = createHash('sha256');
  if (typeof input.contentSha256 === 'string' && /^[0-9a-f]{64}$/i.test(input.contentSha256)) {
    if (!normalizedSegments.length) return input.contentSha256.toLowerCase();
    hash.update(input.contentSha256.toLowerCase());
    hash.update('\u0000metadata\u0000');
  }
  if (normalizedSegments.length) {
    for (const segment of normalizedSegments) {
      hash.update(segment.kind);
      hash.update('\u0000');
      hash.update(JSON.stringify(segment.locator));
      hash.update('\u0000');
      hash.update(JSON.stringify(segment.headingPath));
      hash.update('\u0000');
      hash.update(JSON.stringify(segment.meta ?? {}));
      hash.update('\u0000');
      hash.update(segment.text);
      hash.update('\u0001');
    }
    return hash.digest('hex');
  }
  hash.update(String(input.text ?? input.content ?? ''));
  return hash.digest('hex');
}

/**
 * Format-aware chunking for temporary documents.
 * Accepts Document Worker extract segments/blocks or raw txt/md text.
 *
 * @param {object} input { format, fileName?, title?, segments?, blocks?, text?, contentSha256?, metadata? }
 * @param {{limits?: object}} [options]
 * @returns {{format:string, contentKey:string, chunks:object[], truncated:boolean, warnings:string[]}}
 */
export function chunkDocument(input = {}, options = {}) {
  if (!plainObject(input)) throw new TempRagError('INVALID_INPUT', 'document input must be an object');
  const limits = resolveLimits(options.limits);
  const format = detectDocumentFormat({
    format: input.format,
    fileName: input.fileName ?? input.name ?? input.title,
    extension: input.extension
  });
  const rawSegments = Array.isArray(input.segments) ? input.segments
    : Array.isArray(input.blocks) ? input.blocks : null;
  const normalizedSegments = rawSegments ? normalizeSegments(rawSegments) : [];
  const raw = rawDocumentText(input, limits);
  const contentKey = hashInputContent(input, normalizedSegments);
  let chunks;
  let truncated = raw.truncated;
  if (normalizedSegments.length) {
    if (format === 'pdf' || format === 'pptx') chunks = chunkPagedSegments(normalizedSegments, format, limits);
    else if (format === 'docx') chunks = chunkDocxSegments(normalizedSegments, limits);
    else if (format === 'xlsx') chunks = chunkXlsxSegments(normalizedSegments, limits);
    else chunks = chunkTextSegments(normalizedSegments, format, limits);
  } else if (raw.text.trim()) {
    if (format === 'xlsx') {
      chunks = chunkRawTextLines(raw.text, 'txt', limits).map(chunk => ({ ...chunk, kind: 'row' }));
    } else {
      chunks = chunkRawTextLines(raw.text, format, limits);
    }
  } else {
    chunks = [];
  }
  chunks = chunks.filter(chunk => chunk.text);
  if (chunks.length > limits.maxChunksPerDocument) {
    chunks = chunks.slice(0, limits.maxChunksPerDocument);
    truncated = true;
  }
  const warnings = [];
  if (truncated) warnings.push(raw.truncated ? 'input-truncated' : 'chunk-limit-truncated');
  return { format, contentKey, chunks, truncated, warnings };
}

// ---------------------------------------------------------------------------
// Ephemeral retrieval
// ---------------------------------------------------------------------------

const LATIN_RE = /[a-z0-9]+(?:[._-][a-z0-9]+)*/g;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;

export function tokenizeRagText(text) {
  const normalized = String(text ?? '').normalize('NFKC').toLowerCase();
  const tokens = [];
  for (const match of normalized.match(LATIN_RE) ?? []) {
    tokens.push(match);
    if (/[._-]/.test(match)) {
      for (const part of match.split(/[._-]+/)) if (part) tokens.push(part);
    }
  }
  for (const run of normalized.match(CJK_RE) ?? []) {
    if (run.length === 1) {
      tokens.push(run);
    } else {
      for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2));
    }
  }
  return tokens;
}

function tokenFrequencyMap(tokens) {
  const map = new Map();
  for (const token of tokens) map.set(token, (map.get(token) ?? 0) + 1);
  return map;
}

function normalizeScope(scope, fallback = {}) {
  const raw = plainObject(scope) ? scope : {};
  const chatKey = cleanText(raw.chatKey ?? fallback.chatKey, 160);
  const sessionId = cleanText(raw.sessionId ?? fallback.sessionId, 160);
  if (!chatKey || !sessionId) throw new TempRagError('INVALID_SCOPE', 'chatKey and sessionId are required');
  return { chatKey, sessionId };
}

const scopeKeyOf = (chatKey, sessionId) => `${chatKey}\u0000${sessionId}`;
const docKeyOf = (chatKey, sessionId, refId) => `${chatKey}\u0000${sessionId}\u0000${refId}`;
const vectorOf = value => {
  if (!value || typeof value.length !== 'number' || value.length === 0) return null;
  const out = new Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    const number = Number(value[index]);
    if (!Number.isFinite(number)) return null;
    out[index] = number;
  }
  return out;
};
const cosineSimilarity = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return null;
  let dot = 0; let normA = 0; let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  if (normA === 0 || normB === 0) return null;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
};
const safeProviderError = error => {
  if (!error) return { code: 'embedding-failed' };
  const code = typeof error.code === 'string' ? error.code.slice(0, 64) : 'embedding-failed';
  return { code };
};

/**
 * Create an ephemeral temporary-document RAG index.
 *
 * @param {{
 *   limits?: object,
 *   now?: () => number,
 *   authorize?: (context: object) => boolean | Promise<boolean>,
 *   embeddingProvider?: {embedDocuments?: Function, embedQuery?: Function, enabled?: boolean},
 *   semantic?: boolean
 * }} [options]
 */
export function createTemporaryDocumentRag(options = {}) {
  const limits = resolveLimits(options.limits);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const authorize = typeof options.authorize === 'function' ? options.authorize : null;
  const provider = options.embeddingProvider ?? null;
  const semanticEnabled = options.semantic !== false;
  const docs = new Map();
  const cache = new Map();
  const postings = new Map();
  const df = new Map();
  const stats = {
    added: 0, removed: 0, searches: 0, lexicalFallbacks: 0,
    embeddingRequests: 0, embeddingErrors: 0,
    cacheHits: 0, cacheMisses: 0
  };
  let totalChunks = 0;
  let totalLength = 0;
  let totalIndexChars = 0;

  const providerAvailable = () => Boolean(provider && semanticEnabled
    && typeof provider.embedDocuments === 'function'
    && typeof provider.embedQuery === 'function'
    && provider.enabled !== false
    && provider.options?.enabled !== false);

  async function isAuthorized(refId, chatKey, sessionId, operation, doc = null) {
    if (!authorize) return true;
    try {
      const allowed = await authorize({
        refId, chatKey, sessionId, scope: { chatKey, sessionId }, operation,
        document: doc ? { refId: doc.refId, title: doc.title, format: doc.format, revision: doc.revision } : undefined
      });
      return allowed === true;
    } catch {
      return false;
    }
  }

  function clearCacheReferences(refId) {
    for (const [key, entry] of cache) {
      if (entry.refs) {
        entry.refs.delete(refId);
        if (entry.refs.size === 0) cache.delete(key);
      }
    }
  }

  function forgetCachedRef(refId) {
    if (!refId) return;
    for (const doc of docs.values()) if (doc.refId === refId) return;
    clearCacheReferences(refId);
  }

  function removeDocEntry(key) {
    const doc = docs.get(key);
    if (!doc) return;
    docs.delete(key);
    totalChunks -= doc.chunks.length;
    totalIndexChars -= doc.indexChars;
    for (let chunkIndex = 0; chunkIndex < doc.chunks.length; chunkIndex += 1) {
      const chunk = doc.chunks[chunkIndex];
      totalLength -= chunk.length;
      for (const token of chunk.uniqueTokens) {
        const map = postings.get(token);
        if (map) {
          map.delete(`${key}\u0000${chunkIndex}`);
          if (map.size === 0) postings.delete(token);
        }
        const next = (df.get(token) ?? 0) - 1;
        if (next <= 0) df.delete(token); else df.set(token, next);
      }
    }
    stats.removed += 1;
  }

  function purgeExpired() {
    const current = now();
    let purged = 0;
    const removedRefs = new Set();
    for (const [key, doc] of [...docs]) {
      if (doc.expiresAt <= current) {
        removeDocEntry(key);
        removedRefs.add(doc.refId);
        purged += 1;
      }
    }
    for (const refId of removedRefs) forgetCachedRef(refId);
    return purged;
  }

  function getCached(contentKey, format) {
    const key = `${TEMP_RAG_CHUNK_VERSION}|${format}|${limits.maxCharsPerChunk}|${contentKey}`;
    if (limits.cacheMaxEntries <= 0) return null;
    const entry = cache.get(key);
    if (!entry) return null;
    cache.delete(key);
    cache.set(key, entry);
    return { key, entry };
  }

  function putCached(key, format, contentKey, chunks, truncated, warnings, refId) {
    if (limits.cacheMaxEntries <= 0) return;
    const existing = cache.get(key);
    if (existing) {
      existing.refs.add(refId);
      cache.delete(key);
      cache.set(key, existing);
      return;
    }
    cache.set(key, {
      refs: new Set([refId]),
      format, contentKey,
      template: chunks.map(chunk => ({
        kind: chunk.kind,
        text: chunk.text,
        locator: { ...chunk.locator, ...(plainObject(chunk.locator.rowRange) ? { rowRange: { ...chunk.locator.rowRange } } : {}),
          ...(plainObject(chunk.locator.lineRange) ? { lineRange: { ...chunk.locator.lineRange } } : {}) },
        headingPath: chunk.headingPath.slice(),
        tableHeader: chunk.tableHeader,
        metadata: cloneMetadata(chunk.metadata),
        ...extractConflictFields(chunk.metadata, chunk)
      })),
      truncated,
      warnings: warnings.slice()
    });
    while (cache.size > limits.cacheMaxEntries) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  }

  function materializeChunks(template, { refId, title, revision }) {
    return template.map((core, ordinal) => {
      const chunkId = `${refId}#c${ordinal}`;
      const titlePath = title ? [title, ...core.headingPath] : core.headingPath.slice();
      const citation = buildCitationLocator({
        sourceType: 'temp_document',
        sourceId: refId,
        title,
        chunkId,
        revision,
        ...core.locator
      });
      const metadata = cloneMetadata(core.metadata);
      const conflict = extractConflictFields(metadata, core);
      return {
        chunkId,
        ordinal,
        sourceType: 'temp_document',
        sourceId: refId,
        refId,
        title,
        kind: core.kind,
        text: core.text,
        locator: core.locator,
        headingPath: core.headingPath,
        titlePath,
        tableHeader: core.tableHeader,
        metadata,
        ...conflict,
        citation
      };
    });
  }

  function indexDoc(doc) {
    doc.indexChars = 0;
    for (let chunkIndex = 0; chunkIndex < doc.chunks.length; chunkIndex += 1) {
      const chunk = doc.chunks[chunkIndex];
      const indexText = [
        chunk.titlePath.join(' '),
        chunk.tableHeader ?? '',
        chunk.text
      ].join('\n');
      const tokens = tokenizeRagText(indexText).slice(0, 4096);
      const tf = tokenFrequencyMap(tokens);
      chunk.tokens = tokens;
      chunk.length = tokens.length;
      chunk.uniqueTokens = [...tf.keys()];
      chunk.searchText = indexText;
      doc.indexChars += chunk.text.length;
      totalChunks += 1;
      totalLength += chunk.length;
      for (const [token, count] of tf) {
        let map = postings.get(token);
        if (!map) { map = new Map(); postings.set(token, map); }
        map.set(`${doc.key}\u0000${chunkIndex}`, { docKey: doc.key, chunkIndex, tf: count });
        df.set(token, (df.get(token) ?? 0) + 1);
      }
    }
    totalIndexChars += doc.indexChars;
  }

  async function addDocument(input = {}, addOptions = {}) {
    if (!plainObject(input)) throw new TempRagError('INVALID_INPUT', 'document input must be an object');
    const signal = addOptions.signal ?? input.signal ?? null;
    if (signal?.aborted) throw new TempRagError('CANCELLED', 'document indexing cancelled');
    const scope = normalizeScope(input.scope ?? { chatKey: input.chatKey, sessionId: input.sessionId }, input);
    const refId = cleanText(input.refId ?? input.fileId ?? input.sourceId, 160);
    if (!refId) throw new TempRagError('INVALID_INPUT', 'refId/fileId is required');
    const authorizedInput = authorize
      ? await isAuthorized(refId, scope.chatKey, scope.sessionId, 'add')
      : input.authorized === true;
    if (!authorizedInput) throw new TempRagError('UNAUTHORIZED', 'file reference is not authorized');
    const expiryNow = now();
    const expiresAt = input.expiresAt ?? (expiryNow + limits.defaultTtlMs);
    if (!Number.isFinite(expiresAt) || expiresAt <= expiryNow) {
      throw new TempRagError('EXPIRED', 'file reference is expired');
    }
    purgeExpired();
    const format = detectDocumentFormat({
      format: input.format,
      fileName: input.fileName ?? input.name ?? input.title,
      extension: input.extension
    });
    const title = cleanText(input.title ?? input.fileName ?? input.name ?? refId, 300);
    const revision = input.revision ?? input.contentSha256 ?? null;
    const docKey = docKeyOf(scope.chatKey, scope.sessionId, refId);
    const rawSegments = Array.isArray(input.segments) ? input.segments
      : Array.isArray(input.blocks) ? input.blocks : null;
    const normalizedSegments = rawSegments ? normalizeSegments(rawSegments) : [];
    const raw = rawDocumentText(input, limits);
    const contentKey = hashInputContent({ ...input, text: raw.text }, normalizedSegments);
    const cacheKey = `${TEMP_RAG_CHUNK_VERSION}|${format}|${limits.maxCharsPerChunk}|${contentKey}`;
    const cached = getCached(contentKey, format);
    let template;
    let truncated;
    let warnings;
    let cacheHit = false;
    if (cached) {
      template = cached.entry.template;
      truncated = cached.entry.truncated;
      warnings = cached.entry.warnings;
      cacheHit = true;
    } else {
      const result = chunkDocument({
        ...input,
        format,
        ...(normalizedSegments.length ? { segments: normalizedSegments } : {})
      }, { limits });
      template = result.chunks;
      truncated = result.truncated;
      warnings = result.warnings;
    }
    if (cached && raw.truncated && !truncated) warnings = [...warnings, 'input-truncated'];

    const chunks = materializeChunks(template, { refId, title, revision });
    const indexChars = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
    const existing = docs.get(docKey);
    const nextDocs = docs.size - (existing ? 1 : 0) + 1;
    if (nextDocs > limits.maxDocuments) {
      throw new TempRagError('CAPACITY_EXCEEDED', 'maximum temporary document count exceeded');
    }
    const nextChunks = totalChunks - (existing ? existing.chunks.length : 0) + chunks.length;
    if (nextChunks > limits.maxTotalChunks) {
      throw new TempRagError('CAPACITY_EXCEEDED', 'maximum temporary chunk count exceeded');
    }
    const nextIndexChars = totalIndexChars - (existing ? existing.indexChars : 0) + indexChars;
    if (nextIndexChars > limits.maxTotalIndexChars) {
      throw new TempRagError('CAPACITY_EXCEEDED', 'maximum temporary index size exceeded');
    }
    if (existing) removeDocEntry(docKey);
    // Publish cache references only after all capacity checks pass; a failed
    // add must not leave the rejected document reachable through chunk cache.
    if (cached) {
      cached.entry.refs.add(refId);
      stats.cacheHits += 1;
    } else {
      putCached(cacheKey, format, contentKey, template, truncated, warnings, refId);
      stats.cacheMisses += 1;
    }
    const doc = {
      key: docKey,
      refId,
      chatKey: scope.chatKey,
      sessionId: scope.sessionId,
      title,
      format,
      revision,
      contentKey,
      expiresAt,
      chunks,
      indexChars: 0,
      truncated,
      warnings,
      embeddings: null,
      embeddingState: 'none',
      embeddingPromise: null,
      embeddingError: null,
      addedAt: now(),
      authorizedAtAdd: true
    };
    docs.set(docKey, doc);
    indexDoc(doc);
    stats.added += 1;
    return {
      ok: true,
      refId,
      title,
      format,
      revision,
      chunkCount: chunks.length,
      truncated,
      warnings,
      cached: cacheHit,
      expiresAt,
      persisted: false
    };
  }

  async function eligibleDocuments({ scope, refIds, signal, operation = 'search' }) {
    if (signal?.aborted) throw new TempRagError('CANCELLED', 'search cancelled');
    const current = now();
    const wantedRefs = Array.isArray(refIds) ? new Set(refIds.map(id => cleanText(id, 160)).filter(Boolean)) : null;
    const eligible = [];
    const removeKeys = [];
    const removeRefs = new Set();
    for (const [key, doc] of docs) {
      if (doc.chatKey !== scope.chatKey || doc.sessionId !== scope.sessionId) continue;
      if (wantedRefs && !wantedRefs.has(doc.refId)) continue;
      if (doc.expiresAt <= current) { removeKeys.push(key); removeRefs.add(doc.refId); continue; }
      if (authorize) {
        const allowed = await isAuthorized(doc.refId, doc.chatKey, doc.sessionId, operation, doc);
        if (!allowed) { removeKeys.push(key); removeRefs.add(doc.refId); continue; }
      }
      eligible.push(doc);
    }
    for (const key of removeKeys) removeDocEntry(key);
    for (const refId of removeRefs) forgetCachedRef(refId);
    return eligible;
  }

  function lexicalRank(docsList, query, deadline) {
    const queryTokens = tokenizeRagText(query).slice(0, 64);
    if (!queryTokens.length) return { ranked: [], timedOut: false };
    const queryTf = tokenFrequencyMap(queryTokens);
    const N = Math.max(1, totalChunks);
    const avgdl = totalLength > 0 ? totalLength / Math.max(1, totalChunks) : 1;
    const k1 = 1.2; const b = 0.75;
    const scores = new Map();
    const docByKey = new Map(docsList.map(doc => [doc.key, doc]));
    let timedOut = false;
    for (const [term, queryWeight] of queryTf) {
      if (now() > deadline) { timedOut = true; break; }
      const map = postings.get(term);
      if (!map) continue;
      const termDf = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5));
      for (const posting of map.values()) {
        const doc = docByKey.get(posting.docKey);
        if (!doc) continue;
        const chunk = doc.chunks[posting.chunkIndex];
        const score = queryWeight * idf * ((posting.tf * (k1 + 1))
          / (posting.tf + k1 * (1 - b + (b * chunk.length) / (avgdl || 1))));
        const key = `${posting.docKey}\u0000${posting.chunkIndex}`;
        scores.set(key, (scores.get(key) ?? 0) + score);
      }
    }
    const ranked = [...scores.entries()]
      .map(([key, score]) => {
        const separator = key.lastIndexOf('\u0000');
        const docKey = key.slice(0, separator);
        const chunkIndex = Number(key.slice(separator + 1));
        return { docKey, chunkIndex, score };
      })
      .sort((left, right) => right.score - left.score
        || left.docKey.localeCompare(right.docKey) || left.chunkIndex - right.chunkIndex);
    return { ranked, timedOut };
  }

  async function ensureEmbeddings(docsList, { signal, deadline }) {
    if (!providerAvailable()) return { available: false, reason: 'disabled', docs: [] };
    const ready = [];
    let error = null;
    for (const doc of docsList) {
      if (signal?.aborted) return { available: false, reason: 'cancelled', docs: [] };
      if (now() > deadline) return { available: false, reason: 'timeout', docs: [] };
      if (doc.embeddingState === 'ready') { ready.push(doc); continue; }
      if (doc.embeddingState === 'failed') { error ??= doc.embeddingError ?? { code: 'embedding-failed' }; continue; }
      if (!doc.embeddingPromise) {
        doc.embeddingPromise = (async () => {
          stats.embeddingRequests += 1;
          try {
            const vectors = await provider.embedDocuments(doc.chunks.map(chunk => chunk.searchText), { signal });
            if (!Array.isArray(vectors) || vectors.length !== doc.chunks.length) {
              throw Object.assign(new Error('embedding count mismatch'), { code: 'embedding-invalid' });
            }
            const normalized = vectors.map(vectorOf);
            if (normalized.some(vector => !vector)) {
              throw Object.assign(new Error('embedding vector invalid'), { code: 'embedding-invalid' });
            }
            doc.embeddings = normalized;
            doc.embeddingState = 'ready';
            doc.embeddingError = null;
          } catch (embeddingError) {
            stats.embeddingErrors += 1;
            doc.embeddingState = 'failed';
            doc.embeddingError = safeProviderError(embeddingError);
            throw embeddingError;
          } finally {
            doc.embeddingPromise = null;
          }
        })();
      }
      try {
        await doc.embeddingPromise;
        ready.push(doc);
      } catch (embeddingError) {
        error ??= safeProviderError(embeddingError);
      }
    }
    if (!ready.length) return { available: false, reason: error?.code ?? 'embedding-failed', docs: [] };
    return { available: true, reason: error ? 'partial' : null, error, docs: ready };
  }

  async function semanticRank(docsList, query, { signal, deadline }) {
    if (signal?.aborted) return { available: false, reason: 'cancelled', ranked: [] };
    const embedded = await ensureEmbeddings(docsList, { signal, deadline });
    if (!embedded.available) return { available: false, reason: embedded.reason, ranked: [], error: embedded.error };
    if (now() > deadline) return { available: false, reason: 'timeout', ranked: [] };
    let queryVector;
    try {
      queryVector = vectorOf(await provider.embedQuery(query, { signal }));
    } catch (embeddingError) {
      stats.embeddingErrors += 1;
      return { available: false, reason: safeProviderError(embeddingError).code, ranked: [] };
    }
    if (!queryVector) return { available: false, reason: 'embedding-invalid', ranked: [] };
    const ranked = [];
    for (const doc of embedded.docs) {
      for (let chunkIndex = 0; chunkIndex < doc.chunks.length; chunkIndex += 1) {
        const similarity = cosineSimilarity(queryVector, doc.embeddings[chunkIndex]);
        if (similarity === null || similarity <= 0) continue;
        ranked.push({ docKey: doc.key, chunkIndex, score: similarity });
      }
    }
    ranked.sort((left, right) => right.score - left.score
      || left.docKey.localeCompare(right.docKey) || left.chunkIndex - right.chunkIndex);
    const degraded = embedded.reason === 'partial'
      ? { component: 'semantic', code: embedded.error?.code ?? 'embedding-failed', partial: true }
      : null;
    return { available: true, ranked, degraded };
  }

  function materializeResult(docKey, chunkIndex, score, extra = {}) {
    const doc = docs.get(docKey);
    if (!doc) return null;
    const chunk = doc.chunks[chunkIndex];
    if (!chunk) return null;
    const metadata = cloneMetadata(chunk.metadata);
    const conflict = extractConflictFields(metadata, chunk);
    return {
      refId: doc.refId,
      sourceType: 'temp_document',
      sourceId: doc.refId,
      chunkId: chunk.chunkId,
      title: doc.title,
      text: chunk.text,
      locator: { ...chunk.locator },
      headingPath: chunk.headingPath.slice(),
      titlePath: chunk.titlePath.slice(),
      tableHeader: chunk.tableHeader,
      metadata,
      ...conflict,
      citation: { ...chunk.citation },
      score: Math.round(score * 10000) / 10000,
      ...extra
    };
  }

  async function search(rawQuery, searchOptions = {}) {
    const started = now();
    const deadline = started + limits.searchTimeoutMs;
    const scope = normalizeScope(searchOptions.scope ?? { chatKey: searchOptions.chatKey, sessionId: searchOptions.sessionId });
    const signal = searchOptions.signal ?? null;
    const requestedMode = ['lexical', 'semantic', 'hybrid', 'auto'].includes(searchOptions.mode)
      ? searchOptions.mode : 'auto';
    const topK = boundedInt(searchOptions.topK, 5, 1, limits.maxTopK);
    const query = cleanText(rawQuery, limits.maxQueryChars);
    stats.searches += 1;
    const base = {
      ok: true, query, mode: requestedMode, scope: { ...scope },
      results: [], citations: [], degraded: null, truncated: false,
      persisted: false
    };
    if (signal?.aborted) {
      return { ...base, ok: false, status: 'NOT_RUN', effectiveMode: null, reason: 'cancelled', ran: false };
    }
    if (!query) {
      return { ...base, status: 'OK', effectiveMode: requestedMode === 'auto' ? 'lexical' : requestedMode, reason: 'empty-query', ran: true };
    }
    let docsList;
    try {
      docsList = await eligibleDocuments({ scope, refIds: searchOptions.refIds, signal, operation: 'search' });
    } catch (error) {
      if (error?.code === 'CANCELLED' || signal?.aborted) {
        return { ...base, ok: false, status: 'NOT_RUN', effectiveMode: null, reason: 'cancelled', ran: false };
      }
      throw error;
    }
    if (!docsList.length) {
      return { ...base, status: 'OK', effectiveMode: requestedMode === 'auto' ? 'lexical' : requestedMode, ran: true, reason: 'no-documents' };
    }
    const lexical = lexicalRank(docsList, query, deadline);
    let effectiveMode = requestedMode === 'auto'
      ? (providerAvailable() ? 'hybrid' : 'lexical')
      : requestedMode;
    let degraded = null;
    let semantic = null;
    if (effectiveMode === 'semantic' || effectiveMode === 'hybrid') {
      if (!providerAvailable()) {
        degraded = { component: 'semantic', code: 'embedding-unavailable', fallback: 'lexical' };
        effectiveMode = 'lexical';
        stats.lexicalFallbacks += 1;
      } else {
        semantic = await semanticRank(docsList, query, { signal, deadline });
        if (!semantic.available) {
          degraded = { component: 'semantic', code: semantic.reason ?? 'embedding-unavailable', fallback: 'lexical' };
          if (signal?.aborted || semantic.reason === 'cancelled') {
            return { ...base, ok: false, status: 'NOT_RUN', effectiveMode: null, reason: 'cancelled', ran: false };
          }
          effectiveMode = 'lexical';
          stats.lexicalFallbacks += 1;
        } else if (semantic.degraded) {
          degraded = { ...semantic.degraded, fallback: null };
          if (requestedMode === 'semantic') effectiveMode = 'semantic';
        }
      }
    }
    if (lexical.timedOut && !degraded) {
      degraded = { component: 'lexical', code: 'timeout', fallback: null };
    }
    const timedOut = lexical.timedOut || now() > deadline;
    const results = [];
    if (effectiveMode === 'lexical') {
      const top = lexical.ranked.slice(0, topK);
      for (const item of top) {
        const result = materializeResult(item.docKey, item.chunkIndex, item.score, {
          lexicalScore: Math.round(item.score * 10000) / 10000,
          semanticScore: null
        });
        if (result) results.push(result);
      }
    } else if (effectiveMode === 'semantic') {
      for (const item of (semantic?.ranked ?? []).slice(0, topK)) {
        const result = materializeResult(item.docKey, item.chunkIndex, item.score, {
          lexicalScore: null,
          semanticScore: Math.round(item.score * 10000) / 10000
        });
        if (result) results.push(result);
      }
    } else {
      const fused = new Map();
      const lexicalRankMap = new Map(lexical.ranked.map((item, index) => [
        `${item.docKey}\u0000${item.chunkIndex}`, { item, rank: index + 1 }
      ]));
      const semanticRankMap = new Map((semantic?.ranked ?? []).map((item, index) => [
        `${item.docKey}\u0000${item.chunkIndex}`, { item, rank: index + 1 }
      ]));
      const keys = new Set([...lexicalRankMap.keys(), ...semanticRankMap.keys()]);
      for (const key of keys) {
        const lex = lexicalRankMap.get(key);
        const sem = semanticRankMap.get(key);
        const rrf = (lex ? 1 / (RRF_K + lex.rank) : 0) + (sem ? 1 / (RRF_K + sem.rank) : 0);
        const baseItem = lex?.item ?? sem?.item;
        fused.set(key, {
          docKey: baseItem.docKey,
          chunkIndex: baseItem.chunkIndex,
          fused: rrf,
          lexicalScore: lex ? Math.round(lex.item.score * 10000) / 10000 : null,
          semanticScore: sem ? Math.round(sem.item.score * 10000) / 10000 : null
        });
      }
      const ordered = [...fused.values()].sort((left, right) => right.fused - left.fused
        || left.docKey.localeCompare(right.docKey) || left.chunkIndex - right.chunkIndex);
      for (const item of ordered.slice(0, topK)) {
        const result = materializeResult(item.docKey, item.chunkIndex, item.fused, {
          lexicalScore: item.lexicalScore,
          semanticScore: item.semanticScore
        });
        if (result) results.push(result);
      }
    }
    if (timedOut && !degraded) degraded = { component: 'lexical', code: 'timeout', fallback: null };
    else if (timedOut && degraded && degraded.code !== 'timeout') degraded = { ...degraded, timedOut: true };
    return {
      ...base,
      status: degraded ? 'DEGRADED' : 'OK',
      effectiveMode,
      degraded,
      results,
      citations: results.map(result => ({ ...result.citation })),
      truncated: timedOut,
      elapsedMs: Math.max(0, now() - started),
      ran: true
    };
  }

  async function inspectDocument(refId, scopeInput) {
    const scope = normalizeScope(scopeInput);
    const key = docKeyOf(scope.chatKey, scope.sessionId, cleanText(refId, 160));
    const doc = docs.get(key);
    if (!doc) return { exists: false, expired: false, authorized: false, refId: cleanText(refId, 160) };
    if (doc.expiresAt <= now()) {
      removeDocEntry(key);
      forgetCachedRef(doc.refId);
      return { exists: false, expired: true, authorized: false, refId: doc.refId };
    }
    const authorized = await isAuthorized(doc.refId, doc.chatKey, doc.sessionId, 'inspect', doc);
    if (!authorized) {
      removeDocEntry(key);
      forgetCachedRef(doc.refId);
      return { exists: false, expired: false, authorized: false, refId: doc.refId, revoked: true };
    }
    return {
      exists: true, expired: false, authorized: true, refId: doc.refId,
      title: doc.title, format: doc.format, revision: doc.revision,
      chunkCount: doc.chunks.length, expiresAt: doc.expiresAt
    };
  }

  function revoke(refId, scopeInput = null) {
    const id = cleanText(refId, 160);
    let removed = 0;
    for (const [key, doc] of [...docs]) {
      if (doc.refId !== id) continue;
      if (scopeInput && plainObject(scopeInput)) {
        const chatKey = cleanText(scopeInput.chatKey, 160);
        const sessionId = cleanText(scopeInput.sessionId, 160);
        if (chatKey && doc.chatKey !== chatKey) continue;
        if (sessionId && doc.sessionId !== sessionId) continue;
      }
      removeDocEntry(key);
      removed += 1;
    }
    forgetCachedRef(id);
    return removed;
  }

  function clearScope(scopeInput) {
    const scope = normalizeScope(scopeInput);
    let removed = 0;
    const removedRefs = new Set();
    for (const [key, doc] of [...docs]) {
      if (doc.chatKey === scope.chatKey && doc.sessionId === scope.sessionId) {
        removeDocEntry(key);
        removedRefs.add(doc.refId);
        removed += 1;
      }
    }
    for (const refId of removedRefs) forgetCachedRef(refId);
    return removed;
  }

  function clear() {
    docs.clear();
    cache.clear();
    postings.clear();
    df.clear();
    totalChunks = 0; totalLength = 0; totalIndexChars = 0;
  }

  function getStatus() {
    purgeExpired();
    return {
      persisted: false,
      documents: docs.size,
      chunks: totalChunks,
      indexChars: totalIndexChars,
      cacheEntries: cache.size,
      limits: { ...limits },
      semantic: {
        configured: Boolean(provider), enabled: semanticEnabled,
        available: providerAvailable()
      },
      stats: { ...stats }
    };
  }

  return {
    addDocument,
    indexDocument: addDocument,
    search,
    retrieve: search,
    inspectDocument,
    revoke,
    clearScope,
    clear,
    purgeExpired,
    getStatus,
    limits
  };
}

export default createTemporaryDocumentRag;
