// Agent E: derived vector cache 12-scenario tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VectorCache, computeEntryKey, computeVectorKey, VECTOR_CACHE_SCHEMA_VERSION,
} from '../labs/retrieval/src/vector-cache.mjs';
import { createDeterministicFixtureProvider } from '../labs/retrieval/src/providers.mjs';

const baseIdentity = {
  modelId: 'fixture-model',
  modelRevision: 'rev-1',
  dimensions: 8,
  normalization: 'l2',
  chunkingVersion: 'chunk-v1',
  embeddingPipelineVersion: 'pipeline-v1',
};

const provider = createDeterministicFixtureProvider({ dimensions: 8, seed: 'cache-test-v1' });
const tempDirs = [];
function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `retrieval-cache-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function makeRecords() {
  return [
    { itemId: 'i1', chunkId: 'c1', ordinal: 0, text: 'alpha text' },
    { itemId: 'i2', chunkId: 'c2', ordinal: 0, text: 'beta text' },
    { itemId: 'i3', chunkId: 'c3', ordinal: 0, text: 'gamma text' },
  ];
}

function makeEmbedBatch(counter) {
  return async (texts) => {
    counter.batches.push(texts.slice());
    counter.calls += 1;
    return Promise.all(texts.map((t) => provider.embedQuery(t)));
  };
}

async function freshInitial(label, identity = baseIdentity) {
  const dir = tempDir(label);
  const cache = new VectorCache({ directory: dir, identity });
  const counter = { calls: 0, batches: [] };
  const res = await cache.build({
    records: makeRecords(), corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter),
  });
  assert.equal(res.ok, true);
  assert.equal(res.committed, true);
  return { dir, cache, counter, res };
}

let checks = 0;
const scenarioRecords = [];
async function scenario(name, fn) {
  try {
    await fn();
    checks += 1;
    scenarioRecords.push({ name, status: 'PASS' });
    console.log(`ok ${checks} - ${name}`);
  } catch (err) {
    scenarioRecords.push({ name, status: 'FAIL', error: String(err?.message ?? err) });
    console.error(`FAIL - ${name}: ${err?.stack ?? err}`);
    process.exitCode = 1;
  }
}

try {
  await scenario('01 manifest fields + initial build + unchanged rebuild reuses all entries', async () => {
    const { dir, cache, res } = await freshInitial('s01');
    assert.equal(res.stats.encodedTexts, 3);
    assert.equal(res.stats.activeEntries, 3);
    const manifestPath = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.schemaVersion, VECTOR_CACHE_SCHEMA_VERSION);
    for (const field of ['modelId', 'modelRevision', 'dimensions', 'normalization', 'chunkingVersion', 'embeddingPipelineVersion']) {
      assert.ok(field in manifest.identity, `manifest identity missing ${field}`);
    }
    assert.deepEqual(manifest.corpus, { contentGen: 1, tombstoneSeq: 0 });
    assert.equal(manifest.entries.length, 3);
    for (const entry of manifest.entries) {
      for (const field of [
        'contentGen', 'tombstoneSeq', 'itemId', 'chunkId', 'contentHash',
        'modelId', 'modelRevision', 'dimensions', 'normalization', 'chunkingVersion',
        'embeddingPipelineVersion', 'entryKey', 'vectorKey', 'ordinal',
      ]) {
        assert.ok(field in entry, `entry missing ${field}`);
      }
    }
    assert.equal(manifest.entries[0].itemId, 'i1');
    assert.equal(manifest.entries[0].chunkId, 'c1');
    assert.equal(manifest.entries[0].ordinal, 0);
    const loaded = new VectorCache({ directory: dir, identity: baseIdentity }).load();
    assert.equal(loaded.ok, true);
    assert.equal(loaded.code, null);
    assert.equal(loaded.invalidEntries.length, 0);
    assert.equal(loaded.snapshot.entries.length, 3);
    const counter = { calls: 0, batches: [] };
    const second = await cache.build({
      records: makeRecords(), corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(second.stats.encodedTexts, 0);
    assert.equal(second.stats.reusedEntries, 3);
    assert.equal(counter.calls, 0);
  });

  await scenario('02 incremental build re-encodes only changed text', async () => {
    const { cache, counter } = await freshInitial('s02');
    const records = makeRecords();
    records[1] = { ...records[1], text: 'beta text changed' };
    const counter2 = { calls: 0, batches: [] };
    const res = await cache.build({
      records, corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter2),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.encodedTexts, 1);
    assert.equal(res.stats.reusedEntries, 2);
    assert.equal(counter2.calls, 1);
    assert.deepEqual(counter2.batches[0], ['beta text changed']);
    const qv = await provider.embedQuery('beta text changed');
    const q = cache.query(qv, { topK: 1, target: 'chunk' });
    assert.equal(q.ok, true);
    assert.equal(q.results[0].chunkId, 'c2');
    void counter;
  });

  await scenario('03 adding a chunk encodes only the new text; corpus gen bump reuses payloads', async () => {
    const { cache } = await freshInitial('s03');
    const records = makeRecords();
    records.push({ itemId: 'i4', chunkId: 'c4', ordinal: 0, text: 'delta text' });
    const counter = { calls: 0, batches: [] };
    const res = await cache.build({
      records, corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(res.stats.encodedTexts, 1);
    assert.equal(res.stats.reusedEntries, 3);
    assert.equal(res.stats.activeEntries, 4);
    const counter2 = { calls: 0, batches: [] };
    const bumped = await cache.build({
      records, corpus: { contentGen: 2, tombstoneSeq: 5 }, embedBatch: makeEmbedBatch(counter2),
    });
    assert.equal(bumped.ok, true);
    assert.equal(bumped.stats.encodedTexts, 0);
    assert.equal(bumped.stats.reusedPayloads, 4);
    assert.equal(bumped.stats.reusedEntries, 0);
    assert.equal(counter2.calls, 0);
    const manifest = JSON.parse(fs.readFileSync(path.join(cache.directory, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.corpus, { contentGen: 2, tombstoneSeq: 5 });
    assert.ok(manifest.entries.every((e) => e.contentGen === 2 && e.tombstoneSeq === 5));
  });

  await scenario('04 delete removes entry immediately and prunes old vector residue', async () => {
    const { cache, dir } = await freshInitial('s04');
    const records = makeRecords().filter((r) => r.chunkId !== 'c3');
    const counter = { calls: 0, batches: [] };
    const res = await cache.build({
      records, corpus: { contentGen: 2, tombstoneSeq: 1 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.activeEntries, 2);
    assert.equal(res.stats.oldResidueRemoved, 1);
    const vectorFiles = fs.readdirSync(path.join(dir, 'vectors'));
    assert.equal(vectorFiles.length, 2);
    assert.ok(!res.snapshot.entries.some((e) => e.chunkId === 'c3'));
    const qv = await provider.embedQuery('gamma text');
    const q = cache.query(qv, { topK: 10, target: 'chunk' });
    assert.ok(!q.results.some((r) => r.chunkId === 'c3'));
  });

  await scenario('05 withdraw/tombstone immediate exclusion and removal on rebuild', async () => {
    const { cache, dir } = await freshInitial('s05');
    const updated = cache.applyCorpusUpdate({
      contentGen: 2, tombstoneSeq: 7, withdrawnItemIds: ['i1'], tombstonedChunkIds: ['c2'],
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.removed, 2);
    assert.equal(updated.activeEntries, 1);
    const qv1 = await provider.embedQuery('alpha text');
    const q1 = cache.query(qv1, { topK: 10, target: 'chunk' });
    assert.ok(!q1.results.some((r) => r.chunkId === 'c1'));
    const qv2 = await provider.embedQuery('beta text');
    const q2 = cache.query(qv2, { topK: 10, target: 'chunk' });
    assert.ok(!q2.results.some((r) => r.chunkId === 'c2'));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.entries.length, 3); // disk unchanged until rebuild commit
    const records = makeRecords().map((r) => {
      if (r.chunkId === 'c1') return { ...r, withdrawn: true, status: 'withdrawn' };
      if (r.chunkId === 'c2') return { ...r, tombstone: true };
      return r;
    });
    const counter = { calls: 0, batches: [] };
    const res = await cache.build({
      records, corpus: { contentGen: 2, tombstoneSeq: 7 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.activeEntries, 1);
    assert.equal(res.stats.encodedTexts, 0);
    assert.equal(res.snapshot.entries.length, 1);
    assert.equal(res.snapshot.entries[0].chunkId, 'c3');
  });

  await scenario('06 duplicate text shares one vector encode across entries', async () => {
    const dir = tempDir('s06');
    const cache = new VectorCache({ directory: dir, identity: baseIdentity });
    const counter = { calls: 0, batches: [] };
    const records = [
      { itemId: 'i1', chunkId: 'c1', ordinal: 0, text: 'identical passage' },
      { itemId: 'i2', chunkId: 'c2', ordinal: 0, text: 'identical passage' },
    ];
    const res = await cache.build({
      records, corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.encodedTexts, 1);
    assert.equal(res.stats.duplicateContents, 1);
    assert.equal(res.snapshot.entries.length, 2);
    assert.equal(res.snapshot.entries[0].vector, res.snapshot.entries[1].vector);
    const qv = await provider.embedQuery('identical passage');
    const deduped = cache.query(qv, { topK: 10, target: 'chunk', dedupeContent: true });
    assert.equal(deduped.results.length, 1);
    const all = cache.query(qv, { topK: 10, target: 'chunk', dedupeContent: false });
    assert.equal(all.results.length, 2);
  });

  await scenario('07 model switch invalidates cache and re-encodes all, cleaning residue', async () => {
    const { dir } = await freshInitial('s07');
    const stray = path.join(dir, 'vectors', 'old-residue.f32');
    fs.writeFileSync(stray, Buffer.alloc(32));
    const newIdentity = { ...baseIdentity, modelRevision: 'rev-2' };
    const cache2 = new VectorCache({ directory: dir, identity: newIdentity });
    assert.equal(cache2.load().ok, false);
    const counter = { calls: 0, batches: [] };
    const res = await cache2.build({
      records: makeRecords(), corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.identityInvalidated, true);
    assert.equal(res.stats.encodedTexts, 3);
    assert.ok(res.stats.oldResidueRemoved >= 4);
    assert.ok(!fs.existsSync(stray));
    assert.equal(res.manifest.identity.modelRevision, 'rev-2');
  });

  await scenario('08 chunking change invalidates cache; pipeline version affects combined keys', async () => {
    const { dir } = await freshInitial('s08');
    const newIdentity = { ...baseIdentity, chunkingVersion: 'chunk-v2' };
    const cache2 = new VectorCache({ directory: dir, identity: newIdentity });
    const counter = { calls: 0, batches: [] };
    const res = await cache2.build({
      records: makeRecords(), corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.identityInvalidated, true);
    assert.equal(res.stats.encodedTexts, 3);
    assert.equal(res.manifest.identity.chunkingVersion, 'chunk-v2');
    const k1 = computeEntryKey({ identity: baseIdentity, contentGen: 1, tombstoneSeq: 0, itemId: 'i1', chunkId: 'c1', contentHash: 'h' });
    const k2 = computeEntryKey({ identity: { ...baseIdentity, embeddingPipelineVersion: 'pipeline-v2' }, contentGen: 1, tombstoneSeq: 0, itemId: 'i1', chunkId: 'c1', contentHash: 'h' });
    const k3 = computeEntryKey({ identity: baseIdentity, contentGen: 2, tombstoneSeq: 0, itemId: 'i1', chunkId: 'c1', contentHash: 'h' });
    const k4 = computeEntryKey({ identity: baseIdentity, contentGen: 1, tombstoneSeq: 1, itemId: 'i1', chunkId: 'c1', contentHash: 'h' });
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);
    assert.notEqual(k1, k4);
    const v1 = computeVectorKey({ identity: baseIdentity, contentHash: 'h' });
    const v2 = computeVectorKey({ identity: { ...baseIdentity, embeddingPipelineVersion: 'pipeline-v2' }, contentHash: 'h' });
    assert.notEqual(v1, v2);
  });

  await scenario('09 manifest corruption is detected and recovered by rebuild', async () => {
    const { cache, dir } = await freshInitial('s09');
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{ definitely broken json', 'utf8');
    const inspected = cache.inspectManifest();
    assert.equal(inspected.ok, false);
    assert.equal(inspected.code, 'manifest_corrupt_json');
    const loaded = cache.load();
    assert.equal(loaded.ok, false);
    assert.equal(loaded.code, 'manifest_corrupt_json');
    const counter = { calls: 0, batches: [] };
    const res = await cache.build({
      records: makeRecords(), corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.manifestRecovered, true);
    assert.equal(res.stats.encodedTexts, 3);
    assert.equal(res.committed, true);
    const backups = fs.readdirSync(dir).filter((n) => n.startsWith('manifest.corrupt-'));
    assert.ok(backups.length >= 1);
    assert.equal(cache.load().ok, true);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.entries.length, 3);
  });

  await scenario('10 corrupt vector file is identified and only that entry is re-encoded', async () => {
    const { cache, dir } = await freshInitial('s10');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const target = manifest.entries.find((e) => e.chunkId === 'c2');
    const file = path.join(dir, 'vectors', target.vectorFile);
    const bytes = fs.readFileSync(file);
    bytes[0] ^= 0xff;
    fs.writeFileSync(file, bytes);
    const inspected = cache.inspectManifest();
    assert.equal(inspected.ok, true);
    assert.equal(inspected.invalidEntries.length, 1);
    assert.equal(inspected.invalidEntries[0].code, 'vector_checksum_mismatch');
    const loaded = cache.load();
    assert.equal(loaded.ok, true);
    assert.equal(loaded.snapshot.entries.length, 2);
    assert.equal(loaded.invalidEntries.length, 1);
    const counter = { calls: 0, batches: [] };
    const res = await cache.build({
      records: makeRecords(), corpus: { contentGen: 1, tombstoneSeq: 0 }, embedBatch: makeEmbedBatch(counter),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.manifestRecovered, true);
    assert.equal(res.stats.encodedTexts, 1);
    assert.equal(res.stats.reusedEntries, 2);
    assert.deepEqual(counter.batches[0], ['beta text']);
    assert.equal(cache.inspectManifest().invalidEntries.length, 0);
  });

  await scenario('11 interrupted/failed build never replaces a valid manifest or snapshot', async () => {
    const { cache, dir } = await freshInitial('s11');
    const manifestBefore = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    const oldSnapshot = cache.snapshot;
    const records = makeRecords();
    records[0] = { ...records[0], text: 'alpha changed' };
    // 11a: embedding failure.
    const failedEmbed = await cache.build({
      records, corpus: { contentGen: 2, tombstoneSeq: 1 },
      embedBatch: async () => { throw new Error('simulated model failure'); },
    });
    assert.equal(failedEmbed.ok, false);
    assert.equal(failedEmbed.committed, false);
    assert.equal(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'), manifestBefore);
    assert.equal(cache.snapshot, oldSnapshot);
    // 11b: interruption right before commit after temp files were written.
    const failedCommit = await cache.build({
      records, corpus: { contentGen: 2, tombstoneSeq: 1 },
      embedBatch: makeEmbedBatch({ calls: 0, batches: [] }),
      onBeforeCommit: () => { throw new Error('simulated crash before commit'); },
    });
    assert.equal(failedCommit.ok, false);
    assert.equal(failedCommit.committed, false);
    assert.equal(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'), manifestBefore);
    assert.equal(cache.snapshot, oldSnapshot);
    const leftovers = fs.readdirSync(path.join(dir, 'vectors')).filter((n) => n.includes('.tmp-'));
    assert.equal(leftovers.length, 0);
    assert.equal(cache.load().ok, true);
    const qvOld = await provider.embedQuery('alpha text');
    const oldQuery = cache.query(qvOld, { topK: 1, target: 'chunk' });
    assert.equal(oldQuery.results[0].chunkId, 'c1');
    // Subsequent successful build commits.
    const ok = await cache.build({
      records, corpus: { contentGen: 2, tombstoneSeq: 1 }, embedBatch: makeEmbedBatch({ calls: 0, batches: [] }),
    });
    assert.equal(ok.ok, true);
    assert.equal(cache.snapshot.entries[0].text === undefined, true);
  });

  await scenario('12 concurrent query during build sees old consistent snapshot, then new snapshot', async () => {
    const { cache } = await freshInitial('s12');
    const oldSnapshot = cache.snapshot;
    const oldVecC1 = oldSnapshot.entries.find((e) => e.chunkId === 'c1').vector;
    const records = makeRecords();
    records[0] = { ...records[0], text: 'alpha replaced completely' };
    let duringBuild = null;
    let duringBuildSnapshot = null;
    const qOld = await provider.embedQuery('alpha text');
    const buildPromise = cache.build({
      records, corpus: { contentGen: 2, tombstoneSeq: 1 },
      embedBatch: async (texts) => {
        await new Promise((r) => setTimeout(r, 10));
        duringBuildSnapshot = cache.snapshot;
        duringBuild = cache.query(qOld, { topK: 1, target: 'chunk' });
        return Promise.all(texts.map((t) => provider.embedQuery(t)));
      },
    });
    const result = await buildPromise;
    assert.equal(result.ok, true);
    assert.equal(duringBuild.ok, true);
    assert.equal(duringBuild.results[0].chunkId, 'c1');
    assert.equal(duringBuildSnapshot, oldSnapshot);
    assert.notEqual(cache.snapshot, oldSnapshot);
    const newVecC1 = cache.snapshot.entries.find((e) => e.chunkId === 'c1').vector;
    assert.notDeepEqual([...newVecC1], [...oldVecC1]);
    const qNew = await provider.embedQuery('alpha replaced completely');
    const after = cache.query(qNew, { topK: 1, target: 'chunk' });
    assert.equal(after.results[0].chunkId, 'c1');
    // In-flight old snapshot remains valid after swap.
    const oldAfterSwap = cache.query(qOld, { topK: 1, target: 'chunk', snapshot: oldSnapshot });
    assert.equal(oldAfterSwap.results[0].chunkId, 'c1');
  });
} finally {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log(`vector-cache scenarios: ${checks}/12 passed`);
if (checks !== 12) process.exitCode = 1;
const reportArgIdx = process.argv.indexOf('--report');
const reportTarget = reportArgIdx >= 0 && process.argv[reportArgIdx + 1]
  ? process.argv[reportArgIdx + 1] : process.env.RETRIEVAL_LAB_CACHE_REPORT;
if (reportTarget) {
  const reportPath = path.resolve(reportTarget);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify({
    schemaVersion: 'ta01-vector-cache-scenarios-1',
    generatedAt: new Date().toISOString(),
    note: 'Deterministic fixture vectors are used only for cache algorithm/unit scenarios, NOT retrieval quality evidence. Formal Corpus storage format is unchanged (side-car manifest + Float32 vector files).',
    identityFields: ['contentGen', 'tombstoneSeq', 'itemId', 'chunkId', 'contentHash', 'modelId', 'modelRevision', 'dimensions', 'normalization', 'chunkingVersion', 'embeddingPipelineVersion'],
    scenarios: scenarioRecords,
    passed: checks,
    total: 12,
  }, null, 2) + '\n', 'utf8');
}
