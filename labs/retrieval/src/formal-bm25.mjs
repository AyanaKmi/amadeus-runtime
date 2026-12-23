// Formal BM25 path (H0-formal) using the production CorpusSearch class with
// default scoring/admission, constructed over an in-memory fixture snapshot.
// This is deliberately kept separate from the isolated lexical core used as
// the lexical branch of H2-H7 so formal and lexical-core metrics are never
// mixed.

import { CorpusSearch } from '../../../src/bot/corpus/search.js';
import { DEFAULT_SCORING } from '../../../src/bot/corpus/query-analysis.js';
import { DEFAULT_CONFIDENCE_POLICY } from '../../../src/bot/corpus/admission.js';

function fakeStore(snapshot) {
  return {
    readSnapshot: () => snapshot,
    isWithdrawn: () => false,
    contentGeneration: () => ({ contentGen: snapshot.contentGen ?? 1, tombstoneSeq: 0 }),
  };
}

export function snapshotFromFixtureCorpus(corpus, {
  topicId = 'tp_fixture001', chatKey = 'group:10001', nowIso = '2026-12-17T00:00:00.000Z',
} = {}) {
  const topic = {
    topicId, canonicalName: 'Fixture', aliases: [], category: 'other', dimensions: {},
    status: 'active', synthetic: true, createdAt: nowIso,
  };
  const subscription = {
    subId: 'sub_fixture01', chatKey, topicId, status: 'active', createdBy: 'console', createdAt: nowIso,
  };
  const docIds = new Set((corpus.items ?? []).map((item) => item.docId));
  const documents = [];
  const revisions = [];
  const items = [];
  const chunks = [];
  for (const docId of docIds) {
    const first = corpus.items.find((item) => item.docId === docId);
    documents.push({
      docId, topicId, docKey: docId, title: first.title ?? docId, org: 'fixture',
      sourceType: 'doc', authority: first.authority ?? 'official', visibility: 'public',
      status: 'active', adminApproved: true, createdAt: nowIso, revision: 1,
    });
    revisions.push({
      docId, revision: 1, contentHash: '0'.repeat(64), normalizedHash: '0'.repeat(64),
      charCount: 1, importedAt: nowIso, extraction: 'high',
    });
  }
  for (const item of corpus.items ?? []) {
    items.push({
      itemId: item.itemId, docId: item.docId, revision: 1, title: item.title,
      body: item.text, itemType: 'concept', identity: item.identity ?? 'administered',
      scope: item.scope ?? {}, status: item.status === 'active' ? 'active' : 'withdrawn',
      effectiveFrom: item.effectiveFrom ?? null, effectiveUntil: item.effectiveUntil ?? null,
      publishedAt: item.publishedAt ?? null, staleAfterHours: 8760,
      createdAt: nowIso,
    });
  }
  for (const chunk of corpus.chunks ?? []) {
    chunks.push({
      chunkId: chunk.chunkId, itemId: chunk.itemId, ordinal: chunk.ordinal ?? 0,
      charStart: chunk.charStart ?? 0, charEnd: chunk.charEnd ?? (chunk.text?.length ?? 1),
      text: chunk.text, headingPath: chunk.headingPath ?? '',
    });
  }
  return {
    schemaVersion: 1, stateVersion: 1, contentGen: 1,
    topics: [topic], subscriptions: [subscription], documents, revisions, items, chunks,
    records: [], gaps: [],
  };
}

export function createFormalBm25({
  corpus, clockMs = Date.UTC(2026, 11, 17), scoring = {}, confidence = {}, topK = 10,
  topicId = 'tp_fixture001', chatKey = 'group:10001', routing = false,
} = {}) {
  const snapshot = snapshotFromFixtureCorpus(corpus, { topicId, chatKey });
  const engine = new CorpusSearch({
    store: fakeStore(snapshot),
    clock: () => clockMs,
    routing,
    scoring: { ...DEFAULT_SCORING, ...(scoring ?? {}) },
    confidence: { ...DEFAULT_CONFIDENCE_POLICY, ...(confidence ?? {}) },
  });
  return {
    caliber: 'formal CorpusSearch default (identifierTerms=true, k1=1.2, b=0.75, diagnostic confidence, composite authority/freshness/scope ranking)',
    engine,
    query({ query, topK: k = topK } = {}) {
      const kk = Math.max(1, Math.min(10, Math.trunc(k || topK)));
      const result = engine.search({ chatKey, query, topK: kk, filters: {} });
      return result;
    },
    itemRanking(query, { topK: k = topK } = {}) {
      const result = this.query({ query, topK: k });
      return result.results.map((r, idx) => ({
        rank: idx + 1,
        itemId: r.itemId,
        chunkId: r.locator?.chunkId ?? null,
        score: r.score,
        lexicalScore: r.lexicalScore ?? null,
        rawScore: r.rawScore ?? null,
        relevance: r.components?.relevance ?? null,
        scoreComponents: r.components ?? null,
        evidence: r.evidence ?? null,
        freshness: r.freshness ?? null,
      }));
    },
    chunkRanking(query, { topK: k = topK } = {}) {
      const result = this.query({ query, topK: k });
      return result.results
        .filter((r) => r.locator?.chunkId)
        .map((r, idx) => ({
          rank: idx + 1,
          chunkId: r.locator.chunkId,
          itemId: r.itemId,
          score: r.score,
          lexicalScore: r.lexicalScore ?? null,
          rawScore: r.rawScore ?? null,
        }));
    },
  };
}
