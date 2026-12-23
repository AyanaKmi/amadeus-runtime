// Deterministic lifecycle tests for labs/embedding client + worker using a fake worker child.
// These tests do NOT claim real semantic quality; real model tests live in embedding-lab-real-model.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmbeddingWorker } from '../labs/embedding/src/client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_WORKER = path.join(HERE, '..', 'labs', 'embedding', 'fixtures', 'fake-worker.mjs');
const REAL_WORKER = path.join(HERE, '..', 'labs', 'embedding', 'src', 'worker.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeFake(overrides = {}) {
  return createEmbeddingWorker({
    workerScript: FAKE_WORKER,
    idleUnloadMs: 0,
    batchSize: 2,
    requestTimeoutMs: 5000,
    ...overrides,
  });
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 25) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return false;
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('lifecycle: initialize, embedQuery/embedDocuments, status, dispose (fake worker)', async () => {
  const client = makeFake();
  try {
    const init = await client.initialize();
    assert.equal(init.model.dimensions, 4);
    assert.equal(init.pid > 0, true);

    const query = await client.embedQuery('hello world');
    assert.ok(query instanceof Float32Array);
    assert.equal(query.length, 4);
    assert.ok(Math.abs(Math.hypot(...query) - 1) < 1e-6);

    const asArray = await client.embedQuery('hello world', { vectorType: 'array' });
    assert.ok(Array.isArray(asArray));
    assert.deepEqual(Array.from(query), Array.from(Float32Array.from(asArray)));

    const docs = await client.embedDocuments(['doc one', 'doc two', 'doc three']);
    assert.equal(docs.length, 3);
    assert.ok(docs.every((v) => v instanceof Float32Array && v.length === 4));
    const docsAgain = await client.embedDocuments(['doc one', 'doc two', 'doc three']);
    assert.deepEqual(Array.from(docs[0]), Array.from(docsAgain[0]));
    assert.notDeepEqual(Array.from(docs[0]), Array.from(await client.embedQuery('doc one')));

    const status = await client.status();
    assert.equal(status.state, 'ready');
    assert.equal(status.loaded, true);
    assert.equal(status.loadCount, 1);
    assert.equal(status.childAlive, true);

    const pid = status.pid;
    const disposed = await client.dispose();
    assert.equal(disposed.ok, true);
    assert.equal(disposed.remainingChild, false);
    assert.equal(disposed.graceful, true);
    await waitFor(() => !pidAlive(pid), 1000);
    const after = await client.status();
    assert.equal(after.state, 'disposed');
    assert.equal(after.loaded, false);
    await assert.rejects(() => client.embedQuery('after dispose'), (error) => error.code === 'DISPOSED');
  } finally {
    await client.dispose();
  }
});

test('lazy load: embed before initialize loads once; concurrent initialize deduped', async () => {
  const client = makeFake({
    workerConfig: { fakeLoadDelayMs: 160 },
    idleUnloadMs: 0,
  });
  try {
    const [a, b] = await Promise.all([client.initialize(), client.initialize()]);
    assert.equal(a.pid, b.pid);
    const status = await client.status();
    assert.equal(status.loaded, true);
    assert.equal(status.loadCount, 1);

    const lazy = makeFake({ workerConfig: { fakeLoadDelayMs: 80 } });
    try {
      const vector = await lazy.embedQuery('lazy load query');
      assert.equal(vector.length, 4);
      const lazyStatus = await lazy.status();
      assert.equal(lazyStatus.loaded, true);
      assert.equal(lazyStatus.loadCount, 1);
    } finally {
      await lazy.dispose();
    }
  } finally {
    await client.dispose();
  }
});

test('input validation and non-finite output are structured errors', async () => {
  const client = makeFake();
  try {
    await assert.rejects(() => client.embedQuery(''), (e) => e.code === 'EMPTY_INPUT');
    await assert.rejects(() => client.embedQuery('   '), (e) => e.code === 'EMPTY_INPUT');
    await assert.rejects(() => client.embedQuery(null), (e) => e.code === 'INVALID_INPUT');
    await assert.rejects(() => client.embedDocuments([]), (e) => e.code === 'EMPTY_INPUT');
    await assert.rejects(() => client.embedDocuments('not-an-array'), (e) => e.code === 'INVALID_INPUT');
    await assert.rejects(() => client.embedDocuments(['ok', '']), (e) => e.code === 'EMPTY_INPUT');
    const tooLongClient = makeFake({ maxInputChars: 5 });
    try {
      await assert.rejects(() => tooLongClient.embedQuery('123456'), (e) => e.code === 'INPUT_TOO_LONG');
    } finally {
      await tooLongClient.dispose();
    }
    await assert.rejects(
      () => client.embedQuery('__NONFINITE__'),
      (e) => e.code === 'MODEL_OUTPUT_INVALID',
    );
    // Worker remains usable after rejecting a bad model output.
    const good = await client.embedQuery('valid after nonfinite');
    assert.equal(good.length, 4);
    assert.ok(good.every((v) => Number.isFinite(v)));
  } finally {
    await client.dispose();
  }
});

test('bounded queue: excess concurrent requests fail with QUEUE_FULL', async () => {
  const client = makeFake({ maxQueue: 2, requestTimeoutMs: 5000 });
  try {
    await client.initialize();
    const controller1 = new AbortController();
    const controller2 = new AbortController();
    const hang1 = client.embedQuery('__HANG__ one', { signal: controller1.signal });
    const hang2 = client.embedQuery('__HANG__ two', { signal: controller2.signal });
    await sleep(40);
    await assert.rejects(
      () => client.embedQuery('overflow request'),
      (e) => e.code === 'QUEUE_FULL',
    );
    controller1.abort();
    controller2.abort();
    await assert.rejects(() => hang1, (e) => e.code === 'CANCELLED');
    await assert.rejects(() => hang2, (e) => e.code === 'CANCELLED');
    await waitFor(async () => {
      const status = await client.status();
      return status.queueDepth === 0 && status.inFlight === null;
    }, 2000);
    const ok = await client.embedQuery('after queue drain');
    assert.equal(ok.length, 4);
  } finally {
    await client.dispose();
  }
});

test('timeout and cancellation are structured; worker stays usable', async () => {
  const client = makeFake({ requestTimeoutMs: 5000, batchSize: 1, workerConfig: { fakeBatchDelayMs: 60 } });
  try {
    await client.initialize();
    await assert.rejects(
      () => client.embedQuery('__HANG__ timeout', { timeoutMs: 120 }),
      (e) => e.code === 'TIMEOUT' && e.details?.method === 'embedQuery',
    );
    const afterTimeout = await client.embedQuery('works after timeout');
    assert.equal(afterTimeout.length, 4);

    const controller = new AbortController();
    const pending = client.embedDocuments(
      Array.from({ length: 8 }, (_, i) => `doc ${i}`),
      { signal: controller.signal },
    );
    await sleep(70);
    controller.abort();
    await assert.rejects(() => pending, (e) => e.code === 'CANCELLED');
    await waitFor(async () => {
      const status = await client.status();
      return status.queueDepth === 0 && status.inFlight === null;
    }, 3000);
    const afterCancel = await client.embedDocuments(['after cancel 1', 'after cancel 2']);
    assert.equal(afterCancel.length, 2);

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => client.embedQuery('never sent', { signal: preAborted.signal }),
      (e) => e.code === 'CANCELLED',
    );
  } finally {
    await client.dispose();
  }
});

test('crash recovery: in-flight rejects WORKER_CRASHED, next request respawns', async () => {
  const client = makeFake();
  try {
    await client.initialize();
    const firstStatus = await client.status();
    const oldPid = firstStatus.pid;
    await assert.rejects(
      () => client.embedQuery('__CRASH__'),
      (e) => e.code === 'WORKER_CRASHED' && e.details?.exitCode === 17,
    );
    await waitFor(() => !pidAlive(oldPid), 1000);
    const crashedStatus = await client.status();
    assert.equal(crashedStatus.state, 'crashed');
    assert.equal(crashedStatus.childAlive, false);
    assert.equal(crashedStatus.lastCrash?.code, 17);

    const recovered = await client.embedQuery('after crash');
    assert.equal(recovered.length, 4);
    const newStatus = await client.status();
    assert.equal(newStatus.state, 'ready');
    assert.equal(newStatus.loaded, true);
    assert.notEqual(newStatus.pid, oldPid);
    assert.equal(newStatus.loadCount, 1);
  } finally {
    await client.dispose();
  }
});

test('idle unload action=dispose keeps worker alive and unloads model', async () => {
  const client = makeFake({ idleUnloadMs: 120, idleUnloadAction: 'dispose' });
  try {
    await client.initialize();
    const pid = (await client.status()).pid;
    const ok = await waitFor(async () => {
      const status = await client.status();
      return status.childAlive === true && status.loaded === false;
    }, 2500);
    assert.equal(ok, true);
    const status = await client.status();
    assert.equal(status.childAlive, true);
    assert.equal(status.pid, pid);
    assert.equal(status.state, 'idle');
    assert.equal(status.unloadCount, 1);
    assert.equal(status.lastEvent?.event, 'modelUnloaded');
    const vector = await client.embedQuery('reload after idle dispose');
    assert.equal(vector.length, 4);
    const reloaded = await client.status();
    assert.equal(reloaded.loaded, true);
    assert.equal(reloaded.loadCount, 2);
  } finally {
    await client.dispose();
  }
});

test('idle unload action=exit releases child; next request respawns', async () => {
  const client = makeFake({ idleUnloadMs: 120, idleUnloadAction: 'exit' });
  try {
    await client.initialize();
    const oldPid = (await client.status()).pid;
    const ok = await waitFor(async () => {
      const status = await client.status();
      return status.childAlive === false && status.state !== 'disposed';
    }, 2500);
    assert.equal(ok, true);
    const idleStatus = await client.status();
    assert.equal(idleStatus.childAlive, false);
    assert.equal(idleStatus.lastEvent?.event, 'idleExit');
    await waitFor(() => !pidAlive(oldPid), 1000);
    const vector = await client.embedQuery('respawn after idle exit');
    assert.equal(vector.length, 4);
    const after = await client.status();
    assert.equal(after.childAlive, true);
    assert.notEqual(after.pid, oldPid);
    assert.equal(after.loaded, true);
    assert.equal(after.loadCount, 1);
  } finally {
    await client.dispose();
  }
});

test('real worker degrades with MODEL_NOT_FOUND when model directory is unavailable', async () => {
  const client = createEmbeddingWorker({
    workerScript: REAL_WORKER,
    modelDir: path.join(HERE, 'fixtures', 'does-not-exist-model-dir'),
    idleUnloadMs: 0,
    initTimeoutMs: 8000,
  });
  try {
    await assert.rejects(
      () => client.initialize(),
      (e) => e.code === 'MODEL_NOT_FOUND' && Array.isArray(e.details?.missing),
    );
    const status = await client.status();
    assert.equal(status.state, 'error');
    assert.equal(status.loaded, false);
    assert.equal(status.lastError?.code, 'MODEL_NOT_FOUND');
    await assert.rejects(
      () => client.embedQuery('still unavailable'),
      (e) => e.code === 'MODEL_NOT_FOUND',
    );
  } finally {
    const disposed = await client.dispose();
    assert.equal(disposed.ok, true);
    assert.equal(disposed.remainingChild, false);
  }
});

test('dispose is idempotent and terminates the child without orphans', async () => {
  const client = makeFake();
  await client.initialize();
  const pid = (await client.status()).pid;
  assert.equal(pidAlive(pid), true);
  const [d1, d2] = await Promise.all([client.dispose(), client.dispose()]);
  assert.equal(d1, d2);
  assert.equal(d1.ok, true);
  assert.equal(d1.remainingChild, false);
  await waitFor(() => !pidAlive(pid), 1000);
  assert.equal(pidAlive(pid), false);
  await assert.rejects(() => client.initialize(), (e) => e.code === 'DISPOSED');
  await assert.rejects(() => client.embedDocuments(['x']), (e) => e.code === 'DISPOSED');
});
