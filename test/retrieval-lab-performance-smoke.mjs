// Agent E: performance smoke test for exact vector scan (synthetic vectors only;
// this is an algorithm latency guard, not retrieval quality evidence).
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { ExactVectorIndex, prepareVector, dotProduct } from '../labs/retrieval/src/vector-index.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function syntheticVector(rng, dim) {
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) v[i] = Math.fround(rng() * 2 - 1);
  const prepared = prepareVector(v, { dimensions: dim, normalization: 'l2' });
  assert.equal(prepared.ok, true);
  return prepared.vector;
}

const dim = 64;
const n = 5000;
const rng = mulberry32(20261217);
const buildStart = performance.now();
const index = new ExactVectorIndex({ dimensions: dim, metric: 'cosine' });
const entries = [];
for (let i = 0; i < n; i += 1) {
  const vec = syntheticVector(rng, dim);
  entries.push({ entryId: `e${i}`, itemId: `item-${i % (n / 2)}`, chunkId: `chunk-${i}`, vector: vec, contentHash: `h${i}` });
}
index.addEntries(entries);
const buildMs = performance.now() - buildStart;
assert.equal(index.size, n);

const queryStart = performance.now();
let lastResult = null;
for (let q = 0; q < 20; q += 1) {
  const qv = syntheticVector(rng, dim);
  const res = index.query(qv, { topK: 10, target: 'item' });
  assert.equal(res.ok, true);
  assert.equal(res.results.length, 10);
  assert.ok(res.results.every((r) => Number.isFinite(r.score)));
  for (let i = 1; i < res.results.length; i += 1) {
    assert.ok(res.results[i - 1].score >= res.results[i].score);
  }
  lastResult = res;
}
const queryMs = (performance.now() - queryStart) / 20;
assert.ok(lastResult.results[0].rank === 1);
assert.ok(buildMs < 5000, `build too slow: ${buildMs}ms`);
assert.ok(queryMs < 1000, `query too slow: ${queryMs}ms`);
const recomputed = dotProduct(
  prepareVector(index.entries.get(lastResult.results[0].entryId).vector, { dimensions: dim }).vector,
  index.entries.get(lastResult.results[0].entryId).vector,
);
assert.ok(Math.abs(recomputed - 1) < 1e-5);
console.log(JSON.stringify({
  check: 'performance-smoke', n, dim, items: n / 2, buildMs: Number(buildMs.toFixed(2)),
  avgQueryMs: Number(queryMs.toFixed(3)), syntheticVectorsOnly: true,
}));
