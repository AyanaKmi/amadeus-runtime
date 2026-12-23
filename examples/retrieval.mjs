#!/usr/bin/env node
// Independent retrieval core reuse example.
//
// Uses only the public package subpath `amadeus-runtime/retrieval` with
// synthetic in-memory items/chunks: no storage, model, network, config or
// automatic agent-runtime load. Run from the repository root:
// node examples/retrieval.mjs

import assert from 'node:assert/strict';
import {
  LexicalCoreIndex,
  analyzeQuery,
  fuseRankings,
  rankRetrievalCandidates,
  createRankedRetrievalProvider
} from 'amadeus-runtime/retrieval';

const items = [
  {
    itemId: 'refund',
    docId: 'doc-refund',
    title: 'Workshop Refund Policy',
    text: 'Workshop passes are refundable within 14 days of purchase.',
    identity: 'administered',
    authority: 'official',
    status: 'active',
    effectiveUntil: null
  },
  {
    itemId: 'shipping',
    docId: 'doc-shipping',
    title: 'Shipping Times',
    text: 'Physical orders ship within 3 business days.',
    identity: 'administered',
    authority: 'official',
    status: 'active',
    effectiveUntil: null
  }
];
const chunks = [
  {
    chunkId: 'refund#0',
    itemId: 'refund',
    ordinal: 0,
    text: 'Workshop passes are refundable within 14 days of purchase.'
  },
  {
    chunkId: 'shipping#0',
    itemId: 'shipping',
    ordinal: 0,
    text: 'Physical orders ship within 3 business days.'
  }
];

const index = new LexicalCoreIndex({ items, chunks, evalDate: '2026-12-22' });
const query = 'workshop pass refund window days';
const analysis = analyzeQuery(query);
assert.ok(analysis.queryTerms.length > 0);

const ranked = index.rankItems(query, { topK: 2 });
assert.equal(ranked.length, 2);
assert.equal(ranked[0].itemId, 'refund');
assert.equal(ranked[0].rank, 1);

const fused = fuseRankings({
  rankings: [
    { name: 'lexical', ranking: ranked.map((row) => ({ itemId: row.itemId, score: row.score })) },
    { name: 'dense', ranking: [{ itemId: 'shipping', score: 0.9 }], weight: 0.5 }
  ],
  rrfK: 60,
  candidateK: 10,
  finalK: 2
});
assert.equal(fused.ranking.length, 2);
assert.ok(fused.ranking.every((entry) => entry.rank >= 1));

// Agent Runtime retrieval helper: raw lexical ranking without loading a model.
const direct = rankRetrievalCandidates({
  lexicalRanking: [
    { itemId: 'refund', text: 'Workshop passes are refundable within 14 days.' },
    { itemId: 'shipping', text: 'Physical orders ship within 3 business days.' }
  ]
}, { query: 'refund days', maxItems: 1 });
assert.equal(direct.length, 1);
assert.equal(direct[0].id, 'refund');

const provider = createRankedRetrievalProvider({
  items: [
    { id: 'R1', source: 'synthetic-handbook', text: 'Refund window is 14 days.' },
    { id: 'R2', source: 'synthetic-handbook', text: 'Shipping takes 3 days.' }
  ]
});
const retrieved = await provider({ query: 'refund window', maxItems: 1 });
assert.equal(retrieved.items.length, 1);
assert.equal(retrieved.items[0].id, 'R1');

console.log(
  `RETRIEVAL REUSE OK: top=${ranked[0].itemId} fused=${fused.ranking.length} helper=${direct[0].id}`
);
