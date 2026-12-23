// Verifies public retrieval consumers (showcase runtime + labs/retrieval) actually
// consume the formal src/bot/corpus algorithms and preserve public contracts.
// Offline only: synthetic corpus/fixtures, no network/credentials/real data.
import assert from 'node:assert/strict';
import {
  SYNTHETIC_CORPUS,
  tokenize as showcaseTokenize,
  searchCorpus,
  createCorpusRetrievalProvider
} from '../src/showcase-runtime/corpus.js';
import { LexicalCoreIndex } from '../src/bot/corpus/lexical-core.js';
import {
  tokenize as formalTokenize,
  tokenizeSearch,
  analyzeQuery
} from '../src/bot/corpus/query-analysis.js';
import {
  fuseRankings,
  normalizeRanking as formalNormalizeRanking,
  targetIdOf as formalTargetIdOf,
  rankMap as formalRankMap
} from '../src/bot/corpus/rank-fusion.js';
import {
  deriveCorpusEntityNames as formalDeriveCorpusEntityNames,
  extractKeyIdentifiers as formalExtractKeyIdentifiers,
  identifierKindSummary as formalIdentifierKindSummary,
  classifyQueryType as formalClassifyQueryType,
  identifierCoverageForText as formalIdentifierCoverageForText,
  applyIdentifierProtection as formalApplyIdentifierProtection,
  countKeyIdentifierRegressions as formalCountKeyIdentifierRegressions
} from '../src/bot/corpus/hybrid-identifiers.js';
import {
  LexicalIndex,
  isLexicallyEligible,
  DEFAULT_LEXICAL_SCORING
} from '../labs/retrieval/src/lexical.mjs';
import {
  targetIdOf,
  normalizeRanking,
  rankMap,
  candidateUnionRanking,
  standardRrf,
  weightedRrf,
  multiQueryRrf,
  rrfFuse,
  DEFAULT_RRF_K,
  DEFAULT_CANDIDATE_K,
  DEFAULT_FINAL_K
} from '../labs/retrieval/src/fusion.mjs';
import * as labProtection from '../labs/retrieval/src/identifier-protection.mjs';

const results = [];
async function check(name, fn) {
  await fn();
  results.push(name);
  console.log(`PASS ${name}`);
}

function documentText(doc) {
  const tags = Array.isArray(doc?.tags) ? doc.tags.join(' ') : '';
  return [doc?.title, tags, doc?.text, doc?.source]
    .filter(part => typeof part === 'string' && part)
    .join(' ');
}

function buildFormalIndexFromSynthetic(corpus) {
  const items = [];
  const chunks = [];
  for (const doc of corpus) {
    const itemId = String(doc?.id ?? '');
    const text = documentText(doc);
    items.push({
      itemId,
      docId: itemId,
      title: doc?.title,
      text,
      identity: 'administered',
      authority: 'official',
      status: 'active',
      effectiveUntil: null
    });
    chunks.push({
      chunkId: `${itemId}#chunk0`,
      itemId,
      ordinal: 0,
      charStart: 0,
      charEnd: text.length,
      text
    });
  }
  return new LexicalCoreIndex({ items, chunks });
}

await check('showcase tokenize delegates to formal query-analysis tokenize', () => {
  for (const text of [
    '工作坊通票退款期限',
    'ＡＢＣ－１２３ 测试',
    'Hall-2 SSID AMADEUS-DEMO',
    '单字',
    ''
  ]) {
    assert.deepEqual(showcaseTokenize(text), formalTokenize(text));
  }
  assert.deepEqual(showcaseTokenize('工作坊通票退款期限'), [
    '工作', '作坊', '坊通', '通票', '票退', '退款', '款期', '期限'
  ]);
  assert.deepEqual(showcaseTokenize(null), []);
});

await check('showcase searchCorpus matches formal LexicalCoreIndex scores and ranking', () => {
  const index = buildFormalIndexFromSynthetic(SYNTHETIC_CORPUS);
  const queries = [
    '工作坊通票退款期限',
    '工作坊通票的退款期限是多久？',
    '发票报销凭证',
    'Hall-2 签到',
    'SSID 网络'
  ];
  for (const query of queries) {
    const limit = 5;
    const hits = searchCorpus(query, { limit });
    const queryTerms = analyzeQuery(query, index.scoring).queryTerms;
    const formalRows = index.rankItems(query, { topK: limit });
    assert.deepEqual(
      hits.map((hit) => ({ id: hit.id, score: hit.score })),
      formalRows.map((row) => ({ id: row.itemId, score: row.score })),
      `ranking/score parity for ${query}`
    );
    for (const hit of hits) {
      assert.ok(hit.score > 0);
      const doc = SYNTHETIC_CORPUS.find((item) => item.id === hit.id);
      const tokens = new Set(tokenizeSearch(documentText(doc), index.scoring));
      assert.deepEqual(hit.matchedTerms, queryTerms.filter((term) => tokens.has(term)));
    }
  }

  const refund = searchCorpus('工作坊通票退款期限', { limit: 3 });
  assert.ok(refund.length > 0);
  assert.equal(refund[0].id, 'doc-refund');
  assert.equal(refund[0].source, 'handbook/refunds');
  assert.ok(refund[0].score > 0);
  assert.ok(refund[0].matchedTerms.length > 0);

  const broad = searchCorpus('工作坊 退款 发票 配送 设备 签到 场地', { limit: 10 });
  for (let i = 1; i < broad.length; i += 1) {
    const prev = broad[i - 1];
    const curr = broad[i];
    assert.ok(prev.score > curr.score
      || (prev.score === curr.score && String(prev.id) < String(curr.id)));
  }
  assert.deepEqual(searchCorpus('工作坊', { limit: 0 }), []);
  assert.deepEqual(searchCorpus('工作坊', { limit: -1 }), []);
  assert.deepEqual(searchCorpus('   '), []);
  assert.equal(searchCorpus('工作坊', { limit: 2 }).length, 2);
  assert.equal(searchCorpus('工作坊', { limit: 'bad' }).length,
    Math.min(5, SYNTHETIC_CORPUS.length));
});

await check('labs LexicalIndex delegates to formal LexicalCoreIndex and keeps excludes/features', () => {
  const corpus = {
    items: [
      { itemId: 'i_alpha', docId: 'd_alpha', title: 'Aurora config key retry.maxAttempts', text: 'retry.maxAttempts default is 2 for read tools.', identity: 'administered', authority: 'first_party', status: 'active', effectiveUntil: null },
      { itemId: 'i_beta', docId: 'd_beta', title: 'Aurora sync conflict policy', text: 'sync.conflictPolicy chooses latest-wins or manual review.', identity: 'administered', authority: 'official', status: 'active', effectiveUntil: null },
      { itemId: 'i_gamma', docId: 'd_gamma', title: 'Aurora legacy note', text: 'Legacy retry.maxAttempts value was 1.', identity: 'administered', authority: 'official', status: 'active', effectiveUntil: '2020-01-01' },
      { itemId: 'i_low', docId: 'd_low', title: 'Community retry hint', text: 'retry.maxAttempts maybe 5', identity: 'ai_summary', authority: 'community', status: 'active', effectiveUntil: null }
    ],
    chunks: [
      { chunkId: 'c_alpha_1', itemId: 'i_alpha', ordinal: 0, text: 'retry.maxAttempts default is 2 for read tools.' },
      { chunkId: 'c_alpha_2', itemId: 'i_alpha', ordinal: 1, text: 'Do not retry unknown external writes.' },
      { chunkId: 'c_beta_1', itemId: 'i_beta', ordinal: 0, text: 'sync.conflictPolicy chooses latest-wins or manual review.' },
      { chunkId: 'c_gamma_1', itemId: 'i_gamma', ordinal: 0, text: 'Legacy retry.maxAttempts value was 1.' },
      { chunkId: 'c_low_1', itemId: 'i_low', ordinal: 0, text: 'retry.maxAttempts maybe 5' }
    ]
  };
  const labs = new LexicalIndex({ corpus, evalDate: '2026-12-17' });
  const formal = new LexicalCoreIndex({ items: corpus.items, chunks: corpus.chunks, evalDate: '2026-12-17' });
  assert.deepEqual(DEFAULT_LEXICAL_SCORING, formal.scoring);
  assert.equal(isLexicallyEligible(corpus.items[0], '2026-12-17'), true);
  assert.equal(isLexicallyEligible(corpus.items[2], '2026-12-17'), false);
  assert.equal(isLexicallyEligible(corpus.items[3], '2026-12-17'), false);

  for (const query of ['retry.maxAttempts 默认值', 'sync.conflictPolicy latest wins', 'Aurora sync config', 'unknown term']) {
    const project = (rows) => rows.map((row) => ({
      itemId: row.itemId,
      chunkId: row.chunkId,
      score: row.score,
      rawScore: row.rawScore,
      ordinal: row.ordinal
    }));
    assert.deepEqual(project(labs.rankItems(query, { topK: 10 })), project(formal.rankItems(query, { topK: 10 })));
    assert.deepEqual(project(labs.rankChunks(query, { topK: 10 })), project(formal.rankChunks(query, { topK: 10 })));
  }
  assert.deepEqual(
    labs.featuresFor('retry.maxAttempts 默认值', { itemId: 'i_alpha', chunkId: 'c_alpha_1' }),
    formal.featuresFor('retry.maxAttempts 默认值', { itemId: 'i_alpha', chunkId: 'c_alpha_1' })
  );
  assert.equal(labs.featuresFor('retry.maxAttempts', { itemId: 'missing' }), null);

  const excluded = new LexicalIndex({
    corpus,
    evalDate: '2026-12-17',
    excludedItemIds: ['i_alpha'],
    excludedChunkIds: ['c_beta_1']
  });
  assert.equal(excluded.eligibleItemIds.has('i_alpha'), false);
  assert.ok(excluded.rankItems('retry.maxAttempts', { topK: 10 }).every((row) => row.itemId !== 'i_alpha'));
  assert.ok(excluded.rankChunks('sync.conflictPolicy', { topK: 10 }).every((row) => row.chunkId !== 'c_beta_1'));
});

await check('labs fusion delegates RRF and ranking primitives to formal rank-fusion', () => {
  assert.equal(DEFAULT_RRF_K, 60);
  assert.equal(DEFAULT_CANDIDATE_K, 50);
  assert.equal(DEFAULT_FINAL_K, 10);
  assert.equal(targetIdOf, formalTargetIdOf);
  assert.equal(normalizeRanking, formalNormalizeRanking);
  assert.equal(rankMap, formalRankMap);

  const lex = [{ itemId: 'a' }, { itemId: 'b' }, { itemId: 'c' }];
  const dense = [{ itemId: 'c' }, { itemId: 'a' }, { itemId: 'd' }];
  const formalStandard = fuseRankings({
    rankings: [
      { name: 'lexical', ranking: lex, weight: 1 },
      { name: 'dense', ranking: dense, weight: 1 }
    ],
    rrfK: 60, candidateK: 10, finalK: 10, target: 'item'
  });
  assert.deepEqual(standardRrf({
    lexicalRanking: lex, denseRanking: dense, rrfK: 60, candidateK: 10, finalK: 10
  }), formalStandard);

  const formalWeighted = fuseRankings({
    rankings: [
      { name: 'lexical', ranking: lex, weight: 0.2 },
      { name: 'dense', ranking: dense, weight: 0.8 }
    ],
    rrfK: 60, candidateK: 10, finalK: 10, target: 'item'
  });
  assert.deepEqual(weightedRrf({
    lexicalRanking: lex, denseRanking: dense,
    lexicalWeight: 0.2, denseWeight: 0.8, rrfK: 60, candidateK: 10, finalK: 10
  }), formalWeighted);

  const variantRankings = [
    { name: 'original', ranking: ['a', 'b'] },
    { name: 'v2', ranking: ['b', 'c'] }
  ];
  assert.deepEqual(multiQueryRrf({
    rankings: variantRankings, rrfK: 60, candidateK: 10, finalK: 10
  }), fuseRankings({
    rankings: [
      { name: 'original', ranking: ['a', 'b'], weight: 1 },
      { name: 'v2', ranking: ['b', 'c'], weight: 1 }
    ],
    rrfK: 60, candidateK: 10, finalK: 10, target: 'item'
  }));

  const chunkRankings = [
    { name: 'lexical', ranking: [{ chunkId: 'c1', itemId: 'i1' }, { chunkId: 'c2', itemId: 'i2' }], weight: 1 },
    { name: 'dense', ranking: [{ chunkId: 'c2', itemId: 'i2' }, { chunkId: 'c3', itemId: 'i3' }], weight: 0.5 }
  ];
  const chunkArgs = { rankings: chunkRankings, rrfK: 60, candidateK: 10, finalK: 2, target: 'chunk' };
  assert.deepEqual(rrfFuse(chunkArgs), fuseRankings(chunkArgs));
  assert.throws(() => standardRrf({ rrfK: 0 }), /rrfK/);
  assert.throws(() => weightedRrf({ lexicalWeight: -1 }), /invalid weight/);

  const union = candidateUnionRanking({
    lexicalRanking: [{ itemId: 'a' }, { itemId: 'b' }],
    denseRanking: [{ itemId: 'b' }, { itemId: 'c' }],
    candidateK: 10,
    finalK: 10
  });
  assert.deepEqual(union.ranking.map((entry) => entry.itemId), ['a', 'b', 'c']);
  assert.equal(union.ranking.every((entry) => entry.score === null), true);
});

await check('labs identifier-protection matches formal hybrid-identifiers', () => {
  const corpus = {
    items: [
      { itemId: 'aurora-a', title: 'Aurora Notes A' },
      { itemId: 'north', title: 'Northwind Manual' }
    ]
  };
  assert.deepEqual(
    labProtection.deriveCorpusEntityNames(corpus),
    formalDeriveCorpusEntityNames(corpus)
  );
  assert.equal(Object.isFrozen(labProtection.QUERY_TYPES), true);
  assert.deepEqual([...labProtection.QUERY_TYPES], [
    'identifier_heavy', 'identifier_mixed', 'named_entity', 'mixed_script', 'natural_language'
  ]);

  const entities = ['Aurora Notes', 'Northwind'];
  const queries = [
    '`sync.conflictPolicy` 的默认值是什么？',
    '错误码 ERR-1042 表示什么',
    'Aurora Notes 3.1.0 的改动',
    '配置文件 config.toml 在哪里',
    'Northwind 车把扭矩 5 N·m 是否合适',
    '普通自然语言问题'
  ];
  for (const query of queries) {
    const labIds = labProtection.extractKeyIdentifiers(query, { entities });
    const formalIds = formalExtractKeyIdentifiers(query, { entities });
    assert.deepEqual(labIds, formalIds);
    assert.deepEqual(labProtection.identifierKindSummary(labIds), formalIdentifierKindSummary(formalIds));
    assert.deepEqual(labProtection.classifyQueryType(query, labIds), formalClassifyQueryType(query, formalIds));
    const text = `文档内容 ${labIds.map((id) => id.raw).join(' / ')}`;
    assert.deepEqual(
      labProtection.identifierCoverageForText(text, labIds),
      formalIdentifierCoverageForText(text, formalIds)
    );
  }

  const textMap = new Map([
    ['semantic-1', '同步冲突的默认行为与策略说明'],
    ['semantic-2', '同步设置项说明'],
    ['exact-1', '默认同步冲突策略由 sync.conflictPolicy 控制，默认 keep-both'],
    ['lex-other', '其它配置项说明']
  ]);
  const protectionArgs = {
    query: '`sync.conflictPolicy` 的默认值是什么？',
    fusedRanking: [
      { itemId: 'semantic-1', score: 0.5 },
      { itemId: 'semantic-2', score: 0.4 },
      { itemId: 'lex-other', score: 0.3 },
      { itemId: 'exact-1', score: 0.2 }
    ],
    lexicalRanking: [{ itemId: 'exact-1', score: 3 }, { itemId: 'lex-other', score: 1 }],
    denseRanking: [{ itemId: 'semantic-1', score: 0.9 }, { itemId: 'exact-1', score: 0.5 }],
    candidateTextById: textMap,
    entities: [],
    target: 'item',
    finalK: 3,
    retentionK: 1
  };
  assert.deepEqual(
    labProtection.applyIdentifierProtection(protectionArgs),
    formalApplyIdentifierProtection(protectionArgs)
  );

  const regressionArgs = {
    queries: [
      { id: 'q1', query: '`sync.conflictPolicy` 默认值' },
      { id: 'q2', query: '普通自然语言问题' }
    ],
    candidateTextById: new Map([
      ['exact', 'sync.conflictPolicy 默认 keep-both'],
      ['semantic', '同步冲突说明']
    ]),
    rankingsA: { q1: ['exact', 'semantic'] },
    rankingsB: { q1: ['semantic', 'exact'] },
    target: 'item',
    K: 1
  };
  assert.deepEqual(
    labProtection.countKeyIdentifierRegressions(regressionArgs),
    formalCountKeyIdentifierRegressions(regressionArgs)
  );
});

await check('corpus retrieval provider keeps output projection, callback and cancellation semantics', async () => {
  const provider = createCorpusRetrievalProvider();
  const items = await provider.search({ query: '工作坊通票退款期限', maxItems: 2 });
  assert.equal(items.length, 2);
  assert.equal(items[0].id, 'doc-refund');
  assert.ok(items[0].score > 0);
  for (const item of items) {
    assert.deepEqual(Object.keys(item).sort(), ['id', 'score', 'source', 'text', 'title']);
  }
  assert.equal('matchedTerms' in items[0], false);

  let observed = null;
  const projecting = createCorpusRetrievalProvider({
    onSearch: async ({ query, items: callbackItems, signal }) => {
      observed = { query, count: callbackItems.length, hasSignal: signal !== undefined };
      callbackItems[0].title = 'MUTATED';
    }
  });
  const projected = await projecting.search({ query: '工作坊通票退款期限', maxItems: 1 });
  assert.deepEqual(observed, { query: '工作坊通票退款期限', count: 1, hasSignal: true });
  assert.notEqual(projected[0].title, 'MUTATED');

  const aborted = new AbortController();
  const abortReason = new Error('stop-before-search');
  aborted.abort(abortReason);
  await assert.rejects(
    () => provider.search({ query: '工作坊', signal: aborted.signal }),
    (error) => error === abortReason
  );

  const defaultAbort = new AbortController();
  defaultAbort.abort();
  await assert.rejects(
    () => provider.search({ query: '工作坊', signal: defaultAbort.signal }),
    (error) => error?.name === 'AbortError'
  );

  const callbackError = new Error('callback boom');
  const failingCallback = createCorpusRetrievalProvider({
    onSearch: async () => { throw callbackError; }
  });
  await assert.rejects(
    () => failingCallback.search({ query: '工作坊' }),
    (error) => error === callbackError
  );

  const cancelDuringCallback = new AbortController();
  const cancelReason = new Error('cancelled-in-callback');
  const cancellingCallback = createCorpusRetrievalProvider({
    onSearch: async () => {
      cancelDuringCallback.abort(cancelReason);
      throw new Error('ignored-after-cancel');
    }
  });
  await assert.rejects(
    () => cancellingCallback.search({ query: '工作坊', signal: cancelDuringCallback.signal }),
    (error) => error === cancelReason
  );

  const broad = await provider.search({ query: '工作坊 退款 发票 配送 签到 设备', maxItems: 999 });
  assert.ok(broad.length <= 20);
  const invalidMax = await provider.search({ query: '工作坊 退款 发票 配送 签到 设备', maxItems: 'bad' });
  assert.ok(invalidMax.length <= 5);
});

console.log(JSON.stringify({ status: 'PASS', checks: results.length }));
