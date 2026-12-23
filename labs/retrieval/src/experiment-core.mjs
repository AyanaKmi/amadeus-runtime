// Core runner for H0-H7 retrieval experiments (Agent E, retrieval lab).
// Real quality runs must pass a real-model embedding provider (asserted by the
// CLI/dev-run scripts); deterministic fixture vectors are only for unit tests.

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ExactVectorIndex } from './vector-index.mjs';
import { LexicalIndex, isLexicallyEligible, DEFAULT_LEXICAL_SCORING } from './lexical.mjs';
import { createFormalBm25 } from './formal-bm25.mjs';
import {
  candidateUnionRanking, standardRrf, weightedRrf, multiQueryRrf, normalizeRanking,
} from './fusion.mjs';
import {
  deriveCorpusEntityNames, extractKeyIdentifiers, applyIdentifierProtection,
  countKeyIdentifierRegressions, classifyQueryType, identifierCoverageForText,
} from './identifier-protection.mjs';
import { rewriteQuery, rewriteStats } from './query-rewrite.mjs';
import {
  computeAdmissionFeatures, evaluateAdmission, normalizeAdmissionPolicy,
  DEFAULT_ADMISSION_POLICY, threeLayerDecision,
} from './admission.mjs';
import {
  evaluateRetrieval, summarizeEvaluation, metricEntry, categoryBreakdownFromRows,
} from './evaluation.mjs';
import {
  pairedBootstrapRows, DEFAULT_BOOTSTRAP_SAMPLES, DEFAULT_BOOTSTRAP_SEED,
} from './bootstrap.mjs';
import { CHUNKING_VERSION, EMBEDDING_PIPELINE_VERSION } from './providers.mjs';

export const EXPERIMENT_SCHEMA_VERSION = 'amadeus-lab-1-retrieval-experiment-1';
export const VARIANT_IDS = Object.freeze([
  'H0-formal', 'H0-core', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7',
]);

export const DEFAULT_EXPERIMENT_CONFIG = Object.freeze({
  candidateK: 50,
  finalK: 10,
  rrfK: 60,
  lexicalWeight: 0.5,
  denseWeight: 0.5,
  baseVariant: 'H4',
  identifierProtection: Object.freeze({ enabled: true, retentionK: 1, applyToAll: false }),
  admission: DEFAULT_ADMISSION_POLICY,
  queryRewrite: Object.freeze({
    maxVariants: 4, includeTokenVariant: true, originalWeight: 1, variantWeight: 1,
  }),
});

export function normalizeExperimentConfig(input = {}) {
  const src = input?.algorithm && typeof input.algorithm === 'object' ? {
    ...input.algorithm.params, ...input.algorithm,
    identifierProtection: input.algorithm.identifierProtection ?? input.identifierProtection,
    admission: input.algorithm.admission ?? input.admission,
    queryRewrite: input.algorithm.queryRewrite ?? input.queryRewrite,
  } : input;
  const base = DEFAULT_EXPERIMENT_CONFIG;
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const config = {
    candidateK: Math.max(1, Math.trunc(num(src.candidateK, base.candidateK))),
    finalK: Math.max(1, Math.trunc(num(src.finalK, base.finalK))),
    rrfK: Math.max(0.0001, num(src.rrfK, base.rrfK)),
    lexicalWeight: Math.max(0, num(src.lexicalWeight, base.lexicalWeight)),
    denseWeight: Math.max(0, num(src.denseWeight, base.denseWeight)),
    baseVariant: ['H2', 'H3', 'H4', 'H5'].includes(src.baseVariant) ? src.baseVariant : base.baseVariant,
    identifierProtection: {
      ...base.identifierProtection,
      ...(src.identifierProtection && typeof src.identifierProtection === 'object' ? src.identifierProtection : {}),
    },
    admission: normalizeAdmissionPolicy({
      ...DEFAULT_ADMISSION_POLICY,
      ...(src.admission && typeof src.admission === 'object' ? src.admission : {}),
    }),
    queryRewrite: {
      ...base.queryRewrite,
      ...(src.queryRewrite && typeof src.queryRewrite === 'object' ? src.queryRewrite : {}),
    },
  };
  if (config.lexicalWeight === 0 && config.denseWeight === 0) {
    throw new Error('lexicalWeight and denseWeight cannot both be zero');
  }
  return config;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function passageTextFor(item, chunk) {
  const title = String(item?.title ?? '').trim();
  const body = String(chunk?.text ?? '').trim();
  return title ? `${title}\n${body}` : body;
}

export function buildCorpusContext({ corpus, evalDate = '2026-12-17', excludedItemIds = [], excludedChunkIds = [] }) {
  const excludedItems = new Set(excludedItemIds);
  const excludedChunks = new Set(excludedChunkIds);
  const itemById = new Map((corpus.items ?? []).map((it) => [it.itemId, it]));
  const chunkById = new Map((corpus.chunks ?? []).map((ch) => [ch.chunkId, ch]));
  const itemTextById = new Map();
  const chunkTextById = new Map();
  const activeChunks = [];
  const activeItems = new Set();
  for (const item of corpus.items ?? []) {
    if (!isLexicallyEligible(item, evalDate) || excludedItems.has(item.itemId)) continue;
    activeItems.add(item.itemId);
    const itemChunks = (corpus.chunks ?? []).filter((ch) => ch.itemId === item.itemId)
      .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
    const textParts = [item.title ?? '', item.text ?? '', ...itemChunks.map((ch) => ch.text ?? '')];
    itemTextById.set(item.itemId, textParts.join('\n'));
  }
  for (const chunk of corpus.chunks ?? []) {
    if (!activeItems.has(chunk.itemId) || excludedChunks.has(chunk.chunkId)) continue;
    const item = itemById.get(chunk.itemId);
    chunkTextById.set(chunk.chunkId, passageTextFor(item, chunk));
    activeChunks.push({ item, chunk, text: passageTextFor(item, chunk) });
  }
  const entities = deriveCorpusEntityNames(corpus);
  return {
    corpus, evalDate, itemById, chunkById, activeItems, activeChunks,
    itemTextById, chunkTextById, entities,
    textByIdFor(target) {
      return target === 'chunk' ? chunkTextById : itemTextById;
    },
  };
}

export class ExperimentContext {
  constructor({ corpus, evalDate = '2026-12-17', provider, excludedItemIds = [], excludedChunkIds = [] }) {
    if (!provider) throw new Error('ExperimentContext requires embedding provider');
    this.provider = provider;
    this.evalDate = evalDate;
    this.corpusCtx = buildCorpusContext({ corpus, evalDate, excludedItemIds, excludedChunkIds });
    this.corpus = corpus;
    this.lexicalIndex = new LexicalIndex({
      corpus, evalDate, scoring: {}, excludedItemIds, excludedChunkIds,
    });
    this.formal = createFormalBm25({ corpus, clockMs: Date.parse(`${evalDate}T00:00:00.000Z`) });
    this.denseIndex = null;
    this._lexicalCache = new Map();
    this._denseCache = new Map();
    this._queryVectorCache = new Map();
    this.stats = {
      embeddedPassages: 0,
      queryVectorCalls: 0,
      uniqueQueryTexts: 0,
      embeddingPrepMs: null,
      queryEmbedMsTotal: 0,
      queryEmbedCalls: 0,
    };
  }

  async initialize() {
    const t0 = performance.now();
    const records = this.corpusCtx.activeChunks.map(({ item, chunk, text }) => ({
      entryId: chunk.chunkId,
      itemId: chunk.itemId,
      chunkId: chunk.chunkId,
      ordinal: chunk.ordinal ?? 0,
      contentHash: sha256Text(text),
      text,
      vector: null,
    }));
    const tEmbed0 = performance.now();
    const vectors = records.length
      ? await this.provider.embedDocuments(records.map((r) => r.text)) : [];
    const embedMs = performance.now() - tEmbed0;
    this.stats.embeddedPassages = records.length;
    const dims = this.provider.dimensions ?? (vectors[0]?.length || 384);
    this.denseIndex = new ExactVectorIndex({
      dimensions: dims, metric: 'cosine', normalize: true, target: 'item',
    });
    for (let i = 0; i < records.length; i += 1) {
      const res = this.denseIndex.addEntry({ ...records[i], vector: vectors[i] });
      if (!res.ok) {
        throw new Error(`invalid real embedding for ${records[i].chunkId}: ${res.error?.code} ${res.error?.message}`);
      }
    }
    if (this.denseIndex.rejected.length) {
      throw new Error(`dense index rejected ${this.denseIndex.rejected.length} vectors`);
    }
    this.initializeMs = Number((performance.now() - t0).toFixed(3));
    this.passageEmbeddingMs = Number(embedMs.toFixed(3));
    this.indexDimensions = dims;
    return this;
  }

  async _queryVector(text) {
    const key = String(text);
    if (!this._queryVectorCache.has(key)) {
      this.stats.queryVectorCalls += 1;
      const t0 = performance.now();
      const vec = await this.provider.embedQuery(key);
      this.stats.queryEmbedMsTotal += performance.now() - t0;
      this.stats.queryEmbedCalls += 1;
      this._queryVectorCache.set(key, vec);
    }
    return this._queryVectorCache.get(key);
  }

  async prepareQueryTexts(queries, { includeRewrite = false, maxVariants = 4, includeTokenVariant = true } = {}) {
    const t0 = performance.now();
    const texts = new Set();
    for (const q of queries ?? []) {
      if (includeRewrite) {
        const rw = rewriteQuery(q.query, {
          entities: this.corpusCtx.entities, maxVariants, includeTokenVariant,
        });
        for (const v of rw.variants) texts.add(v.text);
      } else {
        texts.add(String(q.query));
      }
    }
    let newlyEmbedded = 0;
    for (const text of texts) {
      if (!this._queryVectorCache.has(String(text))) newlyEmbedded += 1;
      await this._queryVector(text);
    }
    this.stats.uniqueQueryTexts = this._queryVectorCache.size;
    this.stats.embeddingPrepMs = Number((performance.now() - t0).toFixed(3));
    this.stats.queryEmbedMsTotal = Number(this.stats.queryEmbedMsTotal.toFixed(3));
    return { uniqueTexts: texts.size, newlyEmbedded, embeddingPrepMs: this.stats.embeddingPrepMs };
  }

  lexicalRanking(query, { target = 'item', topK = 50 } = {}) {
    const key = `${target}\u0000${query}\u0000${topK}`;
    if (this._lexicalCache.has(key)) return this._lexicalCache.get(key);
    const ranking = target === 'chunk'
      ? this.lexicalIndex.rankChunks(query, { topK }).map((r) => ({
        itemId: r.itemId, chunkId: r.chunkId, score: r.score, rawScore: r.rawScore,
        rank: r.rank, ordinal: r.ordinal, features: r.features, source: 'lexical_core',
      }))
      : this.lexicalIndex.rankItems(query, { topK }).map((r) => ({
        itemId: r.itemId, chunkId: r.chunkId, score: r.score, rawScore: r.rawScore,
        rank: r.rank, ordinal: r.ordinal, features: r.features, source: 'lexical_core',
      }));
    this._lexicalCache.set(key, ranking);
    return ranking;
  }

  formalRanking(query, { target = 'item', topK = 10 } = {}) {
    const ranking = target === 'chunk'
      ? this.formal.chunkRanking(query, { topK })
      : this.formal.itemRanking(query, { topK });
    return ranking.map((r) => ({
      itemId: r.itemId, chunkId: r.chunkId, score: r.score, lexicalScore: r.lexicalScore,
      rawScore: r.rawScore, rank: r.rank, components: r.scoreComponents ?? null,
      source: 'formal_CorpusSearch',
    }));
  }

  async denseRanking(query, { target = 'item', topK = 50 } = {}) {
    const key = `${target}\u0000${query}\u0000${topK}`;
    if (this._denseCache.has(key)) return this._denseCache.get(key);
    const qvec = await this._queryVector(query);
    const res = this.denseIndex.query(qvec, { topK, target, dedupeContent: true });
    if (!res.ok) throw new Error(`dense query failed: ${res.error?.code} ${res.error?.message}`);
    const ranking = res.results.map((r) => ({
      itemId: r.itemId, chunkId: r.chunkId, score: r.score, rank: r.rank, source: 'dense_exact',
    }));
    this._denseCache.set(key, ranking);
    return ranking;
  }

  _fusionMethod(variant) {
    if (variant === 'H5') return 'weighted_rrf';
    if (variant === 'H6' || variant === 'H7') {
      const base = this._activeConfig?.baseVariant ?? 'H4';
      if (base === 'H2') return 'union';
      if (base === 'H3') return 'rrf';
      return 'weighted_rrf';
    }
    if (variant === 'H2') return 'union';
    if (variant === 'H3') return 'rrf';
    if (variant === 'H4' || variant === 'H5') return 'weighted_rrf';
    return 'weighted_rrf';
  }

  _needsProtection(variant) {
    if (variant === 'H5') return true;
    if (variant === 'H6' || variant === 'H7') {
      const base = this._activeConfig?.baseVariant ?? 'H4';
      const cfg = this._activeConfig ?? DEFAULT_EXPERIMENT_CONFIG;
      return base === 'H5' || cfg.identifierProtection?.applyToAll === true;
    }
    return false;
  }

  _baseHybridRanking({ lexicalRanking, denseRanking, method, config, target }) {
    const depth = config.candidateK;
    if (method === 'union') {
      const union = candidateUnionRanking({
        lexicalRanking, denseRanking, candidateK: config.candidateK, finalK: null, target,
      });
      return { ranking: union.ranking.slice(0, depth), stats: union.stats };
    }
    if (method === 'rrf') {
      const fused = standardRrf({
        lexicalRanking, denseRanking, rrfK: config.rrfK,
        candidateK: config.candidateK, finalK: depth, target,
      });
      return { ranking: fused.ranking, stats: fused.stats };
    }
    const fused = weightedRrf({
      lexicalRanking, denseRanking,
      lexicalWeight: config.lexicalWeight, denseWeight: config.denseWeight,
      rrfK: config.rrfK, candidateK: config.candidateK, finalK: depth, target,
    });
    return { ranking: fused.ranking, stats: fused.stats };
  }

  async _rankForQuery({ query, target, variant, config, preparedRankings = null, embedText = null }) {
    const text = embedText ?? query;
    const topK = Math.max(config.candidateK, config.finalK, 50);
    if (variant === 'H0-formal') {
      const ranking = this.formalRanking(query, { target, topK: 10 });
      return { ranking: ranking.slice(0, config.finalK), lexicalRanking: null, denseRanking: null, meta: {} };
    }
    if (variant === 'H0-core') {
      const lex = preparedRankings?.lexical ?? this.lexicalRanking(query, { target, topK });
      const ranking = lex.slice(0, config.finalK).map((e) => ({ ...e }));
      return { ranking, lexicalRanking: lex, denseRanking: null, meta: {} };
    }
    if (variant === 'H1') {
      const dense = preparedRankings?.dense ?? await this.denseRanking(query, { target, topK });
      const ranking = dense.slice(0, config.finalK).map((e) => ({ ...e }));
      return { ranking, lexicalRanking: null, denseRanking: dense, meta: {} };
    }
    const lex = preparedRankings?.lexical ?? this.lexicalRanking(query, { target, topK });
    const dense = preparedRankings?.dense ?? await this.denseRanking(text, { target, topK });
    const method = this._fusionMethod(variant);
    const fused = this._baseHybridRanking({ lexicalRanking: lex, denseRanking: dense, method, config, target });
    let ranking = fused.ranking;
    let protection = null;
    if (this._needsProtection(variant)) {
      const textMap = this.corpusCtx.textByIdFor(target);
      protection = applyIdentifierProtection({
        query, fusedRanking: ranking, lexicalRanking: lex, denseRanking: dense,
        candidateTextById: textMap, entities: this.corpusCtx.entities,
        target, finalK: config.finalK, retentionK: config.identifierProtection?.retentionK ?? 1,
      });
      ranking = protection.ranking.slice(0, config.finalK);
    } else {
      ranking = ranking.slice(0, config.finalK);
    }
    const queryIdentifiers = extractKeyIdentifiers(query, { entities: this.corpusCtx.entities });
    const queryType = classifyQueryType(query, queryIdentifiers);
    return {
      ranking,
      lexicalRanking: lex,
      denseRanking: dense,
      meta: {
        fusionMethod: method,
        fusionStats: fused.stats,
        protectionStats: protection?.stats ?? null,
        identifiers: queryIdentifiers,
        queryType,
      },
    };
  }

  async rankVariantQuery({ query, target, variant, configInput, prepared = null }) {
    const config = configInput ?? this._activeConfig ?? DEFAULT_EXPERIMENT_CONFIG;
    this._activeConfig = config;
    if (variant === 'H7') {
      const rw = rewriteQuery(query, {
        entities: this.corpusCtx.entities,
        maxVariants: config.queryRewrite.maxVariants,
        includeTokenVariant: config.queryRewrite.includeTokenVariant,
      });
      const perVariant = [];
      for (const v of rw.variants) {
        const lex = this.lexicalRanking(v.text, { target, topK: Math.max(config.candidateK, 50) });
        const dense = await this.denseRanking(v.text, { target, topK: Math.max(config.candidateK, 50) });
        const method = this._fusionMethod(variant);
        const fused = this._baseHybridRanking({ lexicalRanking: lex, denseRanking: dense, method, config, target });
        perVariant.push({
          name: `q_${v.order}_${v.kind}`,
          text: v.text,
          kind: v.kind,
          weight: v.kind === 'original'
            ? config.queryRewrite.originalWeight
            : config.queryRewrite.variantWeight,
          ranking: fused.ranking,
        });
      }
      const multi = multiQueryRrf({
        rankings: perVariant, rrfK: config.rrfK, candidateK: config.candidateK,
        finalK: Math.max(config.candidateK, config.finalK), target,
      });
      let ranking = multi.ranking;
      // Original query lexical/dense rankings for retention / protection.
      const origLex = this.lexicalRanking(query, { target, topK: Math.max(config.candidateK, 50) });
      const origDense = await this.denseRanking(query, { target, topK: Math.max(config.candidateK, 50) });
      let protection = null;
      if (this._needsProtection(variant)) {
        protection = applyIdentifierProtection({
          query,
          fusedRanking: ranking,
          lexicalRanking: origLex,
          denseRanking: origDense,
          candidateTextById: this.corpusCtx.textByIdFor(target),
          entities: this.corpusCtx.entities,
          target,
          finalK: config.finalK,
          retentionK: config.identifierProtection?.retentionK ?? 1,
        });
        ranking = protection.ranking.slice(0, config.finalK);
      } else {
        ranking = ranking.slice(0, config.finalK);
      }
      const queryIdentifiers = extractKeyIdentifiers(query, { entities: this.corpusCtx.entities });
      return {
        ranking,
        lexicalRanking: origLex,
        denseRanking: origDense,
        meta: {
          fusionMethod: this._fusionMethod(variant),
          multiQuery: {
            variantCount: rw.variants.length,
            variants: rw.variants,
            rewriteStats: {
              originalRetained: rw.originalRetained,
              drift: rw.drift,
              identifiers: rw.identifiers,
            },
            variantStats: perVariant.map((v) => ({ name: v.name, text: v.text, kind: v.kind, weight: v.weight })),
          },
          protectionStats: protection?.stats ?? null,
          identifiers: queryIdentifiers,
          queryType: classifyQueryType(query, queryIdentifiers),
        },
      };
    }
    const prep = prepared ? {
      lexical: prepared.lexical ?? null,
      dense: prepared.dense ?? null,
    } : null;
    const res = await this._rankForQuery({
      query, target, variant, config,
      preparedRankings: prep,
      embedText: query,
    });
    return res;
  }
}

/**
 * Evaluate one variant across a query list. Labels are used only by
 * evaluateRetrieval/summary, never for candidate ranking.
 */
export async function evaluateVariant({
  context, queries, split = 'dev', target = 'item', variant, config: configInput,
  bootstrapGroup = true, bootstrapSamples = DEFAULT_BOOTSTRAP_SAMPLES,
  bootstrapSeed = DEFAULT_BOOTSTRAP_SEED, baselineRanks = null, collectPerQuery = true,
} = {}) {
  const config = normalizeExperimentConfig(configInput ?? DEFAULT_EXPERIMENT_CONFIG);
  context._activeConfig = config;
  if (!VARIANT_IDS.includes(variant)) throw new Error(`unknown variant: ${variant}`);
  const activeQueries = (queries ?? []).filter((q) => split === 'all' || q.split === split);
  const queryPrep = await context.prepareQueryTexts(activeQueries, {
    includeRewrite: variant === 'H7',
    maxVariants: config.queryRewrite.maxVariants,
    includeTokenVariant: config.queryRewrite.includeTokenVariant,
  });
  const rankings = {};
  const timings = {};
  const details = {};
  const predictions = {};
  const protectionAggregate = {
    activeQueries: 0, totalIdentifierQueries: 0, exactPromotedQueries: 0,
    rescuedExactQueries: 0, lexicalRetainedQueries: 0, keyIdentifierRegressions: 0,
    queriesWithExactMatchInTopK: 0, lexicalRetainedQueriesById: [],
  };
  let useExplicitPredictions = variant === 'H6'
    || config.admission?.mode === 'enforce' && config.applyAdmissionPredictions === true;
  for (const q of activeQueries) {
    const t0 = performance.now();
    const ranked = await context.rankVariantQuery({ query: q.query, target, variant, configInput: config });
    const latencyMs = performance.now() - t0;
    rankings[q.id] = ranked.ranking;
    timings[q.id] = latencyMs;
    const identifiers = ranked.meta.identifiers
      ?? extractKeyIdentifiers(q.query, { entities: context.corpusCtx.entities });
    const queryType = ranked.meta.queryType ?? classifyQueryType(q.query, identifiers);
    const candidateText = context.corpusCtx.textByIdFor(target);
    const topId = target === 'chunk'
      ? (ranked.ranking[0]?.chunkId ?? null)
      : (ranked.ranking[0]?.itemId ?? null);
    const topText = topId ? (candidateText.get(topId) ?? '') : '';
    const topIdCoverage = identifiers.length
      ? identifierCoverageForText(topText, identifiers) : null;
    if (identifiers.length) {
      protectionAggregate.totalIdentifierQueries += 1;
      if (topIdCoverage?.coverage === 1) protectionAggregate.queriesWithExactMatchInTopK += 1;
      const pstats = ranked.meta.protectionStats;
      if (pstats?.active) {
        protectionAggregate.activeQueries += 1;
        if (pstats.promotedExactToTop1 > 0) protectionAggregate.exactPromotedQueries += 1;
        if (pstats.rescuedExact > 0) protectionAggregate.rescuedExactQueries += 1;
        if (pstats.lexicalRetained > 0) {
          protectionAggregate.lexicalRetainedQueries += 1;
          protectionAggregate.lexicalRetainedQueriesById.push(q.id);
        }
        protectionAggregate.keyIdentifierRegressions += pstats.keyIdentifierRegressionCount ?? 0;
      }
    }
    let featureResult = null;
    let admissionDecision = null;
    let predictionsForQuery;
    if (variant === 'H6' || config.computeAdmissionFeatures === true || config.admission?.mode === 'enforce') {
      const features = computeAdmissionFeatures({
        query: q.query,
        target,
        ranking: ranked.ranking,
        lexicalRanking: ranked.lexicalRanking ?? [],
        denseRanking: ranked.denseRanking ?? [],
        candidateTextById: candidateText,
        lexicalIndex: context.lexicalIndex,
        corpus: context.corpus,
        entities: context.corpusCtx.entities,
        evalDate: context.evalDate,
      });
      admissionDecision = threeLayerDecision({
        features, policy: config.admission, candidateCount: ranked.ranking.length,
      });
      featureResult = admissionDecision.admissionLayer;
      if (variant === 'H6' || (config.admission?.mode === 'enforce' && config.applyAdmissionPredictions === true)) {
        predictionsForQuery = admissionDecision.admissionLayer.admitted;
        predictions[q.id] = predictionsForQuery;
        useExplicitPredictions = true;
      }
    }
    details[q.id] = {
      id: q.id,
      query: q.query,
      category: q.category,
      language: q.language ?? null,
      group: q.group ?? null,
      answerable: q.answerable,
      relevantItemIds: q.relevantItemIds ?? [],
      relevantChunkIds: q.relevantChunkIds ?? [],
      returnedItemIds: (rankings[q.id] ?? []).map((e) => e.itemId).filter(Boolean),
      returnedChunkIds: (rankings[q.id] ?? []).map((e) => e.chunkId).filter(Boolean),
      latencyMs: Number(latencyMs.toFixed(4)),
      queryType,
      identifiers: identifiers.map((i) => ({ raw: i.raw, kind: i.kind })),
      protection: ranked.meta.protectionStats ? {
        identifierCount: ranked.meta.protectionStats.identifierCount,
        exactMatches: ranked.meta.protectionStats.exactMatches,
        rescuedExact: ranked.meta.protectionStats.rescuedExact,
        baseTop1Exact: ranked.meta.protectionStats.baseTop1Exact,
        finalTop1Exact: ranked.meta.protectionStats.finalTop1Exact,
      } : null,
      multiQuery: ranked.meta.multiQuery ?? null,
      admission: featureResult,
      predictionsForQuery: predictionsForQuery ?? undefined,
    };
  }
  const evaluation = evaluateRetrieval({
    queries: activeQueries,
    rankings,
    target,
    ks: [1, 5, 10],
    split,
    predictions: useExplicitPredictions ? predictions : undefined,
    timings,
  });
  const summary = summarizeEvaluation({ evaluation, queries: activeQueries, rankings, target, split, timings });
  summary.categoriesFromRows = categoryBreakdownFromRows(evaluation.perQuery);
  summary.protection = protectionAggregate;
  // Candidate recall at candidateK (using ranking up to candidateK).
  const candidateRecall = [];
  for (const row of evaluation.perQuery) {
    if (!row.scorable) continue;
    const q = activeQueries.find((x) => x.id === row.id);
    const relIds = target === 'chunk' ? (q?.relevantChunkIds ?? []) : (q?.relevantItemIds ?? []);
    if (!relIds.length) continue;
    const top = normalizeRanking(rankings[row.id] ?? [], target, { limit: config.candidateK }).map((e) => e.id);
    const topSet = new Set(top);
    candidateRecall.push(relIds.every((id) => topSet.has(id)) ? 1 : 0);
  }
  summary.candidateFullRecallAtK = {
    k: config.candidateK,
    value: candidateRecall.length ? candidateRecall.reduce((a, b) => a + b, 0) / candidateRecall.length : null,
    n: candidateRecall.length,
  };
  let bootstrapVsBaseline = null;
  if (baselineRanks) {
    const baselineRows = baselineRanks.perQuery ?? baselineRanks;
    bootstrapVsBaseline = pairedBootstrapRows({
      queries: activeQueries.slice().sort((a, b) => String(a.id).localeCompare(String(b.id))),
      rowsA: evaluation.perQuery,
      rowsB: baselineRows,
      samples: bootstrapSamples,
      seed: bootstrapSeed,
      confidence: 0.95,
    });
  }
  return {
    variant,
    target,
    split,
    config,
    rankings,
    timings,
    details: collectPerQuery ? details : null,
    predictions: useExplicitPredictions ? predictions : null,
    evaluation,
    summary,
    bootstrapVsBaseline,
    queryCount: activeQueries.length,
    queryPrep,
  };
}

export function rankingsToIdMap(rankings, target = 'item') {
  const out = {};
  for (const [qid, ranking] of Object.entries(rankings ?? {})) {
    out[qid] = normalizeRanking(ranking, target).map((e) => e.id);
  }
  return out;
}

export { rewriteStats, countKeyIdentifierRegressions };
