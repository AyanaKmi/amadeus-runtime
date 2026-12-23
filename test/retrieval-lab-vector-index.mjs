// Agent E: exact vector scan baseline unit tests.
import assert from 'node:assert/strict';
import {
  ExactVectorIndex, prepareVector, dotProduct, cosineSimilarity, resultsToRanking,
  VECTOR_ERROR_CODES,
} from '../labs/retrieval/src/vector-index.mjs';

let checks = 0;
const check = (name, fn) => {
  try {
    fn();
    checks += 1;
    console.log(`ok ${checks} - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
};

check('prepareVector accepts Float32Array/number[], L2 normalizes and preserves finite values', () => {
  const a = prepareVector(new Float32Array([3, 4]), { dimensions: 2, normalization: 'l2' });
  assert.equal(a.ok, true);
  assert.ok(a.vector instanceof Float32Array);
  assert.ok(Math.abs(Math.hypot(a.vector[0], a.vector[1]) - 1) < 1e-6);
  assert.ok(Math.abs(a.vector[0] - 0.6) < 1e-6 && Math.abs(a.vector[1] - 0.8) < 1e-6);
  const b = prepareVector([1, 0, 0], { dimensions: 3, normalization: 'none' });
  assert.equal(b.ok, true);
  assert.deepEqual([...b.vector], [1, 0, 0]);
});

check('prepareVector rejects dimension mismatch, zero, NaN/Inf and empty vectors explicitly', () => {
  assert.equal(prepareVector([1, 2], { dimensions: 3 }).error.code, VECTOR_ERROR_CODES.DIMENSION_MISMATCH);
  assert.equal(prepareVector([0, 0], { dimensions: 2 }).error.code, VECTOR_ERROR_CODES.ZERO_VECTOR);
  assert.equal(prepareVector([1, NaN], { dimensions: 2 }).error.code, VECTOR_ERROR_CODES.NON_FINITE);
  assert.equal(prepareVector([Infinity, 1], { dimensions: 2 }).error.code, VECTOR_ERROR_CODES.NON_FINITE);
  assert.equal(prepareVector([], { dimensions: 2 }).error.code, VECTOR_ERROR_CODES.EMPTY_VECTOR);
});

check('cosine/dot metrics produce finite correct scores and zero-vector query errors', () => {
  const a = [1, 0, 0];
  const b = [0, 1, 0];
  assert.ok(Math.abs(cosineSimilarity(a, b)) < 1e-9);
  assert.ok(Math.abs(dotProduct(a, a) - 1) < 1e-9);
  const idx = new ExactVectorIndex({ dimensions: 2, metric: 'cosine' });
  idx.addEntry({ entryId: 'e1', itemId: 'i1', chunkId: 'c1', vector: [1, 0] });
  const bad = idx.query([0, 0]);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, VECTOR_ERROR_CODES.ZERO_VECTOR);
  const badNonFinite = idx.query([NaN, 1]);
  assert.equal(badNonFinite.ok, false);
  assert.equal(badNonFinite.error.code, VECTOR_ERROR_CODES.NON_FINITE);
  const good = idx.query([1, 0], { topK: 1 });
  assert.equal(good.ok, true);
  assert.equal(good.results.length, 1);
  assert.ok(Math.abs(good.results[0].score - 1) < 1e-6);
});

check('raw dot mode keeps unnormalized vector dot product when normalize=false', () => {
  const idx = new ExactVectorIndex({ dimensions: 2, metric: 'dot', normalize: false });
  const add = idx.addEntry({ entryId: 'e1', itemId: 'i1', chunkId: 'c1', vector: [2, 0] });
  assert.equal(add.ok, true);
  const res = idx.query([3, 0], { topK: 1 });
  assert.equal(res.ok, true);
  assert.ok(Math.abs(res.results[0].score - 6) < 1e-5);
});

check('stable tie-break on identical scores is deterministic by target id, chunk id, entry id', () => {
  const idx = new ExactVectorIndex({ dimensions: 2 });
  idx.addEntries([
    { entryId: 'b', itemId: 'item-b', chunkId: 'cb', vector: [1, 0], contentHash: 'hb' },
    { entryId: 'a', itemId: 'item-a', chunkId: 'ca', vector: [1, 0], contentHash: 'ha' },
    { entryId: 'a2', itemId: 'item-a', chunkId: 'c0', vector: [1, 0], contentHash: 'ha2' },
    { entryId: 'c', itemId: 'item-c', chunkId: 'cc', vector: [1, 0], contentHash: 'hc' },
  ]);
  const r1 = idx.query([1, 0], { topK: 10, target: 'item', dedupeContent: false });
  const r2 = idx.query([1, 0], { topK: 10, target: 'item', dedupeContent: false });
  assert.deepEqual(r1.results.map((r) => r.itemId), ['item-a', 'item-b', 'item-c']);
  assert.deepEqual(r1.results.map((r) => r.itemId), r2.results.map((r) => r.itemId));
  assert.deepEqual(r1.results.map((r) => r.chunkId), ['c0', 'cb', 'cc']);
  assert.deepEqual(r1.results.map((r) => r.rank), [1, 2, 3]);
  const chunkRes = idx.query([1, 0], { topK: 10, target: 'chunk', dedupeContent: false });
  assert.deepEqual(chunkRes.results.map((r) => r.chunkId), ['c0', 'ca', 'cb', 'cc']);
});

check('Top-K boundaries: K=1, K>N returns available, K=0/negative/non-integer rejected', () => {
  const idx = new ExactVectorIndex({ dimensions: 2 });
  idx.addEntries([
    { entryId: 'e1', itemId: 'i1', chunkId: 'c1', vector: [1, 0] },
    { entryId: 'e2', itemId: 'i2', chunkId: 'c2', vector: [0.8, 0.6] },
    { entryId: 'e3', itemId: 'i3', chunkId: 'c3', vector: [0, 1] },
  ]);
  assert.equal(idx.query([1, 0], { topK: 1 }).results.length, 1);
  assert.equal(idx.query([1, 0], { topK: 100 }).results.length, 3);
  assert.equal(idx.query([1, 0], { topK: 0 }).ok, false);
  assert.equal(idx.query([1, 0], { topK: -1 }).ok, false);
  assert.equal(idx.query([1, 0], { topK: 1.5 }).ok, false);
  const ranked = resultsToRanking(idx.query([1, 0], { topK: 2 }).results, 'item');
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].itemId, 'i1');
});

check('item/chunk mapping aggregates best chunk per item and preserves chunk ids', () => {
  const idx = new ExactVectorIndex({ dimensions: 2 });
  idx.addEntries([
    { entryId: 'c1', itemId: 'i1', chunkId: 'i1#c0', ordinal: 0, vector: [1, 0], contentHash: 'x1' },
    { entryId: 'c2', itemId: 'i1', chunkId: 'i1#c1', ordinal: 1, vector: [0.9, 0.43589], contentHash: 'x2' },
    { entryId: 'c3', itemId: 'i2', chunkId: 'i2#c0', ordinal: 0, vector: [0.7, 0.71414], contentHash: 'x3' },
  ]);
  const item = idx.query([1, 0], { topK: 5, target: 'item', dedupeContent: false });
  assert.deepEqual(item.results.map((r) => r.itemId), ['i1', 'i2']);
  assert.equal(item.results[0].chunkId, 'i1#c0');
  assert.equal(item.results.length, 2);
  const chunk = idx.query([1, 0], { topK: 5, target: 'chunk', dedupeContent: false });
  assert.deepEqual(chunk.results.map((r) => r.chunkId), ['i1#c0', 'i1#c1', 'i2#c0']);
});

check('withdrawn/tombstone/invisible/status/superseded entries are filtered immediately', () => {
  const idx = new ExactVectorIndex({ dimensions: 2 });
  idx.addEntries([
    { entryId: 'e1', itemId: 'i1', chunkId: 'c1', vector: [1, 0], contentHash: 'h1' },
    { entryId: 'e2', itemId: 'i2', chunkId: 'c2', vector: [0.99, 0.141], contentHash: 'h2', withdrawn: true },
    { entryId: 'e3', itemId: 'i3', chunkId: 'c3', vector: [0.98, 0.199], contentHash: 'h3', tombstone: true },
    { entryId: 'e4', itemId: 'i4', chunkId: 'c4', vector: [0.97, 0.243], contentHash: 'h4', visible: false },
    { entryId: 'e5', itemId: 'i5', chunkId: 'c5', vector: [0.96, 0.28], contentHash: 'h5', status: 'superseded' },
  ]);
  let res = idx.query([1, 0], { topK: 10, dedupeContent: false });
  assert.deepEqual(res.results.map((r) => r.itemId), ['i1']);
  assert.equal(res.filtered, 4);
  idx.markTombstone('e1', true);
  assert.equal(idx.query([1, 0], { topK: 10 }).results.length, 0);
  idx.markTombstone('e1', false);
  idx.markWithdrawn('e1', true);
  assert.equal(idx.query([1, 0], { topK: 10 }).results.length, 0);
  idx.markWithdrawn('e1', false);
  idx.setVisible('e1', false);
  assert.equal(idx.query([1, 0], { topK: 10 }).results.length, 0);
  idx.setVisible('e1', true);
  assert.equal(idx.query([1, 0], { topK: 10 }).results.length, 1);
  const filtered = idx.query([1, 0], { topK: 10, filter: (entry) => entry.itemId !== 'i1' });
  assert.equal(filtered.results.length, 0);
});

check('identical content shares vector payload and dedupes results while preserving mapping', () => {
  const idx = new ExactVectorIndex({ dimensions: 2 });
  idx.addEntries([
    { entryId: 'a', itemId: 'ia', chunkId: 'ca', vector: [1, 0], contentHash: 'same-content' },
    { entryId: 'b', itemId: 'ib', chunkId: 'cb', vector: [1, 0], contentHash: 'same-content' },
  ]);
  const stored = idx.entries.get('a').vector;
  assert.equal(stored, idx.entries.get('b').vector);
  const deduped = idx.query([1, 0], { topK: 10, dedupeContent: true });
  assert.equal(deduped.results.length, 1);
  assert.equal(deduped.duplicateSuppressed, 1);
  const kept = idx.query([1, 0], { topK: 10, dedupeContent: false });
  assert.equal(kept.results.length, 2);
});

check('invalid entries are rejected and recorded without poisoning query scores', () => {
  const idx = new ExactVectorIndex({ dimensions: 2 });
  const res = idx.addEntries([
    { entryId: 'bad-zero', itemId: 'i0', chunkId: 'c0', vector: [0, 0] },
    { entryId: 'bad-dim', itemId: 'i1', chunkId: 'c1', vector: [1, 0, 0] },
    { entryId: 'good', itemId: 'i2', chunkId: 'c2', vector: [1, 0], contentHash: 'h' },
  ]);
  assert.equal(res.accepted, 1);
  assert.equal(res.rejected, 2);
  assert.equal(idx.rejected.length, 2);
  const q = idx.query([1, 0], { topK: 10 });
  assert.equal(q.ok, true);
  assert.equal(q.results.length, 1);
  assert.ok(q.results.every((r) => Number.isFinite(r.score)));
});

console.log(`vector-index checks: ${checks} passed`);
