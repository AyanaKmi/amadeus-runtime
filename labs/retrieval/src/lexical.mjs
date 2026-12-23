// Isolated lexical core for retrieval labs (H0-core + hybrid lexical branch).
//
// The scoring/indexing implementation is the formal
// src/bot/corpus/lexical-core.js#LexicalCoreIndex (production query analysis:
// identifierTerms=true, cjkUnigrams=false, k1=1.2, b=0.75, coverage/title/
// identifier weights 0, plus per-candidate evidence features). This adapter
// only keeps labs-specific fixture concerns around it:
//   - active-only corpus items + explicit excludedItemIds/excludedChunkIds;
//   - passesFloor/isLexicallyEligible tri-state fixture eligibility;
//   - featuresFor() returns null for unknown candidate ids (labs admission
//     treats that as "no lexical features").
// It is NOT the formal CorpusSearch result path: H0-formal is evaluated
// separately via formal-bm25.mjs so the two calibers are never mixed.

import { LexicalCoreIndex, LEXICAL_CORE_SCORING } from '../../../src/bot/corpus/lexical-core.js';
import { passesFloor as formalPassesFloor } from '../../../src/bot/corpus/metrics.js';
import {
  normalizeQuery, tokenize, analyzeQuery, extractIdentifiers, DEFAULT_SCORING,
} from '../../../src/bot/corpus/query-analysis.js';

export const DEFAULT_LEXICAL_SCORING = LEXICAL_CORE_SCORING;

export function passesFloor(item) {
  if (!item) return false;
  // Preserve the labs fixture floor: only identity/authority gates apply, not
  // corroboration expansion from the wider formal evidence floor.
  return formalPassesFloor({
    authority: item.authority,
    identity: item.identity,
    corroboration: 'single',
    independent: 0,
  });
}

export function isLexicallyEligible(item, evalDate = '2026-12-17') {
  if (!item) return false;
  if (item.status !== 'active') return false;
  if (item.effectiveUntil && String(item.effectiveUntil) < String(evalDate)) return false;
  return passesFloor(item);
}

export class LexicalIndex extends LexicalCoreIndex {
  constructor({ corpus, evalDate = '2026-12-17', scoring = {}, excludedItemIds = [], excludedChunkIds = [] } = {}) {
    const source = corpus ?? {};
    const excludedItems = new Set(excludedItemIds);
    const excludedChunks = new Set(excludedChunkIds);
    const items = (source.items ?? []).filter(
      (item) => !excludedItems.has(item.itemId) && isLexicallyEligible(item, evalDate),
    );
    const eligibleItemIds = new Set(items.map((item) => item.itemId));
    const chunks = (source.chunks ?? []).filter(
      (chunk) => eligibleItemIds.has(chunk.itemId) && !excludedChunks.has(chunk.chunkId),
    );
    super({ items, chunks, evalDate, scoring });
    this.corpus = corpus;
  }

  /** Diagnostic features for a query against a specific item/chunk (top candidate). */
  featuresFor(query, { itemId = null, chunkId = null } = {}) {
    let row = null;
    if (chunkId) row = this.chunkRows.find((r) => String(r.chunk.chunkId) === String(chunkId));
    else if (itemId) row = this.chunkRows.find((r) => String(r.chunk.itemId) === String(itemId));
    if (!row) return null;
    return super.featuresFor(query, { itemId, chunkId });
  }
}

export { normalizeQuery, tokenize, analyzeQuery, extractIdentifiers, DEFAULT_SCORING };
