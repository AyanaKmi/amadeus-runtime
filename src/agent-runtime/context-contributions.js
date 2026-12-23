// Optional memory and retrieval contributions for the independent Agent Runtime.
// No QQ/Electron/config/storage/corpus imports: callers pass explicit values or
// providers. Retrieval defaults to deterministic candidate ordering; callers
// opt in to hybrid ranking by passing an explicit ranker or using the optional
// retrieval-ranking entry.
const MAX_MEMORY_CHARS = 8000;

function isAbortLike(error, signal) {
  if (signal?.aborted) return true;
  return error?.cancelled === true || error?.code === 'ABORT_ERR'
    || error?.code === 'CANCELLED' || error?.name === 'AbortError';
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason && typeof reason === 'object') throw reason;
  const error = new Error('agent runtime aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

function textOf(value) {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const raw = value.content ?? value.text ?? value.snippet;
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizeMemoryLines(value) {
  const lines = [];
  const visit = (item) => {
    if (item === null || item === undefined) return;
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) lines.push(text);
      return;
    }
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry);
      return;
    }
    if (typeof item !== 'object') return;
    if (Array.isArray(item.items)) {
      visit(item.items);
      return;
    }
    const text = textOf(item);
    if (text) lines.push(text);
  };
  visit(value);
  const joined = [...new Set(lines)].join('\n');
  if (joined.length <= MAX_MEMORY_CHARS) return joined;
  return `${joined.slice(0, MAX_MEMORY_CHARS)}\n…（记忆召回因长度上限被截断）`;
}

/** Collect caller-provided memory recall as untrusted reference text. */
export async function collectMemoryContext(memory, { messages = [], signal = null } = {}) {
  if (memory === null || memory === undefined) return { text: '', warning: null };
  throwIfAborted(signal);
  try {
    let value = memory;
    if (typeof memory === 'function') {
      value = await memory({ messages, signal });
    } else if (typeof memory === 'object' && typeof memory.recall === 'function') {
      value = await memory.recall({ messages, signal });
    }
    throwIfAborted(signal);
    return { text: normalizeMemoryLines(value), warning: null };
  } catch (error) {
    if (isAbortLike(error, signal)) throw error;
    return { text: '', warning: 'memory-recall-failed' };
  }
}

/** Normalize one retrieval entry to `{ itemId, text, source }` or null. */
export function normalizeRetrievalEntry(entry, index) {
  if (entry === null || entry === undefined) return null;
  if (typeof entry === 'string') {
    const text = entry.trim();
    if (!text) return null;
    return { itemId: `item-${index + 1}`, text, source: '' };
  }
  if (typeof entry !== 'object') return null;
  const idRaw = entry.itemId ?? entry.id ?? entry.chunkId ?? `item-${index + 1}`;
  const id = String(idRaw ?? '').trim() || `item-${index + 1}`;
  const text = String(entry.text ?? entry.content ?? entry.snippet ?? entry.chunk?.text ?? '').trim();
  if (!text) return null;
  const source = String(entry.source ?? entry.title ?? '').trim().slice(0, 200);
  return { itemId: id, text, source };
}

function normalizeRankingList(list) {
  const out = [];
  const textById = new Map();
  const sourceById = new Map();
  for (const [index, entry] of (Array.isArray(list) ? list : []).entries()) {
    const normalized = normalizeRetrievalEntry(entry, index);
    if (!normalized) continue;
    const { itemId, text, source } = normalized;
    out.push({ itemId });
    if (!textById.has(itemId)) textById.set(itemId, text);
    if (!sourceById.has(itemId)) sourceById.set(itemId, source);
  }
  return { ranking: out, textById, sourceById };
}

function explicitTextMap(raw) {
  const map = new Map();
  const source = raw?.candidateTextById;
  if (source instanceof Map) {
    for (const [key, value] of source) map.set(String(key), String(value ?? ''));
  } else if (source && typeof source === 'object') {
    for (const [key, value] of Object.entries(source)) map.set(String(key), String(value ?? ''));
  }
  return map;
}

/** Extract normalized retrieval ranking inputs from any supported raw shape. */
export function extractRetrievalRanking(raw) {
  if (raw === null || raw === undefined) {
    return { query: '', lexical: [], dense: [], extraText: new Map(), sourceMap: new Map(), config: null };
  }
  if (typeof raw === 'string') {
    const normalized = normalizeRankingList([raw]);
    return {
      query: raw,
      lexical: normalized.ranking,
      dense: [],
      extraText: normalized.textById,
      sourceMap: normalized.sourceById,
      config: null
    };
  }
  if (Array.isArray(raw)) {
    const normalized = normalizeRankingList(raw);
    return {
      query: '',
      lexical: normalized.ranking,
      dense: [],
      extraText: normalized.textById,
      sourceMap: normalized.sourceById,
      config: null
    };
  }
  if (typeof raw !== 'object') {
    return { query: '', lexical: [], dense: [], extraText: new Map(), sourceMap: new Map(), config: null };
  }
  const lexicalInput = Array.isArray(raw.lexicalRanking)
    ? raw.lexicalRanking
    : (Array.isArray(raw.items) ? raw.items
      : (Array.isArray(raw.candidates) ? raw.candidates
        : (Array.isArray(raw.ranking) ? raw.ranking
          : (Array.isArray(raw.results) ? raw.results : []))));
  const denseInput = Array.isArray(raw.denseRanking) ? raw.denseRanking : [];
  const lexical = normalizeRankingList(lexicalInput);
  const dense = normalizeRankingList(denseInput);
  const extraText = explicitTextMap(raw);
  for (const [id, text] of lexical.textById) if (!extraText.has(id)) extraText.set(id, text);
  for (const [id, text] of dense.textById) if (!extraText.has(id)) extraText.set(id, text);
  const sourceMap = new Map([...dense.sourceById, ...lexical.sourceById]);
  return {
    query: typeof raw.query === 'string' ? raw.query : '',
    lexical: lexical.ranking,
    dense: dense.ranking,
    extraText,
    sourceMap,
    config: raw.config && typeof raw.config === 'object' ? raw.config : null
  };
}

/** Invoke an explicit retrieval provider, or pass raw retrieval data through. */
export async function invokeRetrievalSource(retrieval, input = {}) {
  if (typeof retrieval === 'function') return retrieval(input);
  if (retrieval && typeof retrieval === 'object') {
    if (typeof retrieval.search === 'function') return retrieval.search(input);
    if (typeof retrieval.retrieve === 'function') return retrieval.retrieve(input);
  }
  return retrieval;
}

function retrievalLimit(maxItems) {
  return Math.max(1, Math.min(20, Number.isInteger(maxItems) ? maxItems : 5));
}

function normalizeRankedRetrievalItems(result, limit) {
  const list = Array.isArray(result)
    ? result
    : (result && typeof result === 'object' && Array.isArray(result.items) ? result.items : []);
  const seen = new Set();
  const items = [];
  for (const [index, entry] of list.entries()) {
    const normalized = normalizeRetrievalEntry(entry, index);
    if (!normalized) continue;
    const { itemId, text, source } = normalized;
    if (seen.has(itemId)) continue;
    seen.add(itemId);
    items.push({ id: itemId, text, source });
    if (items.length >= limit) break;
  }
  return items;
}

function collectOrderedRetrievalItems(raw, limit) {
  const extracted = extractRetrievalRanking(raw);
  const seen = new Set();
  const items = [];
  for (const entry of [...extracted.lexical, ...extracted.dense]) {
    const id = entry.itemId;
    if (seen.has(id)) continue;
    seen.add(id);
    const text = extracted.extraText.get(id) ?? '';
    if (!text) continue;
    items.push({ id, text, source: extracted.sourceMap.get(id) ?? '' });
    if (items.length >= limit) break;
  }
  return items;
}

/**
 * Collect caller-provided retrieval candidates.
 * Without an explicit ranker, candidates keep deterministic lexical-then-dense
 * order. An explicit `rank` function or `retrieval.rank` opts in to ranking.
 */
export async function collectRetrievalContext(retrieval, { query = '', messages = [], signal = null, maxItems = 5, rank = null } = {}) {
  if (retrieval === null || retrieval === undefined) return { items: [], warning: null };
  throwIfAborted(signal);
  try {
    const raw = await invokeRetrievalSource(retrieval, { query, messages, signal, maxItems });
    throwIfAborted(signal);
    const limit = retrievalLimit(maxItems);
    const explicitRank = typeof rank === 'function'
      ? rank
      : (retrieval && typeof retrieval.rank === 'function' ? retrieval.rank.bind(retrieval) : null);
    let items;
    if (explicitRank) {
      const ranked = await explicitRank(raw, { query, maxItems, signal });
      throwIfAborted(signal);
      items = normalizeRankedRetrievalItems(ranked, limit);
    } else {
      items = collectOrderedRetrievalItems(raw, limit);
    }
    return { items, warning: null };
  } catch (error) {
    if (isAbortLike(error, signal)) throw error;
    return { items: [], warning: 'retrieval-failed' };
  }
}
