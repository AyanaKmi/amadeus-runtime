// 检索：规范化 → 词项 → BM25（chunk）→ 条目聚合 → 过滤 → 地板 → 排序 → 截断。
//
// 不涉及网络、模型、HTTP；权限只依据服务端传入的 chatKey 与存储中的订阅。
// A 增量提供 state/chunks；本文件只消费。

import { CorpusError, SCOPE_DIMENSIONS, IDENTITY, FRESHNESS } from './schema.js';
import { parseChatKey } from '../../../shared/identity-lexical.js';
import {
  computeCorroboration, passesFloor, floorReasons,
  compositeScore, authorityScore, freshnessScore, DEFAULT_WEIGHTS, validateWeights
} from './metrics.js';
import { getDomain, weightsFor } from './domain.js';
import { getReadModel, getChunkTokenStats, cachedChunkTokenStats } from './read-model.js';
import {
  normalizeQuery, tokenize, tokenizeSearch, analyzeQuery, DEFAULT_SCORING,
  createIdfLookup, rawBm25Score, scoreLexicalRow, termFrequency
} from './query-analysis.js';
import {
  normalizeConfidencePolicy, evaluateEvidenceSufficiency, roundedFeatures
} from './admission.js';
import { buildLexicalCoreFromEvidence } from './lexical-core.js';
import {
  HYBRID_CONFIG, deriveCorpusEntityNames, routeQuery, buildEvidenceDiagnostics,
  runHybridWithProvider, classifyHybridFailure
} from './hybrid.js';
import {
  buildEvidenceAssessment, normalizeEvidenceAssessmentPolicy
} from './evidence-assessment.js';
import {
  RETRIEVAL_DEFAULTS, RETRIEVAL_MODES as RETRIEVAL_MODE_VALUES
} from '../../runtime/config-domains/retrieval-defaults.js';

export { normalizeQuery, tokenize };

const RETRIEVAL_MODES = new Set(RETRIEVAL_MODE_VALUES);
const DEFAULT_RETRIEVAL_MODE = RETRIEVAL_DEFAULTS.mode;

function normalizeRetrievalMode(mode) {
  const value = String(mode ?? DEFAULT_RETRIEVAL_MODE).trim().toLowerCase();
  return RETRIEVAL_MODES.has(value) ? value : DEFAULT_RETRIEVAL_MODE;
}

function normalizeRetrievalOptions(retrieval = {}) {
  const source = retrieval && typeof retrieval === 'object' ? retrieval : {};
  const hybrid = source.hybrid && typeof source.hybrid === 'object' ? source.hybrid : {};
  const idp = hybrid.identifierProtection && typeof hybrid.identifierProtection === 'object'
    ? hybrid.identifierProtection : {};
  return {
    mode: normalizeRetrievalMode(source.mode),
    hybrid: {
      ...HYBRID_CONFIG,
      ...hybrid,
      identifierProtection: { ...HYBRID_CONFIG.identifierProtection, ...idp }
    },
    confidence: source.confidence && typeof source.confidence === 'object' ? source.confidence : null,
    evidencePolicy: source.evidencePolicy && typeof source.evidencePolicy === 'object' ? source.evidencePolicy : null,
    timeoutMs: Number.isFinite(Number(source.timeoutMs)) && Number(source.timeoutMs) > 0 ? Number(source.timeoutMs) : null
  };
}

/** Cheap sync embedding status probe; never spawns a worker or loads a model. */
function readEmbeddingStatus(provider) {
  if (!provider) {
    return {
      available: false, loaded: false, enabled: false, installed: false,
      runtimeAvailable: false, state: null, status: null,
    };
  }
  let status = null;
  try { status = typeof provider.status === 'function' ? provider.status() : null; } catch { status = null; }
  if (!status || typeof status !== 'object') {
    return {
      available: true, loaded: false, enabled: true, installed: true,
      runtimeAvailable: true, state: null, status: null,
    };
  }
  const enabled = status.enabled !== false && status.state !== 'disabled';
  const installed = status.installed !== false;
  const runtimeAvailable = status.runtimeAvailable !== false;
  const loaded = status.modelLoaded === true || status.loaded === true || status.state === 'ready';
  return {
    available: Boolean(status.enabled === true && status.installed === true && runtimeAvailable),
    loaded,
    enabled,
    installed,
    runtimeAvailable,
    state: status.state ?? null,
    status,
  };
}

/**
 * Opt-in deterministic document encoding: keep default H5 behavior unchanged
 * (one provider call with worker default batchSize), but allow callers to force
 * batchSize=1 per document so q8 padding/batch-composition drift disappears
 * (R01/Q02 evidence: scope/batch/order drift becomes exact at batchSize=1).
 */
function providerWithDeterministicBatching(provider) {
  if (!provider || typeof provider.embedDocuments !== 'function') return provider;
  const wrapped = Object.create(provider);
  wrapped.embedDocuments = (texts, opts = {}) => provider.embedDocuments(texts, { ...opts, batchSize: 1 });
  return wrapped;
}

function detectScriptLanguage(text) {
  const value = String(text ?? '');
  let cjk = 0;
  let kana = 0;
  let hangul = 0;
  let latin = 0;
  for (const ch of value) {
    if (/[\u3040-\u30ff]/.test(ch)) kana += 1;
    else if (/[\uac00-\ud7af]/.test(ch)) hangul += 1;
    else if (/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1;
    else if (/[A-Za-z]/.test(ch)) latin += 1;
  }
  const total = cjk + kana + hangul + latin;
  if (!total) return null;
  if (hangul >= Math.max(kana, cjk, latin)) return 'ko';
  if (kana > 0 && kana >= cjk && kana >= latin) return 'ja';
  if (cjk > 0 && cjk >= latin) return 'zh';
  if (latin > 0) return 'en';
  if (kana > 0) return 'ja';
  if (cjk > 0) return 'zh';
  return null;
}

function routingContextForCandidates(candidates, readModel, query) {
  const terms = [...new Set(tokenize(String(query ?? '')).filter(Boolean))];
  const languages = new Map();
  const texts = [];
  let sampled = 0;
  for (const candidate of candidates ?? []) {
    if (sampled >= 30) break;
    const item = candidate?.item;
    if (!item) continue;
    const chunks = readModel?.chunksByItemId?.get?.(item.itemId) ?? [];
    const firstChunk = chunks.length ? (chunks[0].chunk ?? chunks[0]) : null;
    const sample = [
      String(item.title ?? '').slice(0, 400),
      String(item.body ?? '').slice(0, 2000),
      String(firstChunk?.text ?? '').slice(0, 1000),
    ].join(' ').trim();
    if (!sample) continue;
    sampled += 1;
    texts.push(sample);
    const lang = detectScriptLanguage(sample);
    if (lang) languages.set(lang, (languages.get(lang) ?? 0) + 1);
  }
  const corpusLanguages = [...languages.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([lang]) => lang);
  let lexicalCoverage = null;
  if (terms.length > 0 && texts.length > 0) {
    const normalizedCorpus = normalizeQuery(texts.join(' '));
    let matched = 0;
    for (const term of terms) if (normalizedCorpus.includes(term)) matched += 1;
    lexicalCoverage = matched / terms.length;
  }
  return { corpusLanguages, lexicalCoverage };
}

const ALLOWED_FILTERS = new Set([...SCOPE_DIMENSIONS, 'identity', 'freshness']);
const TITLE_STATS_CACHE = new WeakMap(); // readModel -> Map<scoringKey, Map<itemId, stats>>
const tokenizeCanonical = (text) => tokenizeSearch(text, DEFAULT_SCORING);

/**
 * 非默认分词配置使用按引擎隔离的 chunk 统计缓存，避免与共享 read model 中
 * 默认分词配置的统计混用；默认生产配置仍复用 read-model 的有界缓存。
 */
function localChunkTokenStats(engine, readModel, chunk) {
  if (engine._localStatsModel !== readModel) {
    engine._localStatsModel = readModel;
    engine._localStats = new Map();
  }
  return cachedChunkTokenStats(engine._localStats, chunk, engine.tokenize);
}

export { documentVisibleTo } from './access.js';
import { citationLabel } from './citations.js';
import { evidenceContext } from './access.js';

/** Copy snapshot-referenced scope so callers can never mutate the read snapshot. */
function copyScope(scope) {
  return scope && typeof scope === 'object' ? { ...scope } : (scope ?? null);
}

export function validateTopicIds(topicIds) {
  if (!Array.isArray(topicIds) || topicIds.length > 5 ||
    topicIds.some(id => typeof id !== 'string' || !normalizeQuery(id) || id.length > 100)) {
    throw new CorpusError('INVALID_TOPIC_IDS', 'topicIds must contain at most 5 non-empty topic IDs or names', 400);
  }
}

/** 中文重叠二元组、单字；拉丁/数字按词；标点不产生词项。 */
function termWeights(query, topics, scoring = DEFAULT_SCORING) {
  const weights = new Map();
  for (const term of tokenizeSearch(query, scoring)) weights.set(term, 1);
  const normalized = normalizeQuery(query);
  for (const topic of topics) {
    for (const name of [topic.canonicalName, ...(topic.aliases ?? [])]) {
      const norm = normalizeQuery(name);
      if (norm.length < 2 || !normalized.includes(norm)) continue;
      for (const term of tokenizeSearch(name, scoring)) weights.set(term, Math.max(weights.get(term) ?? 0, 0.8));
    }
  }
  return weights;
}

function titleCacheKey(scoring = DEFAULT_SCORING) {
  return `${scoring.identifierTerms ? 1 : 0}:${scoring.cjkUnigrams ? 1 : 0}`;
}

function titleStatsFor(readModel, candidate, scoring, tokenizeFn) {
  let byScoring = TITLE_STATS_CACHE.get(readModel);
  if (!byScoring) {
    byScoring = new Map();
    TITLE_STATS_CACHE.set(readModel, byScoring);
  }
  const scoringKey = titleCacheKey(scoring);
  let byItem = byScoring.get(scoringKey);
  if (!byItem) {
    byItem = new Map();
    byScoring.set(scoringKey, byItem);
  }
  const cached = byItem.get(candidate.item.itemId);
  if (cached) return cached;
  const titleText = `${candidate.item.title ?? ''} ${candidate.doc.title ?? ''}`.trim();
  const terms = tokenizeFn(titleText);
  const stats = { text: titleText, normalized: normalizeQuery(titleText), length: terms.length, tf: termFrequency(terms) };
  byItem.set(candidate.item.itemId, stats);
  return stats;
}

function snippetOf(text, max = 400) {
  const source = String(text ?? '');
  if (source.length <= max) return source;
  const cut = source.slice(0, max);
  const at = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('.'));
  return at > max * 0.5 ? cut.slice(0, at + 1) : cut;
}

/** 条目内最高分 chunk；并列为 ordinal 最小。同时计算证据置信度所需特征。 */
function aggregateItems(chunkRows, queryWeights, options = {}) {
  const {
    k1 = DEFAULT_SCORING.k1, b = DEFAULT_SCORING.b, scoring = DEFAULT_SCORING,
    queryAnalysis = null, candidateById = null, readModel = null, tokenizeFn = tokenize
  } = options;
  const N = chunkRows.length;
  if (!N) return new Map();
  const df = new Map();
  for (const row of chunkRows) for (const term of row.uniqueTerms) df.set(term, (df.get(term) ?? 0) + 1);
  const avgdl = chunkRows.reduce((sum, row) => sum + row.length, 0) / N;
  const idfOf = createIdfLookup(N, df);
  const queryTerms = queryAnalysis?.queryTerms ?? [...queryWeights.keys()];
  const latinTerms = queryAnalysis?.latinTerms ?? [];
  const totalIdf = queryTerms.reduce((sum, term) => sum + idfOf(term), 0);
  const totalLatinIdf = latinTerms.reduce((sum, term) => sum + idfOf(term), 0);
  const totals = { totalIdf, totalLatinIdf, latinSet: new Set(latinTerms), latinTerms };
  const titleByItem = new Map();
  const titleFor = (itemId) => {
    if (titleByItem.has(itemId)) return titleByItem.get(itemId);
    const candidate = candidateById?.get(itemId);
    const stats = candidate && readModel
      ? titleStatsFor(readModel, candidate, scoring, tokenizeFn)
      : { text: '', normalized: '', length: 0, tf: new Map() };
    titleByItem.set(itemId, stats);
    return stats;
  };
  const best = new Map(); // itemId -> {score, rawScore, chunk, features}
  for (const row of chunkRows) {
    const rawScore = rawBm25Score(row, queryWeights, { k1, b, avgdl, idfOf });
    if (rawScore <= 0) continue;
    const scored = scoreLexicalRow({
      row, queryWeights, queryAnalysis, totals, scoring, k1, b, avgdl, idfOf,
      titleStats: titleFor(row.itemId), rawScore,
    });
    const entry = {
      score: scored.score, rawScore: scored.rawScore, chunk: row.chunk, features: scored.features,
    };
    const previous = best.get(row.itemId);
    if (!previous || entry.score > previous.score
      || (entry.score === previous.score && row.chunk.ordinal < previous.chunk.ordinal)) {
      best.set(row.itemId, entry);
    }
  }
  return best;
}

function comparePublishedDesc(a, b) {
  const pa = Date.parse(a ?? '');
  const pb = Date.parse(b ?? '');
  const va = Number.isFinite(pa);
  const vb = Number.isFinite(pb);
  if (va && vb) return pb - pa;
  if (va) return -1;
  if (vb) return 1;
  return 0;
}

/**
 * 领域路由：按领域关键词、主题名/别名、过滤键打分。
 * 只有最高分 ≥5 且明显高于第二名（1.5 倍）时才收窄，避免“知道一点就乱筛”。
 */
export function routeTopics(query, topics, filters = {}) {
  const normalized = normalizeQuery(query);
  const scored = topics.map((topic) => {
    const domain = getDomain(topic.category);
    let score = 0;
    for (const keyword of domain.keywords ?? []) {
      const norm = normalizeQuery(keyword);
      if (norm && normalized.includes(norm)) score += 3;
    }
    for (const name of [topic.canonicalName, ...(topic.aliases ?? [])]) {
      const norm = normalizeQuery(name);
      if (!norm) continue;
      if (normalized.includes(norm)) {
        score += 4;
        continue;
      }
      let overlap = 0;
      for (const term of tokenize(name)) {
        if (term.length > 1 && normalized.includes(term)) overlap += 1;
      }
      score += Math.min(2, overlap * 0.5);
    }
    for (const [dim, value] of Object.entries(filters ?? {})) {
      if (!domain.dimensions.includes(dim)) continue;
      score += 1;
      if (value && topic.dimensions?.[dim] && String(topic.dimensions[dim]) === String(value)) score += 2;
    }
    return { topic, score };
  });
  const byDomain = new Map();
  for (const entry of scored) {
    byDomain.set(entry.topic.category, Math.max(byDomain.get(entry.topic.category) ?? 0, entry.score));
  }
  const ranked = [...byDomain.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked[0];
  const second = ranked[1]?.[1] ?? 0;
  const scores = Object.fromEntries(ranked);
  if (!top || top[1] < 5) return { narrowed: false, domains: [], scores };
  if (second > 0 && top[1] < second * 1.5) return { narrowed: false, domains: [], scores };
  return { narrowed: true, domains: [top[0]], scores };
}

export class CorpusSearch {
  constructor({
    store, clock = () => Date.now(), weights, routing = true, isDocumentAllowed = () => true,
    scoring = {}, confidence = {}, retrieval = null, embeddingProvider = null, vectorIndex = null,
    evidencePolicy = null, assessmentPolicy = null
  } = {}) {
    if (!store) throw new Error('CorpusSearch requires store');
    const check = validateWeights(weights ?? DEFAULT_WEIGHTS);
    if (!check.ok) throw new Error(`invalid corpus weights: ${check.errors.join(', ')}`);
    const mergedScoring = { ...DEFAULT_SCORING, ...(scoring && typeof scoring === 'object' ? scoring : {}) };
    if (!Number.isFinite(mergedScoring.k1) || mergedScoring.k1 <= 0
      || !Number.isFinite(mergedScoring.b) || mergedScoring.b < 0 || mergedScoring.b > 1) {
      throw new Error('invalid corpus scoring: k1 must be > 0 and b must be within [0,1]');
    }
    for (const key of ['coverageWeight', 'titleWeight', 'identifierWeight']) {
      const value = Number(mergedScoring[key]);
      if (!Number.isFinite(value) || value < 0) throw new Error(`invalid corpus scoring: ${key} must be >= 0`);
      mergedScoring[key] = value;
    }
    this.store = store;
    this.isDocumentAllowed = isDocumentAllowed;
    this.clock = clock;
    this.weights = weights ? { ...weights } : null;
    this.routing = routing !== false;
    this.scoring = mergedScoring;
    this.confidence = normalizeConfidencePolicy(confidence);
    this.tokenize = (value) => tokenizeSearch(value, this.scoring);
    this._localStatsModel = null;
    this._localStats = new Map();
    this.retrieval = normalizeRetrievalOptions(retrieval);
    this.embeddingProvider = embeddingProvider;
    this.vectorIndex = vectorIndex;
    this.evidencePolicy = evidencePolicy && typeof evidencePolicy === 'object'
      ? evidencePolicy
      : (assessmentPolicy && typeof assessmentPolicy === 'object' ? assessmentPolicy : null);
  }

  /**
   * Lexical mode stays synchronous (existing contract). Hybrid/auto returns a
   * Promise because query embedding and derived-index reads are asynchronous.
   * @returns {{ok:true, results:Array, insufficient?:{reason,detail?}, outcome?:string}|Promise<object>}
   */
  search(options = {}) {
    const retrieval = this.#retrievalFor(options);
    const mode = normalizeRetrievalMode(options.mode ?? retrieval.mode);
    if (mode === 'lexical') {
      const result = this.#search(options);
      const requested = normalizeRetrievalMode(options.mode ?? retrieval.mode);
      const provider = options?.embeddingProvider ?? this.embeddingProvider;
      if (!result.retrieval) {
        result.retrieval = this.#lexicalMetadata(requested, {}, provider);
      } else if (result.retrieval.requestedMode !== requested) {
        result.retrieval = { ...result.retrieval, requestedMode: requested };
      }
      if (result.retrieval.effectiveMode === 'lexical' && result.retrieval.routingReason == null) {
        result.retrieval = {
          ...result.retrieval,
          routingReason: result.retrieval.fallbackReason ? 'domain_routing_fallback' : 'explicit_lexical',
        };
      }
      return this.#attachEvidenceAssessment(result, options, retrieval);
    }
    const pending = this.#searchHybrid(options, mode, retrieval);
    if (pending && typeof pending.then === 'function') {
      return pending.then((result) => this.#attachEvidenceAssessment(result, options, retrieval));
    }
    return this.#attachEvidenceAssessment(pending, options, retrieval);
  }

  debug(options = {}) {
    const diagnostics = { passes: [] };
    const result = this.#search(options, true, diagnostics);
    const retrieval = this.#retrievalFor(options);
    this.#attachEvidenceAssessment(result, options, retrieval);
    diagnostics.evidenceAssessment = result.evidenceAssessment;
    return { result, diagnostics };
  }

  #retrievalFor(options = {}) {
    if (!options?.retrieval) return this.retrieval;
    return normalizeRetrievalOptions({
      ...this.retrieval,
      ...options.retrieval,
      hybrid: { ...this.retrieval.hybrid, ...(options.retrieval.hybrid ?? {}) }
    });
  }

  #resolveEvidencePolicy(options = {}, retrieval = null) {
    const raw = options?.evidencePolicy ?? options?.assessmentPolicy
      ?? retrieval?.evidencePolicy ?? this.evidencePolicy ?? null;
    return normalizeEvidenceAssessmentPolicy(raw ?? {});
  }

  #attachEvidenceAssessment(result, options = {}, retrieval = null) {
    if (!result || typeof result !== 'object') return result;
    const policy = this.#resolveEvidencePolicy(options, retrieval);
    const now = this.clock();
    const evalDate = new Date(now).toISOString().slice(0, 10);
    const assessment = buildEvidenceAssessment({
      query: String(options?.query ?? ''),
      results: result.results ?? [],
      evidence: result.evidence ?? null,
      confidence: result.confidence ?? null,
      retrieval: result.retrieval ?? this.#lexicalMetadata(
        normalizeRetrievalMode(options?.mode ?? retrieval?.mode),
        {},
        options?.embeddingProvider ?? this.embeddingProvider,
      ),
      insufficient: result.insufficient ?? null,
      policy,
      nowMs: now,
      evalDate,
    });
    result.evidenceAssessment = assessment;
    if (result.evidence && typeof result.evidence === 'object') {
      result.evidence.assessment = assessment;
    }
    return result;
  }

  #prepare(options = {}, allowRouting = true, diagnostics, shared = null) {
    const { chatKey, query, topicIds = [], filters = {}, topK = 3, readSet = null, chatDerivedPaused = false } = options;
    const text = String(query ?? '').trim();
    if (!text || !normalizeQuery(text)) throw new CorpusError('INVALID_ARGUMENT', '检索问题不能为空', 400);
    if (!Number.isInteger(topK) || topK < 1 || topK > 10) throw new CorpusError('INVALID_ARGUMENT', 'topK must be 1..10', 400);
    validateTopicIds(topicIds);
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new CorpusError('INVALID_ARGUMENT', 'filters must be an object', 400);
    for (const key of Object.keys(filters)) {
      if (!ALLOWED_FILTERS.has(key)) throw new CorpusError('INVALID_ARGUMENT', `unknown filter: ${key}`, 400);
      const value = filters[key];
      if (key === 'identity' ? !IDENTITY.includes(value) : key === 'freshness' ? !FRESHNESS.includes(value)
        : typeof value !== 'string' || !value.trim() || value.length > 64) {
        throw new CorpusError('INVALID_ARGUMENT', `invalid filter: ${key}`, 400);
      }
    }

    // One read-only snapshot/read model per generation; routing fallback reuses it.
    const context = shared ?? { readModel: getReadModel(this.store) };
    const { readModel } = context;
    const state = readModel.snapshot;
    const subscribed = new Set(state.subscriptions
      .filter(s => s.chatKey === chatKey && s.status === 'active').map(s => s.topicId));
    const available = state.topics.filter(t => subscribed.has(t.topicId) && t.status === 'active'
      && !this.store.isWithdrawn('topic', t.topicId));
    if (!available.length) return { earlyResult: { ok: true, results: [], insufficient: { reason: 'no_subscription' } } };
    const requested = topicIds.map(value => {
      const id = value.trim();
      if (available.some(topic => topic.topicId === id)) return id;
      const matches = available.filter(topic => [topic.canonicalName, ...(topic.aliases ?? [])]
        .some(name => normalizeQuery(name) === normalizeQuery(id)));
      if (matches.length === 1) return matches[0].topicId;
      throw new CorpusError('INVALID_TOPIC_IDS', 'unknown or ambiguous topic; use an ID from corpus_topics', 400);
    });
    const topics = requested.length ? available.filter(t => requested.includes(t.topicId)) : available;

    // 领域路由：先按关键词/主题名/过滤键判断领域，只有明显胜出才收窄；收窄后无结果则回退全量。
    const routing = this.routing && allowRouting ? routeTopics(text, topics, filters) : { narrowed: false, domains: [], scores: {} };
    const docById = readModel.docById;
    const topicById = readModel.topicById;
    const isWithdrawn = (kind, id) => this.store.isWithdrawn(kind, id);
    const now = this.clock();

    const pass = diagnostics ? { routing, counts: {}, items: [] } : undefined;
    if (pass) diagnostics.passes.push(pass);
    const evidence = evidenceContext(state, { chatKey, topicIds: topics.map(t => t.topicId), filters, now, isWithdrawn, isDocumentAllowed: this.isDocumentAllowed, readSet, chatDerivedPaused, diagnostics: pass, readModel });
    const collectCandidates = (scopeTopics) => {
      const ids = new Set(scopeTopics.map((t) => t.topicId));
      return evidence.candidates.filter((c) => ids.has(c.doc.topicId));
    };
    let candidates = collectCandidates(routing.narrowed
      ? topics.filter((t) => routing.domains.includes(t.category))
      : topics);
    if (!candidates.length && routing.narrowed) {
      routing.fallback = true;
      routing.narrowed = false;
      candidates = collectCandidates(topics);
    }
    const routingSummary = {
      domains: routing.domains, narrowed: routing.narrowed,
      fallback: Boolean(routing.fallback), scores: routing.scores,
      topicIds: [...new Set(requested)]
    };
    if (!candidates.length) {
      return { earlyResult: { ok: true, results: [], insufficient: { reason: 'no_match' }, routing: routingSummary } };
    }
    return {
      text, topK, chatKey, query, topicIds, filters, readSet, chatDerivedPaused,
      context, readModel, state, topics, requested, routing, routingSummary,
      evidence, candidates, pass, now, isWithdrawn, docById, topicById
    };
  }

  #search(options = {}, allowRouting = true, diagnostics, shared = null, hybridPlan = null) {
    const prepared = this.#prepare(options, allowRouting, diagnostics, shared);
    if (prepared.earlyResult) return prepared.earlyResult;
    const {
      text, topK, chatKey, query, topicIds, filters, readSet, chatDerivedPaused,
      context, readModel, state, topics, requested, routing, routingSummary,
      evidence, candidates, pass, now, isWithdrawn, docById, topicById
    } = prepared;
    const fallback = () => {
      const result = this.#search({ chatKey, query, topicIds, filters, topK, readSet, chatDerivedPaused }, false, diagnostics, context, null);
      result.routing = { ...routingSummary, narrowed: false, fallback: true };
      const requestedMode = normalizeRetrievalMode(options.mode ?? options.retrieval?.mode ?? this.retrieval.mode);
      result.retrieval = this.#lexicalMetadata(requestedMode, {
        fallbackReason: 'domain-routing-fallback',
        routingReason: 'domain_routing_fallback',
        degraded: true,
      }, options.embeddingProvider ?? this.embeddingProvider);
      return result;
    };

    const candidateIds = new Set(candidates.map((c) => c.item.itemId));
    if (pass && routing.narrowed) for (const candidate of evidence.candidates) {
      if (candidateIds.has(candidate.item.itemId)) continue;
      pass.counts.domain_routing = (pass.counts.domain_routing ?? 0) + 1;
      pass.items.push({ itemId: candidate.item.itemId, title: candidate.item.title, revision: candidate.item.revision, reason: 'domain_routing' });
    }
    // Collect only candidate items' chunks from the active projection, then
    // restore original state.chunks order so BM25 floating sums stay identical.
    const candidateChunks = [];
    for (const itemId of candidateIds) {
      const list = readModel.chunksByItemId.get(itemId);
      if (!list) continue;
      for (const entry of list) candidateChunks.push(entry);
    }
    if (candidateIds.size > 1 && candidateChunks.length > 1) {
      candidateChunks.sort((a, b) => a.order - b.order);
    }
    const chunkRows = [];
    const canonicalTokenizer = this.scoring.identifierTerms === DEFAULT_SCORING.identifierTerms
      && this.scoring.cjkUnigrams === DEFAULT_SCORING.cjkUnigrams;
    for (const { chunk } of candidateChunks) {
      const stats = canonicalTokenizer
        ? getChunkTokenStats(readModel, chunk, tokenizeCanonical)
        : localChunkTokenStats(this, readModel, chunk);
      if (!stats.length) continue;
      chunkRows.push({ itemId: chunk.itemId, chunk, length: stats.length, uniqueTerms: stats.uniqueTerms, tf: stats.tf });
    }
    const queryAnalysis = analyzeQuery(text, this.scoring);
    const weights = termWeights(text, topics, this.scoring);
    const candidateById = new Map(candidates.map((candidate) => [candidate.item.itemId, candidate]));
    const best = aggregateItems(chunkRows, weights, {
      k1: this.scoring.k1,
      b: this.scoring.b,
      scoring: this.scoring,
      queryAnalysis,
      candidateById,
      readModel,
      tokenizeFn: this.tokenize
    });
    const maxScore = hybridPlan
      ? (hybridPlan.maxScore ?? 0)
      : [...best.values()].reduce((max, entry) => Math.max(max, entry.score), 0);
    const zeroFeatures = {
      evidenceCoverage: 0, chunkCoverage: 0, titleCoverage: 0,
      queryTermCount: queryAnalysis.queryTerms?.length ?? 0, matchedTermCount: 0,
      identifierCount: queryAnalysis.identifiers?.length ?? 0, identifierCoverage: 0,
      latinTermCount: queryAnalysis.latinTerms?.length ?? 0, latinCoverage: 0,
      phraseMatched: false, rawBm25Normalized: 0,
      identifiers: queryAnalysis.identifiers ?? []
    };
    const rows = candidates
      .map((candidate) => {
        const itemId = candidate.item.itemId;
        const planned = hybridPlan?.entryByItemId?.get(itemId) ?? null;
        if (hybridPlan && !planned) return null;
        let hit = best.get(itemId) ?? null;
        if (!hit && hybridPlan && planned) {
          hit = {
            score: Number(planned.lexicalScore) || 0,
            rawScore: Number(planned.rawScore) || 0,
            chunk: planned.chunk,
            features: hybridPlan.lexicalFeaturesByItemId?.get(itemId) ?? zeroFeatures
          };
        }
        if (!hit) {
          if (pass) { pass.counts.no_lexical_hit = (pass.counts.no_lexical_hit ?? 0) + 1;
            pass.items.push({ itemId, title: candidate.item.title, revision: candidate.item.revision, reason: 'no_lexical_hit' }); }
          return null;
        }
        const rankScore = hybridPlan ? Number(planned?.score) || 0 : hit.score;
        const rankRelevance = hybridPlan
          ? (maxScore > 0 ? rankScore / maxScore : 0)
          : (maxScore > 0 ? hit.score / maxScore : 0);
        const corroboration = computeCorroboration(candidate.item, { items: evidence.claimItems.get(candidate.item.claimKey) ?? [], docById, isWithdrawn });
        // 用户自己的私聊资料：本人可见即允许读取/检索，但标记 user_note，不冒充公共证据。
        const ownerChat = candidate.doc.visibility === 'private' ? parseChatKey(chatKey) : null;
        const ownerPrivate = candidate.doc.visibility === 'private'
          && Boolean(candidate.doc.ownerUserId)
          && Boolean(ownerChat?.ok && ownerChat.kind === 'private' && ownerChat.shape === 'qq'
            && ownerChat.externalId === String(candidate.doc.ownerUserId));
        const floor = ownerPrivate || passesFloor({
          authority: candidate.doc.authority,
          corroboration: corroboration.value,
          independent: corroboration.independent,
          identity: candidate.item.identity
        });
        if (pass) pass.items.push({ itemId: candidate.item.itemId, title: candidate.item.title, revision: candidate.item.revision,
          reason: floor ? 'passed' : 'below_floor', freshness: candidate.validity.freshness, scopeMatch: candidate.scope.match,
          relevance: rankRelevance, authority: candidate.doc.authority,
          floor: { passed: floor, userNote: ownerPrivate, corroboration: corroboration.value, independent: corroboration.independent,
            reasons: floor ? [] : floorReasons({ authority: candidate.doc.authority, corroboration: corroboration.value, independent: corroboration.independent, identity: candidate.item.identity }) } });
        return {
          ...candidate,
          chunk: hit.chunk,
          evidence: hit.features,
          rawScore: hit.rawScore,
          lexicalScore: hit.score,
          rankScore: rankScore,
          rank: planned?.rank ?? null,
          relevance: rankRelevance,
          corroboration,
          floor,
          ownerPrivate,
          reasons: floorReasons({
            authority: candidate.doc.authority,
            corroboration: corroboration.value,
            independent: corroboration.independent,
            identity: candidate.item.identity
          })
        };
      })
      .filter(Boolean);
    if (!rows.length && routing.narrowed) return fallback();
    if (!rows.length) return { ok: true, results: [], insufficient: { reason: 'no_match' }, routing: routingSummary };

    const admissible = rows.filter((row) => row.floor);
    if (pass) pass.counts.below_floor = rows.length - admissible.length;
    if (!admissible.length && routing.narrowed) return fallback();
    if (!admissible.length) {
      const allStale = rows.every((row) => row.validity.freshness === 'stale');
      const countsByReason = {};
      for (const row of rows) for (const reason of row.reasons) countsByReason[reason] = (countsByReason[reason] ?? 0) + 1;
      return { ok: true, results: [], insufficient: { reason: allStale ? 'all_stale' : 'all_below_floor', detail: { countsByReason } }, routing: routingSummary };
    }

    const admissibleIds = new Set(admissible.map((row) => row.item.itemId));
    const policy = this.confidence;
    let confidenceResult = null;
    if (policy.mode !== 'off' || pass) {
      const ordered = hybridPlan
        ? admissible.slice().sort((a, b) => ((a.rank ?? Number.POSITIVE_INFINITY) - (b.rank ?? Number.POSITIVE_INFINITY))
          || (b.rankScore - a.rankScore) || a.item.itemId.localeCompare(b.item.itemId))
        : admissible.slice().sort((a, b) => (b.lexicalScore - a.lexicalScore)
          || a.chunk.ordinal - b.chunk.ordinal
          || a.item.itemId.localeCompare(b.item.itemId));
      const primary = ordered[0];
      const topScore = hybridPlan ? primary.rankScore : primary.lexicalScore;
      const secondScore = hybridPlan ? (ordered[1]?.rankScore ?? 0) : (ordered[1]?.lexicalScore ?? 0);
      const thirdScore = hybridPlan ? (ordered[2]?.rankScore ?? 0) : (ordered[2]?.lexicalScore ?? 0);
      const top3Sum = topScore + secondScore + thirdScore;
      const distribution = {
        topRatio: topScore > 0 ? 1 : 0,
        secondRatio: topScore > 0 ? secondScore / topScore : 0,
        margin: topScore > 0 ? (topScore - secondScore) / topScore : 0,
        dominance: top3Sum > 0 ? topScore / top3Sum : 0
      };
      const features = { ...primary.evidence, distribution };
      const sufficiency = evaluateEvidenceSufficiency(features, policy);
      confidenceResult = {
        mode: policy.mode,
        sufficient: sufficiency.sufficient,
        empiricalScore: sufficiency.empiricalScore,
        reasons: sufficiency.reasons,
        features: sufficiency.features
      };
      if (pass) pass.confidence = confidenceResult;
    }
    if (confidenceResult && policy.mode === 'enforce' && !confidenceResult.sufficient) {
      return {
        ok: true,
        results: [],
        insufficient: {
          reason: 'insufficient_evidence',
          detail: {
            ...confidenceResult.features,
            empiricalScore: confidenceResult.empiricalScore,
            reasons: confidenceResult.reasons,
            candidateCount: admissible.length
          }
        },
        routing: routingSummary,
        confidence: confidenceResult
      };
    }
    const results = admissible.map((row) => {
      const warnings = [];
      if (row.ownerPrivate) warnings.push('user_note');
      if (row.validity.freshness === 'stale') warnings.push('stale');
      if (row.validity.notYetEffective) warnings.push('not_yet_effective');
      if (row.revision.extraction === 'low') warnings.push('low_extraction');
      let display = row.corroboration.value;
      let conflicts = [];
      if (display === 'conflict') {
        conflicts = row.corroboration.conflicts;
        const hasAdmissibleCounterpart = conflicts.some((id) => admissibleIds.has(id));
        if (!hasAdmissibleCounterpart) {
          warnings.push('conflict_counterpart_below_floor');
          if (row.corroboration.independent < 2) display = 'single';
        }
      }
      return {
        itemId: row.item.itemId,
        revision: row.item.revision,
        cite: `[${row.item.itemId}@${row.item.revision}]`,
        importedAt: row.revision.importedAt,
        displayCitation: citationLabel({ title: row.doc.title, org: row.doc.org, importedAt: row.revision.importedAt }),
        snippet: snippetOf(row.chunk.text),
        source: { docId: row.doc.docId, topicId: row.doc.topicId, sourceType: row.doc.sourceType,
          visibility: row.doc.visibility, title: row.doc.title, org: row.doc.org, authority: row.doc.authority, url: row.doc.url ?? null },
        locator: { chunkId: row.chunk.chunkId, charStart: row.chunk.charStart, charEnd: row.chunk.charEnd,
          snippetTruncated: row.chunk.text.length > 400 },
        identity: row.item.identity,
        publishedAt: row.item.publishedAt ?? null,
        effectiveFrom: row.item.effectiveFrom ?? null,
        effectiveUntil: row.item.effectiveUntil ?? null,
        asOf: row.validity.asOf,
        scope: copyScope(row.item.scope),
        scopeMatch: row.scope.match,
        freshness: row.validity.freshness,
        notYetEffective: row.validity.notYetEffective,
        expired: row.validity.expired,
        corroboration: display,
        conflicts: conflicts.slice(),
        extraction: row.revision.extraction,
        admissible: true,
        warnings,
        synthetic: Boolean(topicById.get(row.doc.topicId)?.synthetic),
        score: compositeScore({
          relevance: row.relevance,
          authority: row.doc.authority,
          freshness: row.validity.freshness,
          scope: row.scope.match
        }, this.weights ?? weightsFor(topicById.get(row.doc.topicId)?.category ?? 'other')),
        components: {
          relevance: Math.round(row.relevance * 10000) / 10000,
          authority: authorityScore(row.doc.authority),
          freshness: freshnessScore(row.validity.freshness),
          scope: { exact: 1, partial: 0.5, unknown: 0.3 }[row.scope.match] ?? 0.3
        }
      };
    });

    if (hybridPlan) {
      const rankById = new Map(admissible.map((row) => [row.item.itemId, row.rank ?? Number.POSITIVE_INFINITY]));
      results.sort((a, b) => ((rankById.get(a.itemId) ?? Number.POSITIVE_INFINITY)
        - (rankById.get(b.itemId) ?? Number.POSITIVE_INFINITY))
        || (b.score - a.score)
        || (b.components.freshness - a.components.freshness)
        || (b.components.authority - a.components.authority)
        || comparePublishedDesc(a.publishedAt, b.publishedAt)
        || a.itemId.localeCompare(b.itemId));
    } else {
      results.sort((a, b) => (b.score - a.score)
        || (b.components.freshness - a.components.freshness)
        || (b.components.authority - a.components.authority)
        || comparePublishedDesc(a.publishedAt, b.publishedAt)
        || a.itemId.localeCompare(b.itemId));
    }

    const sliced = results.slice(0, topK);
    if (pass) {
      const selected = new Set(sliced.map((r) => r.itemId));
      for (const item of pass.items) if (item.reason === 'passed') item.reason = selected.has(item.itemId) ? 'returned' : 'top_k';
      pass.counts.returned = sliced.length;
      pass.counts.below_floor = rows.filter((r) => !r.floor).length;
    }
    const outcome = sliced.every((r) => r.freshness === 'stale') ? 'stale_only' : 'ok';
    const response = { ok: true, results: sliced, outcome, routing: routingSummary };
    if (confidenceResult && policy.mode !== 'off') response.confidence = confidenceResult;
    if (hybridPlan?.retrieval) response.retrieval = hybridPlan.retrieval;
    else if (!hybridPlan) {
      const requestedMode = normalizeRetrievalMode(options.mode ?? options.retrieval?.mode ?? this.retrieval.mode);
      response.retrieval = this.#lexicalMetadata(requestedMode, {}, options.embeddingProvider ?? this.embeddingProvider);
    }
    if (hybridPlan?.evidence) response.evidence = hybridPlan.evidence;
    if (!response.evidence) {
      const selectedIds = new Set(sliced.map((card) => card.itemId));
      const textById = new Map();
      for (const row of admissible) {
        if (!selectedIds.has(row.item.itemId)) continue;
        const chunks = (readModel.chunksByItemId.get(row.item.itemId) ?? [])
          .map((entry) => entry.chunk ?? entry)
          .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
          .map((chunk) => chunk.text ?? '');
        textById.set(row.item.itemId, [row.item.title ?? '', row.item.body ?? '', ...chunks].join('\n'));
      }
      response.evidence = buildEvidenceDiagnostics({
        query: text,
        results: sliced,
        candidateTextById: textById,
        confidence: confidenceResult ?? this.confidence,
        retrieval: response.retrieval ?? this.#lexicalMetadata(this.retrieval.mode),
        evalDate: new Date(now).toISOString().slice(0, 10)
      });
    }
    return response;
  }

  #lexicalMetadata(requestedMode, extra = {}, provider = this.embeddingProvider) {
    const status = readEmbeddingStatus(provider);
    const routing = extra.routing ?? null;
    const routingReason = extra.routingReason
      ?? routing?.reasonCodes?.[0]
      ?? routing?.reasons?.[0]
      ?? (requestedMode === 'auto'
        ? (routing?.suggestion ?? 'auto_lexical')
        : requestedMode === 'hybrid' ? 'explicit_hybrid_fallback' : 'explicit_lexical');
    const metadata = {
      requestedMode,
      effectiveMode: 'lexical',
      routingReason,
      embeddingLoaded: extra.embeddingLoaded ?? status.loaded,
      embeddingTriggered: extra.embeddingTriggered === true,
      fallbackReason: null,
      embeddingAvailable: extra.embeddingAvailable ?? status.available,
      indexGeneration: null,
      modelFingerprint: null,
      ...extra,
    };
    metadata.routingReason = routingReason;
    return metadata;
  }

  #entitiesForCandidates(candidates) {
    const items = [];
    const docMap = new Map();
    for (const candidate of candidates ?? []) {
      const item = candidate?.item;
      const doc = candidate?.doc;
      if (!item) continue;
      items.push({ itemId: item.itemId, docId: item.docId, title: item.title });
      if (doc?.docId && !docMap.has(doc.docId)) docMap.set(doc.docId, { docId: doc.docId, title: doc.title });
    }
    return deriveCorpusEntityNames({ items, docs: [...docMap.values()] });
  }

  async #searchHybrid(options, requestedMode, retrievalConfig = this.retrieval) {
    const signal = options?.signal ?? null;
    const prepared = this.#prepare(options, true, undefined, null);
    const provider = options?.embeddingProvider ?? this.embeddingProvider;
    const vectorIndex = options?.vectorIndex ?? this.vectorIndex;
    const providerInfo = readEmbeddingStatus(provider);
    if (prepared.earlyResult) {
      return {
        ...prepared.earlyResult,
        retrieval: this.#lexicalMetadata(requestedMode, {
          routingReason: prepared.earlyResult.insufficient?.reason ?? 'early_empty',
          embeddingLoaded: providerInfo.loaded,
          embeddingTriggered: false,
          embeddingAvailable: providerInfo.available,
        }, provider)
      };
    }
    const text = prepared.text;
    const entities = this.#entitiesForCandidates(prepared.candidates);
    const hybridConfig = {
      ...retrievalConfig.hybrid,
      ...(options?.hybrid && typeof options.hybrid === 'object' ? options.hybrid : {})
    };

    const cancellationError = (code = 'CANCELLED', message = 'retrieval cancelled') => {
      const error = new Error(message);
      error.name = code === 'STOPPED' ? 'StopError' : 'AbortError';
      error.code = code;
      error.cancelled = true;
      return error;
    };

    const routingContext = requestedMode === 'auto'
      ? routingContextForCandidates(prepared.candidates, prepared.readModel, text)
      : null;
    const route = requestedMode === 'auto'
      ? routeQuery(text, {
        entities,
        corpusLanguages: routingContext.corpusLanguages,
        lexicalCoverage: routingContext.lexicalCoverage,
      })
      : null;
    const routeReason = route
      ? (route.reasons?.[0] ?? route.suggestion ?? 'auto')
      : null;

    if (signal?.aborted) throw cancellationError('CANCELLED', 'retrieval cancelled');

    if (requestedMode === 'auto' && route?.suggestion === 'preferLexical') {
      const result = this.#search(options);
      result.retrieval = this.#lexicalMetadata('auto', {
        routingReason: routeReason,
        embeddingLoaded: providerInfo.loaded,
        embeddingTriggered: false,
        embeddingAvailable: providerInfo.available,
        routing: {
          ...route,
          applied: true,
          effectiveMode: 'lexical',
          routeContext: {
            corpusLanguages: routingContext.corpusLanguages,
            lexicalCoverage: routingContext.lexicalCoverage,
          },
        },
      }, provider);
      result.evidence = buildEvidenceDiagnostics({
        query: text,
        results: result.results ?? [],
        candidateTextById: null,
        entities,
        retrieval: result.retrieval,
        confidence: this.confidence
      });
      return result;
    }

    let embeddingTriggered = false;
    let embeddingSucceeded = false;

    const lexicalFallback = (reason, failure = null, evidenceDiagnostics = null, routing = null) => {
      const result = this.#search(options);
      const statusAfter = readEmbeddingStatus(provider);
      const embeddingStatus = statusAfter.status;
      const routingMeta = routing
        ? {
          ...routing,
          applied: false,
          effectiveMode: 'lexical',
          ...(routingContext ? {
            routeContext: {
              corpusLanguages: routingContext.corpusLanguages,
              lexicalCoverage: routingContext.lexicalCoverage,
            },
          } : {}),
        }
        : null;
      result.retrieval = {
        requestedMode,
        effectiveMode: 'lexical',
        routingReason: routingReasonFrom(routing, reason),
        fallbackReason: reason,
        degraded: Boolean(reason),
        embeddingLoaded: embeddingSucceeded || statusAfter.loaded,
        embeddingTriggered,
        embeddingAvailable: Boolean(embeddingStatus?.enabled === true && embeddingStatus?.installed === true
          && embeddingStatus?.runtimeAvailable !== false),
        indexGeneration: null,
        modelFingerprint: embeddingStatus?.modelFingerprint
          ?? embeddingStatus?.model?.modelFingerprint ?? null,
        ...(failure ? {
          failureCategory: failure.category ?? null,
          failureCode: failure.code ?? null,
          failureStage: failure.stage ?? null
        } : {}),
        ...(routingMeta ? { routing: routingMeta } : {})
      };
      result.evidence = evidenceDiagnostics ?? buildEvidenceDiagnostics({
        query: text,
        results: result.results ?? [],
        entities,
        retrieval: result.retrieval,
        confidence: this.confidence
      });
      return result;
    };

    function routingReasonFrom(routing, fallbackReason) {
      if (routing?.reasons?.length) return routing.reasons[0];
      if (routing?.suggestion) return routing.suggestion;
      if (fallbackReason === 'domain-routing-fallback') return 'domain_routing_fallback';
      return fallbackReason || 'degraded_fallback';
    }

    try {
      if (!provider) {
        const error = Object.assign(new Error('embedding provider is not configured'), { code: 'EMBEDDING_DISABLED' });
        const classification = classifyHybridFailure(error, { signal });
        return lexicalFallback(classification.fallbackReason ?? 'embedding_disabled', classification, null, route);
      }
      const providerStatus = providerInfo.status;
      if (providerStatus && (providerStatus.enabled === false || providerStatus.state === 'disabled')) {
        const error = Object.assign(new Error('embedding provider is disabled'), { code: 'EMBEDDING_DISABLED' });
        const classification = classifyHybridFailure(error, { signal });
        return lexicalFallback(classification.fallbackReason ?? 'embedding_disabled', classification, null, route);
      }
      if (providerStatus && providerStatus.installed === false) {
        const error = Object.assign(new Error('embedding model files are missing'), { code: 'MODEL_NOT_FOUND' });
        const classification = classifyHybridFailure(error, { signal, stage: 'build' });
        return lexicalFallback(classification.fallbackReason ?? 'model_missing', classification, null, route);
      }
      if (providerStatus && providerStatus.runtimeAvailable === false) {
        const error = Object.assign(new Error('embedding runtime is missing'), { code: 'MODEL_RUNTIME_MISSING' });
        const classification = classifyHybridFailure(error, { signal, stage: 'build' });
        return lexicalFallback(classification.fallbackReason ?? 'model_runtime_missing', classification, null, route);
      }
      if (providerStatus && ['error', 'failed', 'uninstalled', 'unavailable'].includes(providerStatus.state)) {
        const stateCode = providerStatus.state === 'uninstalled'
          ? 'MODEL_NOT_FOUND'
          : providerStatus.state === 'unavailable' ? 'MODEL_RUNTIME_MISSING' : 'MODEL_LOAD_FAILED';
        const code = String(providerStatus.lastError?.code ?? stateCode);
        const error = Object.assign(new Error(providerStatus.lastError?.message ?? `embedding provider state: ${providerStatus.state}`), { code });
        const classification = classifyHybridFailure(error, { signal, stage: 'build' });
        return lexicalFallback(classification.fallbackReason ?? 'model_failed', classification, null, route);
      }
      if (!vectorIndex || typeof vectorIndex.build !== 'function') {
        const error = Object.assign(new Error('vector index is unavailable'), { code: 'VECTOR_INDEX_UNAVAILABLE' });
        const classification = classifyHybridFailure(error, { signal, stage: 'vector_search' });
        return lexicalFallback(classification.fallbackReason ?? 'vector_search_unavailable', classification, null, route);
      }

      const ownerPrivateItemIds = new Set();
      const preparedChat = parseChatKey(prepared.chatKey);
      for (const candidate of prepared.candidates) {
        const doc = candidate.doc;
        if (doc?.visibility === 'private' && doc.ownerUserId
          && preparedChat.ok && preparedChat.kind === 'private' && preparedChat.shape === 'qq'
          && preparedChat.externalId === String(doc.ownerUserId)) {
          ownerPrivateItemIds.add(String(candidate.item.itemId));
        }
      }
      const core = buildLexicalCoreFromEvidence({
        evidence: prepared.evidence,
        readModel: prepared.readModel,
        clockMs: prepared.now,
        ownerPrivateItemIds
      });
      const candidateK = Math.max(1, Math.trunc(Number(hybridConfig.candidateK) || HYBRID_CONFIG.candidateK));
      const finalK = Math.max(1, Math.trunc(Number(hybridConfig.finalK) || HYBRID_CONFIG.finalK));
      const lexicalRanking = core.index.rankItems(text, { topK: Math.max(candidateK, finalK, 50) }).map((entry) => ({
        itemId: entry.itemId,
        chunkId: entry.chunkId,
        score: entry.score,
        rawScore: entry.rawScore,
        rank: entry.rank,
        ordinal: entry.ordinal,
        features: entry.features,
        source: 'lexical_core'
      }));

      const identityForFreshness = (() => {
        try { return provider.getModelIdentity?.() ?? null; } catch { return null; }
      })();
      const preStatus = (() => {
        try { return vectorIndex.status?.() ?? null; } catch { return null; }
      })();
      const readModelContentGen = Number.isInteger(prepared.readModel.contentGen)
        ? prepared.readModel.contentGen
        : (Number.isInteger(prepared.readModel.snapshot?.contentGen) ? prepared.readModel.snapshot.contentGen : 0);
      const readModelTombstoneSeq = Number.isInteger(prepared.readModel.tombstoneSeq)
        ? prepared.readModel.tombstoneSeq : 0;
      const indexFresh = Boolean(
        preStatus?.ok === true
        && preStatus?.available === true
        && ['ready', 'recovered'].includes(preStatus.state)
        && identityForFreshness
        && preStatus.modelFingerprint === identityForFreshness.modelFingerprint
        && preStatus.dimensions === Number(identityForFreshness.dimensions)
        && String(preStatus.normalization ?? 'l2') === String(identityForFreshness.normalization ?? 'l2')
        && String(preStatus.encodingPipelineVersion ?? '') === String(identityForFreshness.encodingPipelineVersion ?? '')
        && preStatus.corpus
        && Number(preStatus.corpus.contentGen) === readModelContentGen
        && Number(preStatus.corpus.tombstoneSeq) === readModelTombstoneSeq
      );
      let buildStats;
      if (indexFresh) {
        buildStats = {
          ok: true,
          skipped: true,
          generation: preStatus.generation,
          modelFingerprint: preStatus.modelFingerprint,
          totalChunks: preStatus.entries ?? null,
          activeChunks: preStatus.entries ?? null,
          encoded: 0,
          reused: preStatus.entries ?? null,
          removed: 0,
          invalidated: 0,
          failed: 0,
          durationMs: 0,
          bytes: preStatus.bytes ?? null
        };
      } else {
        embeddingTriggered = true;
        const buildProvider = hybridConfig.deterministicBatching === true
          ? providerWithDeterministicBatching(provider)
          : provider;
        buildStats = await vectorIndex.build({
          readModel: prepared.readModel,
          provider: buildProvider,
          signal,
          reason: 'query'
        });
        if (buildStats && buildStats.ok === false) {
          const err = Object.assign(new Error(buildStats.error?.message ?? 'vector index build failed'), {
            code: buildStats.error?.code ?? 'VECTOR_INDEX_BUILD_FAILED'
          });
          throw err;
        }
        embeddingSucceeded = true;
      }
      if (signal?.aborted) throw cancellationError('CANCELLED', 'retrieval cancelled');

      const eligibleItemIds = core.eligibleItemIds;
      const eligibleChunkIds = new Set();
      const chunkById = new Map();
      const candidateByItemId = new Map();
      for (const candidate of prepared.candidates) candidateByItemId.set(String(candidate.item.itemId), candidate);
      for (const itemId of eligibleItemIds) {
        const list = prepared.readModel.chunksByItemId.get(itemId) ?? [];
        for (const entry of list) {
          const chunk = entry.chunk ?? entry;
          eligibleChunkIds.add(String(chunk.chunkId));
          chunkById.set(String(chunk.chunkId), chunk);
        }
      }
      const denseFilter = (entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const itemId = String(entry.itemId ?? '');
        const chunkId = String(entry.chunkId ?? entry.entryId ?? '');
        if (!eligibleItemIds.has(itemId)) return false;
        if (!eligibleChunkIds.has(chunkId)) return false;
        const candidate = candidateByItemId.get(itemId);
        if (entry.revision != null && candidate?.item?.revision != null
          && String(entry.revision) !== String(candidate.item.revision)) return false;
        return true;
      };

      const statusAfterBuild = (() => {
        try { return vectorIndex.status?.() ?? null; } catch { return null; }
      })();
      const modelIdentity = (() => {
        try { return provider.getModelIdentity?.() ?? null; } catch { return null; }
      })();
      const vectorSearch = async ({ vector, topK, filter, target, signal: callSignal }) => {
        const response = await vectorIndex.query({
          vector,
          topK,
          filter: filter ?? denseFilter,
          target: target ?? 'item',
          signal: callSignal
        });
        if (!response || typeof response !== 'object') return response;
        return {
          ...response,
          generation: response.generation ?? buildStats?.generation ?? statusAfterBuild?.generation ?? null,
          modelFingerprint: response.modelFingerprint
            ?? buildStats?.modelFingerprint
            ?? statusAfterBuild?.modelFingerprint
            ?? modelIdentity?.modelFingerprint
            ?? null
        };
      };

      embeddingTriggered = true;
      const hybridResult = await runHybridWithProvider({
        query: text,
        lexicalRanking,
        denseRanking: null,
        target: 'item',
        candidateTextById: core.textByIdFor('item'),
        entities,
        provider,
        vectorSearch,
        filter: denseFilter,
        signal,
        timeoutMs: retrievalConfig.timeoutMs ?? undefined,
        requestedMode,
        confidence: this.confidence,
        corpus: {
          items: prepared.candidates.map((candidate) => ({
            itemId: candidate.item.itemId,
            docId: candidate.item.docId,
            title: candidate.item.title,
            text: candidate.item.body ?? '',
            authority: candidate.doc.authority,
            identity: candidate.item.identity,
            status: candidate.item.status,
            effectiveUntil: candidate.item.effectiveUntil ?? null
          }))
        },
        evalDate: core.evalDate,
        config: hybridConfig
      });

      if (hybridResult?.cancelled || hybridResult?.stopped) {
        throw cancellationError(hybridResult.stopped ? 'STOPPED' : 'CANCELLED',
          hybridResult.error?.message ?? 'hybrid retrieval cancelled');
      }
      if (!hybridResult?.ok) {
        return lexicalFallback(
          hybridResult?.fallbackReason ?? 'embedding_unavailable',
          {
            category: hybridResult?.retrieval?.failureCategory ?? hybridResult?.error?.category ?? null,
            code: hybridResult?.error?.code ?? hybridResult?.retrieval?.failureCode ?? null,
            stage: hybridResult?.retrieval?.stage ?? null
          },
          hybridResult?.evidenceDiagnostics ?? null,
          route
        );
      }
      embeddingSucceeded = true;

      const entryByItemId = new Map();
      const lexicalFeaturesByItemId = new Map();
      const ranking = Array.isArray(hybridResult.ranking) ? hybridResult.ranking : [];
      const lexicalById = new Map(lexicalRanking.map((entry) => [String(entry.itemId), entry]));
      let maxScore = 0;
      let finalPosition = 0;
      for (const entry of ranking) {
        const itemId = String(entry.itemId ?? '');
        if (!itemId) continue;
        finalPosition += 1;
        const candidate = candidateByItemId.get(itemId);
        if (!candidate) continue;
        let chunkId = entry.chunkId != null ? String(entry.chunkId) : '';
        let chunk = chunkId ? chunkById.get(chunkId) : null;
        if (!chunk || String(chunk.itemId) !== itemId) {
          const list = prepared.readModel.chunksByItemId.get(itemId) ?? [];
          chunk = (list[0]?.chunk ?? list[0]) ?? null;
          chunkId = chunk ? String(chunk.chunkId) : '';
        }
        if (!chunk) continue;
        const score = Number(entry.score) || 0;
        maxScore = Math.max(maxScore, score);
        const lexical = lexicalById.get(itemId);
        entryByItemId.set(itemId, {
          ...entry,
          itemId,
          chunkId,
          chunk,
          score,
          rank: finalPosition,
          fusionRank: Number(entry.rank) || null,
          lexicalScore: lexical?.score ?? 0,
          rawScore: lexical?.rawScore ?? 0
        });
        const lexicalFeatures = lexical && lexical.features
          && String(lexical.chunkId) === String(chunkId)
          ? lexical.features
          : core.index.featuresFor(text, { itemId, chunkId });
        lexicalFeaturesByItemId.set(itemId, lexicalFeatures);
      }
      if (!entryByItemId.size) {
        return lexicalFallback('index-empty', { category: 'index_missing', code: 'INDEX_EMPTY', stage: 'rank' },
          hybridResult?.evidenceDiagnostics ?? null, route);
      }
      const retrieval = {
        ...(hybridResult.retrieval ?? {}),
        requestedMode,
        effectiveMode: 'hybrid',
        routingReason: routeReason ?? 'explicit_hybrid',
        fallbackReason: null,
        degraded: false,
        embeddingLoaded: true,
        embeddingTriggered: embeddingTriggered === true,
        embeddingAvailable: true,
        indexGeneration: buildStats?.generation ?? statusAfterBuild?.generation ?? null,
        modelFingerprint: buildStats?.modelFingerprint
          ?? statusAfterBuild?.modelFingerprint
          ?? modelIdentity?.modelFingerprint
          ?? null,
        ...(route ? {
          routing: {
            ...route,
            applied: true,
            effectiveMode: 'hybrid',
            ...(routingContext ? {
              routeContext: {
                corpusLanguages: routingContext.corpusLanguages,
                lexicalCoverage: routingContext.lexicalCoverage,
              },
            } : {}),
          },
        } : {}),
        indexBuild: buildStats ? {
          skipped: buildStats.skipped === true,
          generation: buildStats.generation ?? null,
          totalChunks: buildStats.totalChunks ?? null,
          activeChunks: buildStats.activeChunks ?? null,
          encoded: buildStats.encoded ?? null,
          reused: buildStats.reused ?? null,
          removed: buildStats.removed ?? null,
          invalidated: buildStats.invalidated ?? null,
          failed: buildStats.failed ?? null,
          durationMs: buildStats.durationMs ?? null,
          bytes: buildStats.bytes ?? null
        } : null,
        hybrid: {
          variant: 'H5',
          candidateK,
          finalK,
          rrfK: hybridConfig.rrfK,
          lexicalWeight: hybridConfig.lexicalWeight,
          denseWeight: hybridConfig.denseWeight,
          identifierProtectionEnabled: hybridConfig.identifierProtection?.enabled !== false,
          deterministicBatching: hybridConfig.deterministicBatching === true,
          lexicalCandidates: hybridResult.stats?.lexicalCandidates ?? lexicalRanking.length,
          denseCandidates: hybridResult.stats?.denseCandidates ?? 0,
          fusedCandidates: hybridResult.stats?.fusedCandidates ?? ranking.length,
          protection: hybridResult.stats?.protection ?? null,
          provider: hybridResult.stats?.provider ?? null
        }
      };
      const hybridPlan = {
        entryByItemId,
        chunkByItemId: new Map([...entryByItemId.values()].map((entry) => [entry.itemId, entry.chunk])),
        lexicalFeaturesByItemId,
        maxScore,
        ranking: [...entryByItemId.values()].sort((a, b) => a.rank - b.rank),
        retrieval,
        evidence: hybridResult.evidenceDiagnostics ?? null
      };
      const result = this.#search(options, true, undefined, null, hybridPlan);
      if (result.retrieval?.effectiveMode === undefined) result.retrieval = retrieval;
      if (result.retrieval?.effectiveMode === 'hybrid') {
        result.evidence = buildEvidenceDiagnostics({
          query: text,
          results: result.results ?? [],
          candidateTextById: core.textByIdFor('item'),
          entities,
          lexicalRanking,
          denseRanking: null,
          confidence: result.confidence ?? this.confidence,
          retrieval: result.retrieval,
          corpus: {
            items: prepared.candidates.map((candidate) => ({
              itemId: candidate.item.itemId,
              docId: candidate.item.docId,
              title: candidate.item.title,
              text: candidate.item.body ?? '',
              authority: candidate.doc.authority,
              identity: candidate.item.identity,
              status: candidate.item.status,
              effectiveUntil: candidate.item.effectiveUntil ?? null
            }))
          },
          evalDate: core.evalDate
        });
      } else if (result.evidence === undefined) {
        result.evidence = hybridPlan.evidence;
      }
      return result;
    } catch (error) {
      if (error?.nonBypassable) throw error;
      if (signal?.aborted || error?.cancelled || error?.name === 'AbortError' || error?.name === 'StopError'
        || error?.code === 'CANCELLED' || error?.code === 'STOPPED' || error?.code === 'DISPOSED') {
        if (error?.code === 'DISPOSED') {
          throw cancellationError('STOPPED', 'embedding worker stopped while retrieval was active');
        }
        throw error;
      }
      const classification = classifyHybridFailure(error, { signal, stage: 'index_build' });
      if (classification.nonBypassable) throw error;
      if (classification.cancelled) throw cancellationError(classification.category === 'stopped' ? 'STOPPED' : 'CANCELLED',
        classification.message || 'retrieval cancelled');
      return lexicalFallback(classification.fallbackReason ?? 'embedding_unavailable',
        classification, null, route);
    }
  }
}

