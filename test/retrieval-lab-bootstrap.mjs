// Agent E: deterministic paired bootstrap (query + group) tests.
import assert from 'node:assert/strict';
import {
  pairedQueryBootstrap, pairedGroupBootstrap, pairedBootstrapRows,
  groupKeyOf, mulberry32, DEFAULT_BOOTSTRAP_SAMPLES, DEFAULT_BOOTSTRAP_SEED,
} from '../labs/retrieval/src/bootstrap.mjs';

let checks = 0;
const check = (name, fn) => {
  try { fn(); checks += 1; console.log(`ok ${checks} - ${name}`); } catch (err) {
    console.error(`FAIL - ${name}: ${err?.stack ?? err}`); process.exitCode = 1;
  }
};

check('defaults are samples=4000, seed=20261217 and PRNG is deterministic', () => {
  assert.equal(DEFAULT_BOOTSTRAP_SAMPLES, 4000);
  assert.equal(DEFAULT_BOOTSTRAP_SEED, 20261217);
  const a = mulberry32(20261217);
  const b = mulberry32(20261217);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
});

check('paired query bootstrap is deterministic and reports observed/CI/n/samples/seed', () => {
  const records = Array.from({ length: 20 }, (_, i) => ({ id: `q${i}`, a: i < 10 ? 1 : 0, b: i < 5 ? 1 : 0 }));
  const r1 = pairedQueryBootstrap({ records, samples: 500, seed: 123 });
  const r2 = pairedQueryBootstrap({ records, samples: 500, seed: 123 });
  assert.deepEqual(r1, r2);
  assert.equal(r1.observed, 0.25);
  assert.equal(r1.n, 20);
  assert.equal(r1.samples, 500);
  assert.equal(r1.seed, 123);
  assert.ok(r1.ci[0] <= r1.observed && r1.observed <= r1.ci[1]);
});

check('paired group bootstrap resamples whole groups and reports n/groups', () => {
  const records = [
    { id: 'a1', group: 'g1', a: 1, b: 0 },
    { id: 'a2', group: 'g1', a: 1, b: 0 },
    { id: 'a3', group: 'g1', a: 0, b: 0 },
    { id: 'b1', group: 'g2', a: 0, b: 1 },
    { id: 'b2', group: 'g2', a: 0, b: 1 },
  ];
  const r1 = pairedGroupBootstrap({ records, samples: 800, seed: 20261217 });
  const r2 = pairedGroupBootstrap({ records, samples: 800, seed: 20261217 });
  assert.deepEqual(r1, r2);
  assert.equal(r1.n, 5);
  assert.equal(r1.groups, 2);
  assert.equal(r1.method, 'paired_group_percentile_bootstrap');
  assert.ok(Math.abs(r1.observed - 0) < 1e-12); // diffs: +1,+1,0,-1,-1 -> mean 0
  assert.ok(r1.ci[0] <= r1.ci[1]);
  const empty = pairedGroupBootstrap({ records: [{ id: 'x', group: 'g', a: null, b: 1 }] });
  assert.equal(empty.observed, null);
  assert.equal(empty.n, 0);
});

check('groupKeyOf prefers group/groupId then normalized query then id', () => {
  assert.equal(groupKeyOf({ id: 'q1', group: 'grp' }), 'grp');
  assert.equal(groupKeyOf({ id: 'q1', groupId: 'gid' }), 'gid');
  assert.equal(groupKeyOf({ id: 'q1', query: 'Hello  World!' }), 'hello world');
  assert.equal(groupKeyOf({ id: 'q1', query: '' }), 'q1');
});

check('pairedBootstrapRows computes paired metric deltas with per-query gains/losses and group CI', () => {
  const queries = [
    { id: 'q1', group: 'g1', query: 'a', answerable: true, annotated: true, category: 'exact', split: 'dev', relevantItemIds: ['i'], relevantChunkIds: [] },
    { id: 'q2', group: 'g1', query: 'b', answerable: true, annotated: true, category: 'exact', split: 'dev', relevantItemIds: ['i'], relevantChunkIds: [] },
    { id: 'q3', group: 'g2', query: 'c', answerable: true, annotated: true, category: 'exact', split: 'dev', relevantItemIds: ['i'], relevantChunkIds: [] },
  ];
  const rowsA = [
    { id: 'q1', scorable: true, hit: { 5: 1, 10: 1 }, recall: { 5: 1, 10: 1 }, ndcg: { 5: 1, 10: 1 }, mrr: 1 },
    { id: 'q2', scorable: true, hit: { 5: 1, 10: 1 }, recall: { 5: 1, 10: 1 }, ndcg: { 5: 1, 10: 1 }, mrr: 1 },
    { id: 'q3', scorable: true, hit: { 5: 0, 10: 0 }, recall: { 5: 0, 10: 0 }, ndcg: { 5: 0, 10: 0 }, mrr: 0 },
  ];
  const rowsB = [
    { id: 'q1', scorable: true, hit: { 5: 0, 10: 1 }, recall: { 5: 0, 10: 1 }, ndcg: { 5: 0, 10: 1 }, mrr: 1 },
    { id: 'q2', scorable: true, hit: { 5: 1, 10: 1 }, recall: { 5: 1, 10: 1 }, ndcg: { 5: 1, 10: 1 }, mrr: 1 },
    { id: 'q3', scorable: true, hit: { 5: 0, 10: 1 }, recall: { 5: 0, 10: 1 }, ndcg: { 5: 0, 10: 1 }, mrr: 0 },
  ];
  const res = pairedBootstrapRows({ queries, rowsA, rowsB, metrics: ['hit_at_5', 'ndcg_at_10'], samples: 300, seed: 20261217 });
  const m = res.byMetric.hit_at_5;
  assert.equal(m.queryLevel.n, 3);
  assert.equal(m.groupLevel.groups, 2);
  assert.equal(m.gainCount, 1);
  assert.equal(m.lossCount, 0);
  assert.deepEqual(m.gains, ['q1']);
  assert.equal(m.tiedCount, 2);
  assert.ok(Math.abs(m.queryLevel.observed - (1 / 3)) < 1e-12);
  const res2 = pairedBootstrapRows({ queries, rowsA, rowsB, metrics: ['hit_at_5', 'ndcg_at_10'], samples: 300, seed: 20261217 });
  assert.deepEqual(res, res2);
});

console.log(`bootstrap checks: ${checks} passed`);
