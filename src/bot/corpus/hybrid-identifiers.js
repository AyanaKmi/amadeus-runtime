// Standalone query-identifier extraction and post-fusion identifier protection.
// Pure deterministic algorithms only: no host config, I/O, Electron, QQ,
// SQLite, or model dependencies. Hosts inject finalK/retentionK explicitly.
//
// Inputs/outputs:
// - corpus: { items?: [{ itemId, docId, title }], docs?: [{ docId, title }] }
// - identifiers: [{ raw, normalized, kind, ... }] as produced by extractKeyIdentifiers
// - rankings: string IDs or { itemId, chunkId } entries (target selects item/chunk)
// - candidateTextById: Map<id, text> or plain object keyed by target ID

import {
  normalizeQuery, tokenize, extractIdentifiers, textContainsIdentifier
} from './query-analysis.js';
import { codePointCompare } from './rank-fusion.js';

// Mirror the frozen retrieval policy defaults (finalK=10, retentionK=1).
// Hosts may override per call; this module never reads runtime config.
export const IDENTIFIER_PROTECTION_DEFAULTS = Object.freeze({
  finalK: 10,
  retentionK: 1,
});

const QUOTED_SPAN = /[`"“”'‘’「」『』]([^`"“”'‘’「」『』]{2,120})[`"“”'‘’「」『』]/gu;
const FLAG = /(?<![A-Za-z0-9])--?[A-Za-z][A-Za-z0-9_-]*/g;
const VERSION = /\bv?\d+(?:\.\d+){1,3}\b/gi;
const FILENAME = /\b[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:toml|json|jsonl|md|txt|js|mjs|cjs|ts|tsx|yaml|yml|ini|cfg|conf|log|pdf|docx|xlsx|pptx|zip|tar|gz|csv|xml|html)\b/gi;
const ERROR_MODEL = /\b(?:[A-Z]{2,}[-_]?\d+(?:[A-Za-z-]+\d+)*[A-Za-z-]*|[A-Za-z]{1,5}[-_]?\d{2,}(?:[A-Za-z-]+\d+)*[A-Za-z-]*)\b/g;
const QUANTITY = /\b\d+(?:\.\d+)?\s?(?:N·m|N\.m|Nm|psi|kPa|bar|MB|GB|KB|ms|Hz|GHz|W|V|A|ml|mL|L|%)/gi;
const SECTION = /\b(?:section|chapter|step|part|§)\s*\d+(?:\.\d+)*\b|第\s*[0-9一二三四五六七八九十百]+\s*[章节条项]/gi;
const TITLE_CASE_PHRASE = /\b[A-Z][A-Za-z0-9]*(?:\s+[A-Z][A-Za-z0-9]*){1,4}\b/g;
const ACRONYM = /\b[A-Z]{2,}[A-Z0-9_-]*\b/g;

function isCjkCode(code) {
  return (code >= 0x3400 && code <= 0x9fff) || (code >= 0x3040 && code <= 0x30ff);
}

function isMixedTokenCode(code) {
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 45;
}

function* iterMixedScriptTokens(raw) {
  const length = raw.length;
  let index = 0;
  while (index < length) {
    const code = raw.charCodeAt(index);
    if (isCjkCode(code)) {
      let end = index + 1;
      while (end < length && isMixedTokenCode(raw.charCodeAt(end))) end += 1;
      if (end > index + 1) {
        yield raw.slice(index, end);
        index = end;
        continue;
      }
    }
    if (isMixedTokenCode(code)) {
      let end = index + 1;
      while (end < length && isMixedTokenCode(raw.charCodeAt(end))) end += 1;
      if (end < length && isCjkCode(raw.charCodeAt(end))) {
        yield raw.slice(index, end + 1);
        index = end + 1;
        continue;
      }
      index = end;
      continue;
    }
    index += 1;
  }
}

function normalizeId(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Derive generic entity names from corpus metadata: titles/doc titles/itemIds/
 * docIds plus capitalized Latin brand-like tokens repeated across documents.
 */
export function deriveCorpusEntityNames(corpus) {
  const names = new Set();
  const addName = (value) => {
    const raw = String(value ?? '').trim();
    if (raw.length < 2) return;
    names.add(raw);
  };
  for (const item of corpus?.items ?? []) {
    addName(item.itemId);
    addName(item.docId);
    addName(item.title);
  }
  for (const doc of corpus?.docs ?? []) {
    addName(doc.docId);
    addName(doc.title);
  }
  return [...names].sort((a, b) => b.length - a.length || codePointCompare(a, b));
}

function pushIdentifier(map, raw, kind, source, priority = 1) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed.length < 2) return;
  const normalized = normalizeId(trimmed);
  if (!normalized) return;
  if (!map.has(normalized)) {
    map.set(normalized, { raw: trimmed, normalized, kind, source, priority });
  }
}

/**
 * Extract query identifiers using generic character/format rules plus optional
 * corpus-derived entity names.
 */
export function extractKeyIdentifiers(query, { entities = [] } = {}) {
  const raw = String(query ?? '');
  const map = new Map();
  const add = (value, kind, source = 'rule', priority = 1) => pushIdentifier(map, value, kind, source, priority);

  // 1) Backtick/quoted spans: full span is a high-priority literal identifier.
  for (const m of raw.matchAll(QUOTED_SPAN)) {
    const span = m[1].trim();
    if (!span) continue;
    const technical = /[-_./:0-9]/.test(span) || /\s/.test(span) || /[A-Za-z]{2,}/.test(span);
    if (technical) add(span, 'quoted', 'quoted', 3);
  }
  // 2) Generic technical shapes (base analyzer + additional generic patterns).
  for (const id of extractIdentifiers(raw)) add(id.raw, id.kind, 'generic', 2);
  for (const m of raw.matchAll(FLAG)) add(m[0], 'flag', 'cli', 3);
  for (const m of raw.matchAll(FILENAME)) {
    add(m[0], 'filename', 'path', 3);
    const stem = m[0].slice(0, m[0].lastIndexOf('.'));
    if (stem.length >= 2) add(stem, 'filename_stem', 'path', 2);
  }
  for (const m of raw.matchAll(SECTION)) add(m[0], 'section', 'doc', 2);
  for (const m of raw.matchAll(VERSION)) add(m[0], 'version', 'numeric', 2);
  for (const m of raw.matchAll(QUANTITY)) add(m[0], 'quantity', 'numeric', 2);
  for (const m of raw.matchAll(ERROR_MODEL)) {
    const value = m[0];
    if (!/[A-Za-z]/.test(value)) continue;
    if (/^(?:v|V)\d+$/.test(value)) continue;
    add(value, /^[A-Z]{2,}[-_]?\d/.test(value) || /^[A-Za-z]+[-_]?\d{2,}/.test(value) ? 'error_or_model' : 'alnum', 'shape', 2);
  }
  if (entities.length) {
    const lower = raw.normalize('NFKC').toLowerCase();
    for (const name of entities) {
      const n = normalizeId(name);
      if (n.length < 2) continue;
      if (lower.includes(n)) add(name, 'entity_name', 'corpus_metadata', 2);
    }
  }
  for (const m of raw.matchAll(TITLE_CASE_PHRASE)) add(m[0], 'named_entity', 'case', 2);
  for (const m of raw.matchAll(ACRONYM)) add(m[0], 'acronym', 'case', 2);
  for (const token of iterMixedScriptTokens(raw)) add(token, 'mixed_script', 'shape', 2);

  // Drop nested redundant identifiers keeping the longest/most specific span.
  const all = [...map.values()];
  const sorted = all.sort((a, b) => b.normalized.length - a.normalized.length
    || (b.priority - a.priority) || codePointCompare(a.normalized, b.normalized));
  const kept = [];
  for (const id of sorted) {
    const nested = kept.some((k) => k.normalized.length > id.normalized.length && k.normalized.includes(id.normalized)
      && (id.normalized.length <= 4 || id.kind !== k.kind));
    if (!nested) kept.push(id);
  }
  // Stable order: priority desc, length desc, code point.
  kept.sort((a, b) => (b.priority - a.priority) || (b.normalized.length - a.normalized.length)
    || codePointCompare(a.normalized, b.normalized));
  return kept;
}

export function identifierKindSummary(identifiers) {
  const out = {};
  for (const id of identifiers) out[id.kind] = (out[id.kind] ?? 0) + 1;
  return out;
}

export function classifyQueryType(query, identifiers = []) {
  const normalized = normalizeQuery(query);
  const hasCjk = /[\u3400-\u9fff\u3040-\u30ff]/.test(String(query ?? ''));
  const hasLatin = /[A-Za-z]/.test(String(query ?? ''));
  const kinds = new Set(identifiers.map((i) => i.kind));
  const technicalKinds = ['quoted', 'flag', 'filename', 'identifier', 'version', 'camel', 'snake', 'error_or_model', 'section', 'quantity'];
  const technicalCount = identifiers.filter((i) => technicalKinds.includes(i.kind)).length;
  let queryType = 'natural_language';
  if (technicalCount > 0 && identifiers.length >= 2) queryType = 'identifier_heavy';
  else if (technicalCount > 0) queryType = kinds.has('entity_name') ? 'named_entity' : 'identifier_mixed';
  else if (identifiers.length > 0) queryType = 'named_entity';
  if (hasCjk && hasLatin && queryType === 'natural_language' && String(query ?? '').trim().length <= 40) {
    queryType = 'mixed_script';
  }
  return {
    queryType,
    hasIdentifier: identifiers.length > 0,
    identifierCount: identifiers.length,
    technicalCount,
    identifierKinds: identifierKindSummary(identifiers),
    hasCjk,
    hasLatin,
    tokenCount: tokenize(String(query ?? '')).length,
    normalizedLength: normalized.length,
  };
}

function textIdentifierPresent(text, identifier) {
  const rawText = String(text ?? '');
  const lowerText = rawText.normalize('NFKC').toLowerCase();
  const idNorm = identifier.normalized;
  if (lowerText.includes(idNorm)) return true;
  if (/\s/.test(idNorm)) {
    const flexible = new RegExp(idNorm.split(/\s+/).map(escapeRegex).join('\\s+'));
    if (flexible.test(lowerText)) return true;
  }
  if (identifier.kind === 'quantity' || identifier.kind === 'version') {
    const digits = idNorm.replace(/[^0-9a-z.]+/g, '');
    const compact = lowerText.replace(/[^0-9a-z.]+/g, '');
    if (digits.length >= 2 && compact.includes(digits)) return true;
  }
  if (textContainsIdentifier(rawText, { raw: identifier.raw, normalized: idNorm })) return true;
  const normText = normalizeQuery(rawText);
  const normId = normalizeQuery(identifier.raw);
  return normId.length >= 2 && normText.includes(normId);
}

/** Per-candidate identifier coverage against a query's key identifiers. */
export function identifierCoverageForText(text, identifiers) {
  if (!identifiers.length) return { matched: 0, total: 0, coverage: 0, matchedIdentifiers: [] };
  const matchedIdentifiers = [];
  for (const id of identifiers) {
    if (textIdentifierPresent(text, id)) matchedIdentifiers.push(id.raw);
  }
  return {
    matched: matchedIdentifiers.length,
    total: identifiers.length,
    coverage: matchedIdentifiers.length / identifiers.length,
    matchedIdentifiers,
  };
}

// Deliberately differs from rank-fusion targetIdOf:
// - missing/empty? target ID falls back chunkId <-> itemId (chunk -> item and item -> chunk);
// - non-string primitive entries (numbers/null) yield '' instead of being stringified;
// - empty-string IDs are preserved here and filtered by rankingIds.
function protectionTargetIdOf(entry, target) {
  if (entry == null) return '';
  if (typeof entry === 'string') return entry;
  return String((target === 'chunk' ? entry.chunkId : entry.itemId) ?? entry.chunkId ?? entry.itemId ?? '');
}

// Intentionally not rank-fusion normalizeRanking/rankMap: those use strict
// targetIdOf (no chunk/item fallback and numeric entries are stringified),
// which would change legacy protection behavior. This helper deduplicates by
// first occurrence and silently drops empty IDs.
function rankingIds(ranking, target) {
  const seen = new Set();
  const out = [];
  for (const entry of ranking ?? []) {
    const id = protectionTargetIdOf(entry, target);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Deterministic post-fusion identifier protection.
 * - exactMatch candidates (all query key identifiers present) are promoted
 *   ahead of non-exact candidates in base-fusion order;
 * - if no exact candidate exists in the candidate pool, the top lexical
 *   candidate that matches at least one key identifier is retained in topK;
 * - semantic candidates keep their relative base order for the rest.
 */
export function applyIdentifierProtection({
  query, fusedRanking, lexicalRanking = [], denseRanking = [], candidateTextById = new Map(),
  entities = [], target = 'item', finalK = IDENTIFIER_PROTECTION_DEFAULTS.finalK,
  retentionK = IDENTIFIER_PROTECTION_DEFAULTS.retentionK, identifiers: precomputed = null,
} = {}) {
  const identifiers = precomputed ?? extractKeyIdentifiers(query, { entities });
  const base = (fusedRanking ?? []).map((entry) => (typeof entry === 'string'
    ? { [target === 'chunk' ? 'chunkId' : 'itemId']: entry }
    : entry));
  if (!identifiers.length) {
    return {
      identifiers: [],
      queryType: classifyQueryType(query, []),
      ranking: base.map((e) => ({ ...e, identifierProtection: { active: false, coverage: null } })),
      stats: {
        active: false, identifierCount: 0, exactMatches: 0, rescuedExact: 0, promotedExactToTop1: 0,
        lexicalRetained: 0, baseTop1Exact: false, finalTop1Exact: false,
        keyIdentifierRegressionCount: 0,
      },
    };
  }
  const textFor = (id) => {
    if (candidateTextById instanceof Map) return candidateTextById.get(id) ?? '';
    return candidateTextById?.[id] ?? '';
  };
  const universe = [];
  const seen = new Set();
  const addUniverse = (entry) => {
    const id = protectionTargetIdOf(entry, target);
    if (!id || seen.has(id)) return;
    seen.add(id);
    const baseEntry = typeof entry === 'string' ? { [target === 'chunk' ? 'chunkId' : 'itemId']: id } : entry;
    const cov = identifierCoverageForText(textFor(id), identifiers);
    universe.push({
      baseEntry,
      id,
      baseIndex: universe.length,
      coverage: cov.coverage,
      matched: cov.matched,
      matchedIdentifiers: cov.matchedIdentifiers,
    });
  };
  for (const entry of base) addUniverse(entry);
  for (const id of rankingIds(lexicalRanking, target)) addUniverse(id);
  for (const id of rankingIds(denseRanking, target)) addUniverse(id);

  const baseOrder = base.map((e) => protectionTargetIdOf(e, target)).filter(Boolean);
  const baseRank = new Map(baseOrder.map((id, i) => [id, i]));
  const lexicalIds = rankingIds(lexicalRanking, target);
  const lexicalRank = new Map(lexicalIds.map((id, i) => [id, i]));
  const denseIds = rankingIds(denseRanking, target);
  const denseRank = new Map(denseIds.map((id, i) => [id, i]));
  const byId = new Map(universe.map((u) => [u.id, u]));
  const sortByBase = (list) => list.slice().sort((a, b) => {
    const ba = baseRank.has(a.id) ? baseRank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const bb = baseRank.has(b.id) ? baseRank.get(b.id) : Number.MAX_SAFE_INTEGER;
    if (ba !== bb) return ba - bb;
    const la = lexicalRank.has(a.id) ? lexicalRank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const lb = lexicalRank.has(b.id) ? lexicalRank.get(b.id) : Number.MAX_SAFE_INTEGER;
    if (la !== lb) return la - lb;
    const da = denseRank.has(a.id) ? denseRank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const db = denseRank.has(b.id) ? denseRank.get(b.id) : Number.MAX_SAFE_INTEGER;
    if (da !== db) return da - db;
    return codePointCompare(a.id, b.id);
  });
  const exacts = sortByBase(universe.filter((u) => u.matched === identifiers.length && u.coverage === 1));
  const exactIds = new Set(exacts.map((u) => u.id));
  const baseTop1 = baseOrder[0] ?? null;
  const baseTop1Exact = baseTop1 != null && exactIds.has(baseTop1);
  const baseTopKIds = baseOrder.slice(0, finalK);
  const baseExactInTopK = baseTopKIds.some((id) => exactIds.has(id));
  const queryTypeInfo = classifyQueryType(query, identifiers);
  const dynamicStrength = queryTypeInfo.queryType === 'identifier_heavy' ? 1
    : queryTypeInfo.queryType === 'identifier_mixed' ? 0.75
      : queryTypeInfo.queryType === 'named_entity' ? 0.5
        : queryTypeInfo.queryType === 'mixed_script' ? 0.5 : 0.25;
  const effectiveRetentionK = Math.max(0, Math.round(retentionK * dynamicStrength));
  const ordered = [];
  const pushU = (u, tier, reason) => {
    if (!u) return;
    if (ordered.some((x) => x.id === u.id)) return;
    ordered.push({ ...u, tier, reason });
  };
  for (const u of exacts) pushU(u, 0, 'exact_match');
  let lexicalRetained = 0;
  if (!exacts.length && effectiveRetentionK > 0) {
    const partial = lexicalIds
      .map((id, idx) => ({ u: byId.get(id), idx }))
      .filter(({ u }) => u && u.matched > 0)
      .slice(0, effectiveRetentionK)
      .map(({ u }) => u);
    for (const u of partial) {
      pushU(u, 1, 'lexical_retention');
      lexicalRetained += 1;
    }
  }
  for (const id of baseOrder) pushU(byId.get(id), 2, 'base_fusion');
  const rest = sortByBase(universe.filter((u) => !ordered.some((x) => x.id === u.id)));
  for (const u of rest) pushU(u, 2, 'base_fusion');

  const ranking = ordered.map((u, idx) => ({
    ...u.baseEntry,
    ...(target === 'chunk' ? { chunkId: u.id } : { itemId: u.id }),
    identifierProtection: {
      active: true,
      tier: u.tier,
      reason: u.reason,
      matched: u.matched,
      total: identifiers.length,
      coverage: u.coverage,
      matchedIdentifiers: u.matchedIdentifiers,
      dynamicStrength,
    },
  }));
  const finalTop1 = ranking.length ? protectionTargetIdOf(ranking[0], target) : null;
  const finalTop1Exact = finalTop1 != null && exactIds.has(finalTop1);
  const reportedExactIds = new Set(ranking.map((r, i) => (i < finalK ? protectionTargetIdOf(r, target) : null)).filter(Boolean));
  const rescuedExact = baseExactInTopK ? 0 : (exacts.length > 0 && exacts.some((u) => reportedExactIds.has(u.id)) ? 1 : 0);
  const promotedExactToTop1 = !baseTop1Exact && finalTop1Exact && baseTop1 !== finalTop1 ? 1 : 0;
  return {
    identifiers,
    queryType: classifyQueryType(query, identifiers),
    ranking,
    stats: {
      active: true,
      identifierCount: identifiers.length,
      exactMatches: exacts.length,
      rescuedExact,
      promotedExactToTop1,
      lexicalRetained,
      queryType: queryTypeInfo.queryType,
      dynamicStrength,
      effectiveRetentionK,
      baseTop1Exact,
      finalTop1Exact,
      baseExactInTopK,
      protectedExactInTopK: exacts.some((u) => reportedExactIds.has(u.id)),
      keyIdentifierRegressionCount: baseTop1Exact && !finalTop1Exact ? 1 : 0,
      baseOrder,
      exactIds: [...exactIds],
    },
  };
}

/**
 * Generic key-identifier regression count between two rankings (A vs B):
 * for each query with key identifiers, count if A's top-K contains a candidate
 * covering all key identifiers (or all exact candidates) that B's top-K drops,
 * or A's top1 matches more key identifiers than B's top1.
 */
export function countKeyIdentifierRegressions({
  queries, candidateTextById, rankingsA, rankingsB, target = 'item', K = 10, entities = [],
} = {}) {
  const textFor = (id) => (candidateTextById instanceof Map ? candidateTextById.get(id) ?? '' : candidateTextById?.[id] ?? '');
  const lookup = (source, qid) => (source instanceof Map ? source.get(qid) : source?.[qid]) ?? [];
  let checked = 0;
  let regressions = 0;
  const details = [];
  for (const q of queries ?? []) {
    const identifiers = extractKeyIdentifiers(q.query ?? q, { entities });
    if (!identifiers.length) continue;
    checked += 1;
    const idsA = rankingIds(lookup(rankingsA, q.id), target);
    const idsB = rankingIds(lookup(rankingsB, q.id), target);
    const exactA = idsA.slice(0, K).filter((id) => identifierCoverageForText(textFor(id), identifiers).coverage === 1);
    const exactB = new Set(idsB.slice(0, K).filter((id) => identifierCoverageForText(textFor(id), identifiers).coverage === 1));
    const covTopA = idsA.length ? identifierCoverageForText(textFor(idsA[0]), identifiers).coverage : 0;
    const covTopB = idsB.length ? identifierCoverageForText(textFor(idsB[0]), identifiers).coverage : 0;
    const droppedExact = exactA.filter((id) => !exactB.has(id));
    const topWorse = covTopB < covTopA;
    if (droppedExact.length > 0 || topWorse) {
      regressions += 1;
      details.push({ id: q.id, droppedExact, covTopA, covTopB });
    }
  }
  return { checked, regressions, details };
}
