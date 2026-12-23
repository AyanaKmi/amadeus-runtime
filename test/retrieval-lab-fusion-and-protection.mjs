// Agent E: RRF/fusion, identifier protection and deterministic rewrite tests.
import assert from 'node:assert/strict';
import {
  normalizeRanking, candidateUnionRanking, standardRrf, weightedRrf, multiQueryRrf,
} from '../labs/retrieval/src/fusion.mjs';
import {
  extractKeyIdentifiers, identifierCoverageForText, applyIdentifierProtection,
  countKeyIdentifierRegressions, classifyQueryType, deriveCorpusEntityNames,
} from '../labs/retrieval/src/identifier-protection.mjs';
import { rewriteQuery, rewriteStats, decomposeIdentifier } from '../labs/retrieval/src/query-rewrite.mjs';

let checks = 0;
const check = (name, fn) => {
  try { fn(); checks += 1; console.log(`ok ${checks} - ${name}`); } catch (err) {
    console.error(`FAIL - ${name}: ${err?.stack ?? err}`); process.exitCode = 1;
  }
};

const ids = ['a', 'b', 'c', 'd'];

check('normalizeRanking dedupes preserving first occurrence', () => {
  const out = normalizeRanking([{ itemId: 'a', score: 3 }, { itemId: 'b', score: 2 }, { itemId: 'a', score: 1 }, 'c'], 'item');
  assert.deepEqual(out.map((e) => e.id), ['a', 'b', 'c']);
  assert.deepEqual(out.map((e) => e.rank), [1, 2, 3]);
});

check('H2 candidate union ranks by best source rank without raw score addition', () => {
  const lex = ids.map((id, i) => ({ itemId: id, score: 100 - i, rank: i + 1 }));
  const dense = [{ itemId: 'd', score: 0.9 }, { itemId: 'c', score: 0.8 }, { itemId: 'a', score: 0.7 }];
  const union = candidateUnionRanking({ lexicalRanking: lex, denseRanking: dense, candidateK: 10, finalK: 10, target: 'item' });
  // bestRank: a=1 (lex1), d=1 (dense1), b=2 (lex2), c=2 (lex3/dense2)
  assert.deepEqual(union.ranking.slice(0, 4).map((e) => e.itemId), ['a', 'd', 'b', 'c']);
  assert.equal(union.ranking[0].lexicalRank, 1);
  assert.equal(union.ranking[0].denseRank, 3);
  assert.equal(union.ranking[0].score, null);
  assert.equal(union.stats.onlyDense, 0);
  assert.equal(union.stats.overlap, 3);
});

check('H3 standard RRF combines reciprocal ranks and is deterministic on ties', () => {
  const lex = [{ itemId: 'a' }, { itemId: 'b' }, { itemId: 'c' }];
  const dense = [{ itemId: 'c' }, { itemId: 'a' }, { itemId: 'd' }];
  const fused = standardRrf({ lexicalRanking: lex, denseRanking: dense, rrfK: 60, candidateK: 10, finalK: 10 });
  // a: 1/61 + 1/62; c: 1/63 + 1/61; b: 1/62; d: 1/64
  assert.deepEqual(fused.ranking.map((e) => e.itemId), ['a', 'c', 'b', 'd']);
  assert.ok(Math.abs(fused.ranking[0].rrfContributions.lexical - 1 / 61) < 1e-12);
  assert.ok(Math.abs(fused.ranking[0].rrfContributions.dense - 1 / 62) < 1e-12);
  const tieA = standardRrf({ lexicalRanking: ['x'], denseRanking: ['y'], rrfK: 60, finalK: 10 });
  const tieB = standardRrf({ lexicalRanking: ['x'], denseRanking: ['y'], rrfK: 60, finalK: 10 });
  assert.deepEqual(tieA.ranking.map((e) => e.itemId), tieB.ranking.map((e) => e.itemId));
  assert.deepEqual(tieA.ranking.map((e) => e.itemId), ['x', 'y']); // equal score -> bestRank tie -> id
});

check('H4 weighted RRF changes order with weights and rejects invalid weights/rrfK', () => {
  const lex = [{ itemId: 'lex' }, { itemId: 'both' }];
  const dense = [{ itemId: 'both' }, { itemId: 'dense' }];
  const denseHeavy = weightedRrf({ lexicalRanking: lex, denseRanking: dense, lexicalWeight: 0.2, denseWeight: 0.8, rrfK: 60, finalK: 3 });
  // both appears in both lists; among lex-only vs dense-only, dense weight wins.
  assert.deepEqual(denseHeavy.ranking.map((e) => e.itemId), ['both', 'dense', 'lex']);
  const lexHeavy = weightedRrf({ lexicalRanking: lex, denseRanking: dense, lexicalWeight: 0.8, denseWeight: 0.2, rrfK: 60, finalK: 3 });
  assert.deepEqual(lexHeavy.ranking.map((e) => e.itemId), ['both', 'lex', 'dense']);
  assert.throws(() => standardRrf({ rrfK: 0 }), /rrfK/);
  assert.throws(() => weightedRrf({ lexicalWeight: -1 }), /invalid weight/);
});

check('multi-query RRF fuses variant rankings and dedupes', () => {
  const fused = multiQueryRrf({
    rankings: [
      { name: 'original', ranking: ['a', 'b'] },
      { name: 'v2', ranking: ['b', 'c'] },
    ],
    rrfK: 60, finalK: 3,
  });
  assert.deepEqual(fused.ranking.map((e) => e.itemId), ['b', 'a', 'c']);
  assert.equal(fused.ranking[0].componentRanks.original, 2);
  assert.equal(fused.ranking[0].componentRanks.v2, 1);
});

check('identifier extraction covers config keys/API/error/version/filename/model/section/item/mixed', () => {
  const entities = ['Aurora Notes', 'Northwind', 'Lumen Harbor'];
  const cases = [
    ['`sync.conflictPolicy` 的默认值是什么？', 'sync.conflictPolicy'],
    ['查询 `/api/v1/users` 接口返回', '/api/v1/users'],
    ['错误码 ERR-1042 表示什么', 'ERR-1042'],
    ['Aurora Notes 3.1.0 的改动', '3.1.0'],
    ['配置文件 config.toml 在哪里', 'config.toml'],
    ['型号 NW-220 的胎压', 'NW-220'],
    ['参见 §3.2 章节说明', '3.2'],
    ['Northwind 车把扭矩 5 N·m 是否合适', 'Northwind'],
    ['中英日混合 API 文档', 'API'],
    ['如何让 `aurora export --format jsonl` 包含归档', 'aurora export --format jsonl'],
    ['`minAppVersion` 被拒绝', 'minAppVersion'],
    ['--legacy-sync 参数', '--legacy-sync'],
  ];
  for (const [query, expected] of cases) {
    const found = extractKeyIdentifiers(query, { entities });
    assert.ok(found.some((i) => i.raw === expected || i.normalized === expected.toLowerCase()),
      `missing identifier ${expected} in ${JSON.stringify(found.map((i) => `${i.raw}:${i.kind}`))}`);
  }
  const types = classifyQueryType('`sync.conflictPolicy` 的默认值是什么？', extractKeyIdentifiers('`sync.conflictPolicy` 的默认值是什么？'));
  assert.equal(types.hasIdentifier, true);
  assert.ok(['identifier_mixed', 'identifier_heavy', 'named_entity'].includes(types.queryType));
  const derived = deriveCorpusEntityNames({ items: [
    { itemId: 'aurora-a', title: 'Aurora Notes A' }, { itemId: 'aurora-b', title: 'Aurora Notes B' },
    { itemId: 'north', title: 'Northwind Manual' }, { itemId: 'north-2', title: 'Northwind Parts' },
  ] });
  assert.ok(derived.includes('Aurora Notes A'));
  assert.ok(derived.includes('Northwind Manual'));
  assert.ok(derived.includes('aurora-a'));
  assert.ok(!derived.includes('Aurora'));
});

check('identifier coverage matches multi-part keys/quantities/quoted phrases in text', () => {
  const ids = extractKeyIdentifiers('`aurora export --format jsonl` 需要追加 `--include-archived`，5 N·m');
  const ids2 = extractKeyIdentifiers('`sync.conflictPolicy` 和 `--legacy-sync`');
  const text = '`aurora export --format jsonl` 必须追加 `--include-archived`；扭矩 5 N·m';
  assert.equal(identifierCoverageForText(text, ids).coverage, 1);
  const partial = identifierCoverageForText('aurora export --format jsonl 默认只导出未归档笔记', ids);
  assert.ok(partial.coverage > 0 && partial.coverage < 1);
  const bad = identifierCoverageForText('其它文档', ids2);
  assert.equal(bad.coverage, 0);
});

check('H5 identifier protection promotes exact match ahead of semantic candidate and never evicts it', () => {
  const query = '`sync.conflictPolicy` 的默认值是什么？';
  const entities = [];
  const textMap = new Map([
    ['semantic-1', '同步冲突的默认行为与策略说明'],
    ['semantic-2', '同步设置项说明'],
    ['exact-1', '默认同步冲突策略由 sync.conflictPolicy 控制，默认 keep-both'],
    ['lex-other', '其它配置项说明'],
  ]);
  const fused = [
    { itemId: 'semantic-1', score: 0.5 },
    { itemId: 'semantic-2', score: 0.4 },
    { itemId: 'lex-other', score: 0.3 },
    { itemId: 'exact-1', score: 0.2 },
  ];
  const lex = [{ itemId: 'exact-1', score: 3 }, { itemId: 'lex-other', score: 1 }];
  const dense = [{ itemId: 'semantic-1', score: 0.9 }, { itemId: 'exact-1', score: 0.5 }];
  const res = applyIdentifierProtection({
    query, fusedRanking: fused, lexicalRanking: lex, denseRanking: dense,
    candidateTextById: textMap, entities, target: 'item', finalK: 3, retentionK: 1,
  });
  assert.equal(res.ranking[0].itemId, 'exact-1');
  assert.equal(res.stats.rescuedExact, 1);
  assert.equal(res.stats.baseTop1Exact, false);
  assert.equal(res.stats.finalTop1Exact, true);
  assert.equal(res.stats.keyIdentifierRegressionCount, 0);
  assert.deepEqual(res.ranking.slice(1, 3).map((e) => e.itemId), ['semantic-1', 'semantic-2']);
  // Protection only promotes exact match; if base already exact top, order preserved.
  const already = applyIdentifierProtection({
    query, fusedRanking: [{ itemId: 'exact-1' }, { itemId: 'semantic-1' }],
    lexicalRanking: lex, denseRanking: dense, candidateTextById: textMap, entities, finalK: 2,
  });
  assert.deepEqual(already.ranking.slice(0, 2).map((e) => e.itemId), ['exact-1', 'semantic-1']);
  assert.equal(already.stats.rescuedExact, 0);
});

check('identifier protection handles no-identifier queries and unknown identifiers safely', () => {
  const noIds = applyIdentifierProtection({
    query: '如何设置默认值？',
    fusedRanking: [{ itemId: 'a' }, { itemId: 'b' }],
    candidateTextById: new Map([['a', 'x'], ['b', 'y']]),
    finalK: 2,
  });
  assert.equal(noIds.stats.active, false);
  assert.deepEqual(noIds.ranking.map((e) => e.itemId), ['a', 'b']);
  const unknown = applyIdentifierProtection({
    query: '`not.in.corpus` 的值是多少？',
    fusedRanking: [{ itemId: 'a' }, { itemId: 'b' }],
    lexicalRanking: [{ itemId: 'b' }],
    candidateTextById: new Map([['a', 'unrelated'], ['b', 'also unrelated']]),
    finalK: 2,
  });
  assert.equal(unknown.stats.exactMatches, 0);
  assert.equal(unknown.ranking[0].itemId, 'a'); // base order preserved when no exact match
});

check('countKeyIdentifierRegressions detects exact-match eviction generically', () => {
  const queries = [
    { id: 'q1', query: '`sync.conflictPolicy` 默认值' },
    { id: 'q2', query: '普通自然语言问题' },
  ];
  const texts = new Map([
    ['exact', 'sync.conflictPolicy 默认 keep-both'],
    ['semantic', '同步冲突说明'],
  ]);
  const a = { q1: ['exact', 'semantic'] };
  const b = { q1: ['semantic', 'exact'] };
  const reg = countKeyIdentifierRegressions({
    queries, candidateTextById: texts, rankingsA: a, rankingsB: b, target: 'item', K: 1,
  });
  assert.equal(reg.checked, 1);
  assert.equal(reg.regressions, 1);
  const noReg = countKeyIdentifierRegressions({
    queries, candidateTextById: texts, rankingsA: a, rankingsB: a, target: 'item', K: 5,
  });
  assert.equal(noReg.regressions, 0);
});

check('deterministic rewrite retains original, dedupes, decomposes identifiers, zero drift', () => {
  const query = '`sync.conflictPolicy` 的 API 默认值是什么？';
  const r1 = rewriteQuery(query, { entities: [] });
  const r2 = rewriteQuery(query, { entities: [] });
  assert.deepEqual(r1, r2);
  assert.equal(r1.originalRetained, true);
  assert.equal(r1.variants[0].text, query);
  assert.equal(r1.variants[0].kind, 'original');
  const texts = r1.variants.map((v) => v.text);
  assert.equal(new Set(texts).size, texts.length);
  assert.ok(r1.variants.some((v) => v.kind === 'identifier_decomposition' && v.text.includes('sync conflict policy')));
  assert.ok(r1.variants.some((v) => v.kind === 'token_phrase_split'));
  assert.deepEqual(r1.drift.novelIdentifiers, []);
  assert.equal(r1.drift.drifted, false);
  const max2 = rewriteQuery(query, { maxVariants: 2 });
  assert.equal(max2.variants.length, 2);
  assert.equal(decomposeIdentifier('minAppVersion'), 'min app version');
  const stats = rewriteStats([r1, r2]);
  assert.equal(stats.queries, 2);
  assert.equal(stats.originalRetainedRate, 1);
  assert.equal(stats.driftedQueries, 0);
});

console.log(`fusion/protection/rewrite checks: ${checks} passed`);
