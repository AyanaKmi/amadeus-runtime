// Rank-fusion primitives (H2 candidate union, H3/H4 RRF, H7 multi-query).
// RRF and ranking normalization consume the formal src/bot/corpus/rank-fusion.js
// module; only the labs-specific H2 candidate-union construction stays here.
// Fusion operates on ranks (not uncalibrated raw score sums) with deterministic
// tie-breaks.

import {
  codePointCompare,
  targetIdOf,
  normalizeRanking,
  rankMap,
  fuseRankings
} from '../../../src/bot/corpus/rank-fusion.js';

export { targetIdOf, normalizeRanking, rankMap, fuseRankings };

export const DEFAULT_RRF_K = 60;
export const DEFAULT_CANDIDATE_K = 50;
export const DEFAULT_FINAL_K = 10;

/**
 * H2: candidate union ranked by best source rank (min rank), then lexical rank,
 * dense rank, id. No raw score addition. Returns union ranking and metadata.
 */
export function candidateUnionRanking({
  lexicalRanking = [], denseRanking = [], candidateK = DEFAULT_CANDIDATE_K, finalK = null, target = 'item',
} = {}) {
  const lex = normalizeRanking(lexicalRanking, target, { limit: candidateK });
  const dense = normalizeRanking(denseRanking, target, { limit: candidateK });
  const lexMap = new Map(lex.map((e) => [e.id, e.rank]));
  const denseMap = new Map(dense.map((e) => [e.id, e.rank]));
  const lexById = new Map(lex.map((e) => [e.id, e]));
  const denseById = new Map(dense.map((e) => [e.id, e]));
  const ids = new Set([...lexMap.keys(), ...denseMap.keys()]);
  const entries = [...ids].map((id) => {
    const lr = lexMap.get(id) ?? Number.POSITIVE_INFINITY;
    const dr = denseMap.get(id) ?? Number.POSITIVE_INFINITY;
    const bestRank = Math.min(lr, dr);
    return {
      id,
      itemId: lexById.get(id)?.itemId ?? denseById.get(id)?.itemId ?? id,
      chunkId: lexById.get(id)?.chunkId ?? denseById.get(id)?.chunkId ?? null,
      lexicalRank: Number.isFinite(lr) ? lr : null,
      denseRank: Number.isFinite(dr) ? dr : null,
      bestSourceRank: bestRank,
      unionOrder: bestRank,
      score: null, // H2 does not assign a calibrated combined score
      rankingMethod: 'candidate_union_by_best_source_rank',
    };
  });
  entries.sort((a, b) => {
    if (a.bestSourceRank !== b.bestSourceRank) return a.bestSourceRank - b.bestSourceRank;
    const la = a.lexicalRank ?? Number.POSITIVE_INFINITY;
    const lb = b.lexicalRank ?? Number.POSITIVE_INFINITY;
    if (la !== lb) return la - lb;
    const da = a.denseRank ?? Number.POSITIVE_INFINITY;
    const db = b.denseRank ?? Number.POSITIVE_INFINITY;
    if (da !== db) return da - db;
    return codePointCompare(a.id, b.id);
  });
  entries.forEach((e, i) => { e.rank = i + 1; });
  const limited = finalK != null ? entries.slice(0, finalK) : entries;
  return {
    ranking: limited,
    stats: {
      candidateK,
      unionCandidates: entries.length,
      lexicalCandidates: lex.length,
      denseCandidates: dense.length,
      onlyLexical: [...ids].filter((id) => !denseMap.has(id)).length,
      onlyDense: [...ids].filter((id) => !lexMap.has(id)).length,
      overlap: [...ids].filter((id) => lexMap.has(id) && denseMap.has(id)).length,
    },
  };
}

/**
 * Reciprocal Rank Fusion over named rankings via formal fuseRankings.
 * score = sum(weight_i / (rrfK + rank_i)); rank_i is 1-based.
 */
export function rrfFuse({
  rankings = [], rrfK = DEFAULT_RRF_K, candidateK = DEFAULT_CANDIDATE_K, finalK = DEFAULT_FINAL_K, target = 'item',
} = {}) {
  // Labs historically allowed finalK=null to keep the full fused list; the
  // formal primitive requires a non-negative integer, so map null to a large
  // integer and restore the reported finalK.
  const effectiveFinalK = finalK == null ? Number.MAX_SAFE_INTEGER : finalK;
  const fused = fuseRankings({ rankings, rrfK, candidateK, finalK: effectiveFinalK, target });
  if (finalK == null) {
    return { ...fused, stats: { ...fused.stats, finalK } };
  }
  return fused;
}

export function weightedRrf({
  lexicalRanking = [], denseRanking = [], lexicalWeight = 0.5, denseWeight = 0.5,
  rrfK = DEFAULT_RRF_K, candidateK = DEFAULT_CANDIDATE_K, finalK = DEFAULT_FINAL_K, target = 'item',
} = {}) {
  return rrfFuse({
    rankings: [
      { name: 'lexical', ranking: lexicalRanking, weight: lexicalWeight },
      { name: 'dense', ranking: denseRanking, weight: denseWeight },
    ],
    rrfK, candidateK, finalK, target,
  });
}

export function standardRrf({
  lexicalRanking = [], denseRanking = [], rrfK = DEFAULT_RRF_K,
  candidateK = DEFAULT_CANDIDATE_K, finalK = DEFAULT_FINAL_K, target = 'item',
} = {}) {
  return weightedRrf({
    lexicalRanking, denseRanking, lexicalWeight: 1, denseWeight: 1,
    rrfK, candidateK, finalK, target,
  });
}

/** Fuse multiple query-variant rankings with RRF (H7). */
export function multiQueryRrf({
  rankings = [], rrfK = DEFAULT_RRF_K, candidateK = DEFAULT_CANDIDATE_K, finalK = DEFAULT_FINAL_K, target = 'item',
} = {}) {
  return rrfFuse({
    rankings: rankings.map((r, i) => ({
      name: r.name ?? `variant_${i}`,
      ranking: r.ranking ?? r,
      weight: r.weight == null ? 1 : r.weight,
    })),
    rrfK, candidateK, finalK, target,
  });
}

export function rankingToIds(ranking, target = 'item') {
  return normalizeRanking(ranking, target).map((e) => e.id);
}
