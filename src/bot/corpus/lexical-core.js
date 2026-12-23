// Production lexical core used by the H5 hybrid branch.
//
// It ranks active, floor-eligible corpus candidates with the production
// query analysis (identifierTerms=true, cjkUnigrams=false, k1=1.2, b=0.75,
// coverage/title/identifier multipliers 0). It intentionally does NOT apply
// domain routing, composite authority ranking, or evidence admission; callers
// combine it with exact dense retrieval, RRF and identifier protection, then
// run the existing formal admission/citation path.
//
// The existing lexical-only CorpusSearch path is unchanged (formal BM25).

import {
  normalizeQuery, tokenizeSearch, analyzeQuery,
  bm25Idf, createIdfLookup, rawBm25Score, scoreLexicalRow, termFrequency, tokenStats
} from './query-analysis.js';
import { computeCorroboration, passesFloor } from './metrics.js';
import { getChunkTokenStats } from './read-model.js';

export const LEXICAL_CORE_SCORING = Object.freeze({
  identifierTerms: true,
  cjkUnigrams: false,
  k1: 1.2,
  b: 0.75,
  coverageWeight: 0,
  titleWeight: 0,
  identifierWeight: 0,
});

const tokenizeCoreDefault = (text) => tokenizeSearch(text, LEXICAL_CORE_SCORING);

const float = (value) => Number(value);
const codePointCompare = (a, b) => {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa === sb ? 0 : (sa < sb ? -1 : 1);
};
const round4 = (value) => (Number.isFinite(value) ? Math.round(value * 10000) / 10000 : 0);

const compareScoredEntries = (a, b) => {
  if (a.score !== b.score) return b.score - a.score;
  if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
  const c = codePointCompare(a.itemId, b.itemId);
  if (c !== 0) return c;
  return codePointCompare(a.chunkId, b.chunkId);
};

export function passageTextFor(item, chunk) {
  const title = String(item?.title ?? '').trim();
  const body = String(chunk?.text ?? '').trim();
  return title ? `${title}\n${body}` : body;
}

export function isLexicallyEligibleItem({
  item, authority, evalDate, corroboration = null, independent = null,
}) {
  if (!item) return false;
  if (item.status !== undefined && item.status !== 'active') return false;
  if (item.effectiveUntil && String(item.effectiveUntil).slice(0, 10) < String(evalDate).slice(0, 10)) return false;
  const identity = item.identity;
  const auth = authority ?? item.authority;
  // Mirror formal metrics.js#passesFloor so hybrid lexical/dense candidates
  // include corroborated media/primary items admitted by the lexical path.
  return passesFloor({
    authority: auth,
    corroboration: corroboration ?? item.corroboration ?? 'single',
    independent: independent ?? item.independent ?? 0,
    identity,
  });
}

export class LexicalCoreIndex {
  constructor({
    items = [], chunks = [], evalDate = '2026-12-17', scoring = {}, ownerPrivateItemIds = null,
    chunkTokenStats = null,
  } = {}) {
    this.evalDate = evalDate;
    this.scoring = { ...LEXICAL_CORE_SCORING, ...(scoring ?? {}) };
    this.ownerPrivateItemIds = ownerPrivateItemIds instanceof Set ? ownerPrivateItemIds : new Set(ownerPrivateItemIds ?? []);
    const itemList = Array.from(items ?? []);
    const chunkList = Array.from(chunks ?? []);
    this.itemById = new Map(itemList.map((item) => [String(item.itemId), item]));
    this.chunkById = new Map(chunkList.map((chunk) => [String(chunk.chunkId), chunk]));
    this.eligibleItemIds = new Set();
    for (const item of itemList) {
      if (isLexicallyEligibleItem({
        item,
        authority: item.authority,
        evalDate: this.evalDate,
        corroboration: item.corroboration,
        independent: item.independent,
      }) || this.ownerPrivateItemIds.has(String(item.itemId))) {
        this.eligibleItemIds.add(String(item.itemId));
      }
    }
    this.chunkRows = [];
    for (const chunk of chunkList) {
      if (!this.eligibleItemIds.has(String(chunk.itemId))) continue;
      const stats = chunkTokenStats
        ? chunkTokenStats(chunk)
        : tokenStats(String(chunk.text ?? ''), tokenizeSearch(String(chunk.text ?? ''), this.scoring));
      if (!stats.length) continue;
      this.chunkRows.push({
        chunk,
        item: this.itemById.get(String(chunk.itemId)),
        length: stats.length,
        tf: stats.tf,
        uniqueTerms: stats.uniqueTerms,
      });
    }
    this.N = this.chunkRows.length;
    this.df = new Map();
    for (const row of this.chunkRows) {
      for (const term of row.uniqueTerms) this.df.set(term, (this.df.get(term) ?? 0) + 1);
    }
    this.avgdl = this.N > 0 ? this.chunkRows.reduce((sum, row) => sum + row.length, 0) / this.N : 0;
    this.eligibleChunkIds = new Set(this.chunkRows.map((row) => String(row.chunk.chunkId)));
    this._titleStats = new Map();
  }

  idf(term) {
    return bm25Idf(this.N, this.df.get(term) ?? 0);
  }

  _titleFor(item) {
    const key = String(item?.itemId ?? '');
    if (this._titleStats.has(key)) return this._titleStats.get(key);
    const titleText = String(item?.title ?? '').trim();
    const terms = tokenizeSearch(titleText, this.scoring);
    const stats = { text: titleText, normalized: normalizeQuery(titleText), tf: termFrequency(terms) };
    this._titleStats.set(key, stats);
    return stats;
  }

  _scoreRow(row, queryWeights, queryAnalysis, totals, idfOf = null, rawScore = null) {
    const idfFor = idfOf ?? ((term) => this.idf(term));
    const raw = rawScore ?? rawBm25Score(row, queryWeights, {
      k1: this.scoring.k1, b: this.scoring.b, avgdl: this.avgdl, idfOf: idfFor,
    });
    if (raw <= 0) return null;
    const scored = scoreLexicalRow({
      row, queryWeights, queryAnalysis, totals, scoring: this.scoring,
      k1: this.scoring.k1, b: this.scoring.b, avgdl: this.avgdl, idfOf: idfFor,
      titleStats: this._titleFor(row.item), rawScore: raw,
    });
    return {
      score: scored.score,
      rawScore: scored.rawScore,
      chunk: row.chunk,
      item: row.item,
      features: {
        ...scored.features,
        identifiers: (queryAnalysis?.identifiers ?? []).map((i) => ({ raw: i.raw, normalized: i.normalized, kind: i.kind })),
      },
    };
  }

  _queryContext(query) {
    const raw = String(query ?? '');
    const scoring = this.scoring;
    const queryAnalysis = analyzeQuery(raw, scoring);
    const queryWeights = new Map();
    for (const term of tokenizeSearch(raw, scoring)) queryWeights.set(term, 1);
    const queryTerms = queryAnalysis.queryTerms;
    const latinTerms = queryAnalysis.latinTerms;
    const idfOf = createIdfLookup(this.N, this.df);
    for (const term of queryWeights.keys()) idfOf(term);
    for (const term of queryTerms) idfOf(term);
    for (const term of latinTerms) idfOf(term);
    const totalIdf = queryTerms.reduce((sum, term) => sum + idfOf(term), 0);
    const totalLatinIdf = latinTerms.reduce((sum, term) => sum + idfOf(term), 0);
    return {
      queryAnalysis, queryWeights, queryTerms, latinTerms, idfOf,
      totals: { totalIdf, totalLatinIdf, latinSet: new Set(latinTerms), latinTerms },
    };
  }

  _defaultScoringFastPath() {
    const s = this.scoring;
    return (s.coverageWeight ?? 0) === 0 && (s.titleWeight ?? 0) === 0 && (s.identifierWeight ?? 0) === 0;
  }

  _rawScoreForRow(row, ctx) {
    return rawBm25Score(row, ctx.queryWeights, {
      k1: this.scoring.k1,
      b: this.scoring.b,
      avgdl: this.avgdl,
      idfOf: ctx.idfOf,
    });
  }

  scoreChunks(query, { topK = null } = {}) {
    const ctx = this._queryContext(query);
    if (!this._defaultScoringFastPath()) {
      const rows = [];
      for (const row of this.chunkRows) {
        const scored = this._scoreRow(row, ctx.queryWeights, ctx.queryAnalysis, ctx.totals, ctx.idfOf);
        if (!scored) continue;
        rows.push({
          chunkId: row.chunk.chunkId,
          chunk: row.chunk,
          itemId: row.chunk.itemId,
          item: row.item,
          ordinal: row.chunk.ordinal ?? 0,
          score: scored.score,
          rawScore: scored.rawScore,
          features: scored.features,
        });
      }
      rows.sort(compareScoredEntries);
      rows.forEach((r, i) => { r.rank = i + 1; });
      return topK != null ? rows.slice(0, topK) : rows;
    }
    const entries = [];
    for (const row of this.chunkRows) {
      const rawScore = this._rawScoreForRow(row, ctx);
      if (rawScore <= 0) continue;
      entries.push({
        row,
        score: rawScore,
        rawScore,
        ordinal: row.chunk.ordinal ?? 0,
        itemId: row.chunk.itemId,
        chunkId: row.chunk.chunkId,
      });
    }
    entries.sort(compareScoredEntries);
    const selected = topK != null ? entries.slice(0, topK) : entries;
    return selected.map((entry, index) => {
      const scored = this._scoreRow(entry.row, ctx.queryWeights, ctx.queryAnalysis, ctx.totals, ctx.idfOf, entry.rawScore);
      return {
        chunkId: entry.row.chunk.chunkId,
        chunk: entry.row.chunk,
        itemId: entry.row.chunk.itemId,
        item: entry.row.item,
        ordinal: entry.row.chunk.ordinal ?? 0,
        score: scored.score,
        rawScore: scored.rawScore,
        features: scored.features,
        rank: index + 1,
      };
    });
  }

  rankChunks(query, { topK = null } = {}) {
    return this.scoreChunks(query, { topK });
  }

  rankItems(query, { topK = null } = {}) {
    if (!this._defaultScoringFastPath()) {
      const chunkRows = this.scoreChunks(query);
      const best = new Map();
      for (const row of chunkRows) {
        const key = String(row.itemId);
        const prev = best.get(key);
        if (!prev || row.score > prev.score
          || (row.score === prev.score && (row.ordinal < prev.ordinal
            || (row.ordinal === prev.ordinal && codePointCompare(row.chunkId, prev.chunkId) < 0)))) {
          best.set(key, row);
        }
      }
      const items = [...best.values()];
      items.sort(compareScoredEntries);
      items.forEach((r, i) => { r.rank = i + 1; });
      return topK != null ? items.slice(0, topK) : items;
    }
    const ctx = this._queryContext(query);
    const best = new Map();
    for (const row of this.chunkRows) {
      const rawScore = this._rawScoreForRow(row, ctx);
      if (rawScore <= 0) continue;
      const score = rawScore;
      const ordinal = row.chunk.ordinal ?? 0;
      const key = String(row.chunk.itemId);
      const prev = best.get(key);
      if (!prev || score > prev.score
        || (score === prev.score && (ordinal < prev.ordinal
          || (ordinal === prev.ordinal && codePointCompare(row.chunk.chunkId, prev.chunkId) < 0)))) {
        best.set(key, {
          row,
          score,
          rawScore,
          ordinal,
          itemId: row.chunk.itemId,
          chunkId: row.chunk.chunkId,
        });
      }
    }
    const entries = [...best.values()];
    entries.sort(compareScoredEntries);
    const selected = topK != null ? entries.slice(0, topK) : entries;
    return selected.map((entry, index) => {
      const scored = this._scoreRow(entry.row, ctx.queryWeights, ctx.queryAnalysis, ctx.totals, ctx.idfOf, entry.rawScore);
      return {
        chunkId: entry.row.chunk.chunkId,
        chunk: entry.row.chunk,
        itemId: entry.row.chunk.itemId,
        item: entry.row.item,
        ordinal: entry.ordinal,
        score: scored.score,
        rawScore: scored.rawScore,
        features: scored.features,
        rank: index + 1,
      };
    });
  }

  featuresFor(query, { itemId = null, chunkId = null } = {}) {
    const ctx = this._queryContext(query);
    let row = null;
    if (chunkId) row = this.chunkRows.find((r) => String(r.chunk.chunkId) === String(chunkId));
    else if (itemId) row = this.chunkRows.find((r) => String(r.chunk.itemId) === String(itemId));
    if (!row) {
      return {
        evidenceCoverage: 0, chunkCoverage: 0, titleCoverage: 0,
        queryTermCount: ctx.queryTerms.length, matchedTermCount: 0,
        identifierCount: ctx.queryAnalysis.identifiers.length, identifierCoverage: 0,
        latinTermCount: ctx.latinTerms.length, latinCoverage: 0,
        phraseMatched: false, rawBm25Normalized: 0,
        identifiers: ctx.queryAnalysis.identifiers,
      };
    }
    const scored = this._scoreRow(row, ctx.queryWeights, ctx.queryAnalysis, ctx.totals, ctx.idfOf);
    if (!scored) {
      return {
        evidenceCoverage: 0, chunkCoverage: 0, titleCoverage: 0,
        queryTermCount: ctx.queryTerms.length, matchedTermCount: 0,
        identifierCount: ctx.queryAnalysis.identifiers.length, identifierCoverage: 0,
        latinTermCount: ctx.latinTerms.length, latinCoverage: 0,
        phraseMatched: false, rawBm25Normalized: 0,
        identifiers: ctx.queryAnalysis.identifiers,
      };
    }
    return scored.features;
  }
}

/**
 * Build a lexical core index over the formal evidence candidates (already
 * visibility/filter/subscription scoped). The eligible floor mirrors the
 * frozen lexical-core experiment; owner-private notes are kept visible to
 * their owner.
 */
export function buildLexicalCoreFromEvidence({
  evidence, readModel, clockMs, ownerPrivateItemIds = null,
} = {}) {
  const evalDate = new Date(clockMs).toISOString().slice(0, 10);
  const items = [];
  const chunks = [];
  const candidateById = new Map();
  const docById = evidence?.docById ?? readModel?.docById ?? new Map();
  const claimItems = evidence?.claimItems ?? new Map();
  for (const candidate of evidence?.candidates ?? []) {
    const item = candidate.item;
    const doc = candidate.doc;
    if (!item || !doc) continue;
    candidateById.set(String(item.itemId), candidate);
    const corroboration = computeCorroboration(item, {
      items: claimItems.get(item.claimKey) ?? [],
      docById,
    });
    items.push({
      itemId: item.itemId,
      docId: item.docId,
      title: item.title,
      text: item.body ?? '',
      revision: item.revision,
      identity: item.identity,
      authority: doc.authority,
      status: item.status,
      effectiveUntil: item.effectiveUntil ?? null,
      corroboration: corroboration.value,
      independent: corroboration.independent,
      doc,
      candidate,
    });
    const list = readModel?.chunksByItemId?.get(item.itemId) ?? [];
    for (const entry of list) {
      const chunk = entry.chunk ?? entry;
      chunks.push({
        chunkId: chunk.chunkId,
        itemId: chunk.itemId,
        ordinal: chunk.ordinal ?? 0,
        charStart: chunk.charStart ?? 0,
        charEnd: chunk.charEnd ?? 0,
        text: chunk.text,
      });
    }
  }
  const index = new LexicalCoreIndex({
    items,
    chunks,
    evalDate,
    scoring: {},
    ownerPrivateItemIds,
    chunkTokenStats: readModel
      ? (chunk) => getChunkTokenStats(readModel, chunk, tokenizeCoreDefault)
      : null,
  });
  const itemTextById = new Map();
  const chunkTextById = new Map();
  for (const item of items) {
    const itemChunks = chunks.filter((chunk) => String(chunk.itemId) === String(item.itemId))
      .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    itemTextById.set(String(item.itemId), [item.title ?? '', item.text ?? '', ...itemChunks.map((c) => c.text ?? '')].join('\n'));
  }
  for (const chunk of chunks) {
    const item = index.itemById.get(String(chunk.itemId));
    chunkTextById.set(String(chunk.chunkId), passageTextFor(item, chunk));
  }
  return {
    index,
    evalDate,
    candidateById,
    itemTextById,
    chunkTextById,
    eligibleItemIds: index.eligibleItemIds,
    eligibleChunkIds: index.eligibleChunkIds,
    textByIdFor(target) {
      return target === 'chunk' ? chunkTextById : itemTextById;
    },
  };
}

export { round4, float };
