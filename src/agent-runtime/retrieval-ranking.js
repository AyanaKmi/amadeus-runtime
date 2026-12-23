// Explicit optional hybrid ranking capability for the independent Agent Runtime.
// Keeping this as a separate entry means the minimal runtime never loads corpus
// modules unless a caller opts in by importing this module.
import { runHybridRanking } from '../bot/corpus/hybrid-ranking.js';
import { extractRetrievalRanking, invokeRetrievalSource } from './context-contributions.js';

/** Rank retrieval candidates with the formal hybrid ranking core. */
export function rankRetrievalCandidates(raw, { query = '', maxItems = 5, signal = null } = {}) {
  const extracted = extractRetrievalRanking(raw);
  const effectiveQuery = String(query || extracted.query || '').trim();
  const limit = Math.max(1, Math.min(20, Number.isInteger(maxItems) ? maxItems : 5));
  const hasDense = extracted.dense.length > 0;
  if (!effectiveQuery) {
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
  const config = {
    ...(extracted.config || {}),
    finalK: limit,
    candidateK: Math.max(limit * 5, 50),
    ...(hasDense ? {} : { lexicalWeight: 1, denseWeight: 0 })
  };
  const ranked = runHybridRanking({
    query: effectiveQuery,
    lexicalRanking: extracted.lexical,
    denseRanking: extracted.dense,
    candidateTextById: extracted.extraText,
    target: 'item',
    config,
    signal
  });
  const items = [];
  for (const entry of ranked.ranking ?? []) {
    const id = String(entry.itemId ?? entry.id ?? '');
    const text = extracted.extraText.get(id) ?? '';
    if (!id || !text) continue;
    items.push({ id, text, source: extracted.sourceMap.get(id) ?? '' });
    if (items.length >= limit) break;
  }
  return items;
}

/**
 * Wrap a retrieval source/raw value so it ranks with the formal hybrid core.
 * Pass the returned function as `retrieval` to createAgent, or pass
 * `{ rank: rankRetrievalCandidates }` directly to collectRetrievalContext.
 */
export function createRankedRetrievalProvider(retrieval, { rank = rankRetrievalCandidates, ...rankOptions } = {}) {
  const ranker = typeof rank === 'function' ? rank : rankRetrievalCandidates;
  return async function rankedRetrievalProvider(input = {}) {
    const { query = '', maxItems = 5, signal = null } = input || {};
    const raw = await invokeRetrievalSource(retrieval, input);
    const ranked = await ranker(raw, { query, maxItems, signal, ...rankOptions });
    const items = Array.isArray(ranked)
      ? ranked
      : (ranked && typeof ranked === 'object' && Array.isArray(ranked.items) ? ranked.items : []);
    return { items };
  };
}
