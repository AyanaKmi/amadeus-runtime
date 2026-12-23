// Host-independent weighted reciprocal rank fusion. Pass explicit limits and scoring policy.
export function codePointCompare(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

export function targetIdOf(entry, target = 'item') {
  if (entry == null) return null;
  if (typeof entry === 'string') return entry || null;
  if (typeof entry === 'number') return String(entry);
  if (typeof entry !== 'object') return null;
  if (target === 'chunk') {
    return entry.chunkId != null && String(entry.chunkId) !== '' ? String(entry.chunkId) : null;
  }
  return entry.itemId != null && String(entry.itemId) !== '' ? String(entry.itemId) : null;
}

/** Deduplicate ranking preserving first occurrence and assign 1-based rank. */
export function normalizeRanking(ranking, target = 'item', { limit = null } = {}) {
  const seen = new Set();
  const out = [];
  for (const entry of ranking ?? []) {
    const id = targetIdOf(entry, target);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const normalized = typeof entry === 'object' && entry !== null
      ? { ...entry, id, rank: out.length + 1 }
      : { id, rank: out.length + 1 };
    out.push(normalized);
    if (limit != null && out.length >= limit) break;
  }
  return out;
}

export function rankMap(ranking, target = 'item', { limit = null } = {}) {
  const map = new Map();
  for (const entry of normalizeRanking(ranking, target, { limit })) map.set(entry.id, entry.rank);
  return map;
}

/**
 * Reciprocal Rank Fusion over named rankings.
 * score = sum(weight_i / (rrfK + rank_i)); rank_i is 1-based.
 * A candidate missing from a source contributes nothing from that source.
 * Deterministic tie-break: score desc, bestRank asc, id code point asc.
 *
 * Each source supplies { name, ranking, weight }.
 */
export function fuseRankings({ rankings, rrfK, candidateK, finalK, target = 'item' }) {
  if (!Number.isFinite(rrfK) || rrfK <= 0) throw new RangeError('rrfK must be > 0');
  if (!Number.isInteger(candidateK) || candidateK < 1) throw new RangeError('candidateK must be a positive integer');
  if (!Number.isInteger(finalK) || finalK < 0) throw new RangeError('finalK must be a non-negative integer');
  const prepared = rankings.map((source) => ({
    name: source.name ?? 'source',
    weight: source.weight == null ? 1 : Number(source.weight),
    entries: normalizeRanking(source.ranking ?? [], target, { limit: candidateK }),
  }));
  for (const source of prepared) {
    if (!Number.isFinite(source.weight) || source.weight < 0) throw new RangeError(`invalid weight for ${source.name}`);
  }
  const byId = new Map();
  for (let si = 0; si < prepared.length; si += 1) {
    const source = prepared[si];
    for (const entry of source.entries) {
      const contribution = source.weight / (rrfK + entry.rank);
      let acc = byId.get(entry.id);
      if (!acc) {
        acc = {
          id: entry.id,
          itemId: entry.itemId ?? entry.id,
          chunkId: entry.chunkId ?? null,
          score: 0,
          rrfContributions: {},
          componentRanks: {},
          firstSeenOrder: si,
          bestRank: Number.POSITIVE_INFINITY,
        };
        byId.set(entry.id, acc);
      }
      acc.score += contribution;
      acc.rrfContributions[source.name] = contribution;
      acc.componentRanks[source.name] = entry.rank;
      acc.bestRank = Math.min(acc.bestRank, entry.rank);
    }
  }
  const entries = [...byId.values()];
  entries.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank;
    return codePointCompare(a.id, b.id);
  });
  entries.forEach((e, i) => { e.rank = i + 1; });
  const limited = entries.slice(0, finalK);
  return {
    ranking: limited,
    all: entries,
    stats: {
      rrfK,
      candidateK,
      finalK,
      sources: prepared.map((s) => ({ name: s.name, weight: s.weight, size: s.entries.length })),
      fusedCandidates: entries.length,
    },
  };
}
