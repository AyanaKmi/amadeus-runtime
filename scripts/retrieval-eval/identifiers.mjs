// Generic exact-identifier extraction and evidence matching helpers.
// Pure functions (no I/O); used by metrics.mjs and experiment/annotation tools.
//
// The rules are deliberately general and task-agnostic: dotted/colon
// identifiers, camelCase, snake_case, flags, error/part codes, versions and
// filenames are extracted from free text and matched verbatim (NFKC +
// lowercase + token boundaries) against corpus evidence. No fixture query id,
// item id, label or expected answer is hard-coded here.

const IDENTIFIER_PATTERNS = [
  // Dotted / colon identifiers and dotted names (tools.retry.maxAttempts,
  // node:sqlite, sync.conflictPolicy, config.json, 2.4.1 nested versions).
  /[A-Za-z_][A-Za-z0-9_]*(?:[.:][A-Za-z0-9_]+)+/g,
  // CLI flags (--dry-run).
  /--[A-Za-z][A-Za-z0-9-]*/g,
  // UPPER_SNAKE error / constant codes.
  /\b[A-Z]{2,}_[A-Z0-9_]+\b/g,
  // Letter/digit codes such as E07, BRK14, ERR1042, SQLITE_BUSY.
  /\b[A-Z]{1,}[A-Z0-9]*[-_]?\d+[A-Za-z0-9_-]*\b/g,
  // camelCase identifiers.
  /\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+\b/g,
  // snake_case identifiers.
  /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g,
  // Versions (v2, 2.2, 2.4.1).
  /\bv?\d+\.\d+(?:\.\d+)*\b/g,
  // Filenames with common technical extensions.
  /\b[A-Za-z0-9_-]+\.(?:json|jsonl|md|mjs|cjs|js|ts|tsx|yml|yaml|toml|txt|pdf|docx|xlsx|pptx|zip|csv|html|xml|ini|cfg|conf|log|env)\b/g,
];

const IDENTIFIER_SKIP = new Set([
  // Purely numeric or generic version-like tokens with no technical signal.
  'n/a',
]);

function normalizeText(text) {
  return String(text ?? '').normalize('NFKC');
}

/** Normalize free text for deterministic identifier matching. */
export function normalizeIdentifierText(text) {
  return normalizeText(text).toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Extract generic identifiers from text. Deterministic sorted unique list. */
export function extractIdentifiers(text) {
  const source = normalizeText(text);
  const found = new Set();
  for (const pattern of IDENTIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(source)) !== null) {
      let token = match[0].replace(/^[.:_-]+|[.:_-]+$/g, '');
      if (!token) continue;
      const lower = token.toLowerCase();
      if (lower.length < 2 || lower.length > 80) continue;
      if (IDENTIFIER_SKIP.has(lower)) continue;
      // Reject tokens that are only punctuation or a single repeated letter.
      if (!/[a-z0-9]/i.test(lower)) continue;
      // Bare decimals like "2.2" are versions; keep them.
      found.add(lower);
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Exact (case-insensitive, boundary-aware) presence of an identifier in text. */
export function textContainsIdentifier(text, identifier) {
  const normText = normalizeIdentifierText(text);
  const id = normalizeIdentifierText(identifier);
  if (!id) return false;
  const startsAlnum = /^[a-z0-9]/.test(id);
  const endsAlnum = /[a-z0-9]$/.test(id);
  if (!startsAlnum && !endsAlnum) return normText.includes(id);
  const prefix = startsAlnum ? '(^|[^a-z0-9_])' : '()';
  const suffix = endsAlnum ? '(?=$|[^a-z0-9_])' : '()';
  const re = new RegExp(`${prefix}${escapeRegExp(id)}${suffix}`);
  return re.test(normText);
}

/**
 * Build a lightweight lookup over corpus evidence text.
 * Item evidence includes item title/text and all chunks of that item;
 * chunk evidence is the chunk text. Missing corpus yields null.
 */
export function buildCorpusIdentifierIndex(corpus) {
  if (!corpus || !Array.isArray(corpus.items)) return null;
  const itemText = new Map();
  const chunkText = new Map();
  const chunksByItem = new Map();
  for (const chunk of Array.isArray(corpus.chunks) ? corpus.chunks : []) {
    if (!chunk || chunk.chunkId == null) continue;
    const text = String(chunk.text ?? '');
    chunkText.set(String(chunk.chunkId), text);
    const iid = String(chunk.itemId ?? '');
    if (!chunksByItem.has(iid)) chunksByItem.set(iid, []);
    chunksByItem.get(iid).push(text);
  }
  for (const item of corpus.items) {
    if (!item || item.itemId == null) continue;
    const iid = String(item.itemId);
    const parts = [String(item.title ?? ''), String(item.text ?? ''), ...(chunksByItem.get(iid) ?? [])];
    itemText.set(iid, parts.join('\n'));
  }
  return {
    hasItemIdentifier(itemId, identifier) {
      const text = itemText.get(String(itemId));
      return text != null && textContainsIdentifier(text, identifier);
    },
    hasChunkIdentifier(chunkId, identifier) {
      const text = chunkText.get(String(chunkId));
      return text != null && textContainsIdentifier(text, identifier);
    },
    itemCount: itemText.size,
    chunkCount: chunkText.size,
  };
}

/** List critical identifiers for a query given relevance ids and target. */
export function criticalIdentifiersForQuery(query, relevance, target = 'item', corpusIndex) {
  if (!corpusIndex) return { queryIdentifiers: extractIdentifiers(query?.query), criticalIdentifiers: [] };
  const queryIdentifiers = extractIdentifiers(query?.query);
  if (queryIdentifiers.length === 0 || !relevance || relevance.size === 0) {
    return { queryIdentifiers, criticalIdentifiers: [] };
  }
  const relIds = [...relevance.keys()].map(String);
  const critical = [];
  for (const identifier of queryIdentifiers) {
    const inRelevant = relIds.some((id) => (target === 'chunk'
      ? corpusIndex.hasChunkIdentifier(id, identifier)
      : corpusIndex.hasItemIdentifier(id, identifier)));
    if (inRelevant) critical.push(identifier);
  }
  return { queryIdentifiers, criticalIdentifiers: critical };
}
