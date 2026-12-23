// Real local model tests for labs/embedding (reuses Phase 01 local multilingual-e5-small q8 ONNX).
// When the local model/runtime is unavailable these tests explicitly report SKIP/NOT_RUN (never fake vectors).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmbeddingWorker } from '../labs/embedding/src/client.mjs';
import {
  checkModelFiles,
  checkRuntimeFiles,
  disposeModel,
  encodeTexts,
  loadEmbeddingModel,
} from '../labs/embedding/src/model-runtime.mjs';
import { resolvePaths } from '../labs/embedding/src/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const paths = resolvePaths();
const modelCheck = checkModelFiles(paths);
const runtimeCheck = checkRuntimeFiles(paths);
const THREAD_COUNT = Number(process.env.TA01_D05_THREAD_COUNT || 6);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const cosine = (a, b) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
};
const maxAbsDiff = (a, b) => {
  let max = 0;
  for (let i = 0; i < a.length; i += 1) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
};
const norm = (v) => Math.hypot(...v);
const allFinite = (v) => Array.from(v).every((x) => Number.isFinite(x));
const pidAlive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitFor(predicate, timeoutMs = 5000, stepMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return false;
}
function client(overrides = {}) {
  return createEmbeddingWorker({ threadCount: THREAD_COUNT, idleUnloadMs: 0, ...overrides });
}

const SEMANTIC_SAMPLES = [
  {
    id: 'en',
    query: 'how to reset the router password',
    related: 'To reset the router password, press the reset button on the back for ten seconds.',
    unrelated: 'The weather in Tokyo is sunny and warm today.',
  },
  {
    id: 'zh',
    query: '如何重置路由器密码',
    related: '长按路由器背面的复位键十秒即可重置路由器密码。',
    unrelated: '今天东京天气晴朗，气温二十五度。',
  },
  {
    id: 'ja',
    query: 'ルーターのパスワードをリセットする方法',
    related: 'ルーター背面のリセットボタンを10秒間押すとパスワードが初期化されます。',
    unrelated: '今日の東京は晴れて暖かいです。',
  },
  {
    id: 'cross-zh-en',
    query: '如何重置路由器密码',
    related: 'To reset the router password, press the reset button on the back for ten seconds.',
    unrelated: 'The weather in Tokyo is sunny and warm today.',
  },
];
const IDENTIFIER_SAMPLES = [
  {
    id: 'node-sqlite',
    query: 'node:sqlite 最低 Node 版本',
    related: 'Amadeus 运行时要求 Node.js >= 22.5.0，node:sqlite 模块在 Node.js 22.5.0 引入。',
    unrelated: 'PostgreSQL 16 requires Python 3.11 and listens on port 5432.',
  },
  {
    id: 'module-not-found',
    query: 'ERR_MODULE_NOT_FOUND',
    related: 'Node.js throws ERR_MODULE_NOT_FOUND when an ESM import path does not exist.',
    unrelated: 'HTTP 404 means the requested resource was not found on the server.',
  },
];

if (!modelCheck.ok || !runtimeCheck.ok) {
  const reason = `NOT_RUN: local model/runtime unavailable (missing model: ${modelCheck.missing.join(', ') || 'none'}; missing runtime: ${runtimeCheck.missing.join(', ') || 'none'})`;
  console.log(`EMBEDDING_REAL_MODEL_TESTS=NOT_RUN ${reason}`);
  test('real model tests', { skip: reason }, () => {});
} else {
  test('real model: worker metadata, dimensions, norm, determinism, prefix and dispose', async () => {
    const worker = client();
    try {
      const init = await worker.initialize();
      assert.equal(init.model.modelId, 'Xenova/multilingual-e5-small');
      assert.equal(init.model.dimensions, 384);
      assert.equal(init.model.maxTokens, 512);
      assert.equal(init.model.pooling, 'mean');
      assert.equal(init.model.normalization, 'l2');
      assert.equal(init.model.queryPrefix, 'query: ');
      assert.equal(init.model.passagePrefix, 'passage: ');
      assert.match(init.model.quantization, /q8|INT8/i);
      assert.equal(init.model.revisionKnown, false);
      assert.ok(init.model.onnxBytes > 100 * 1024 * 1024);
      assert.ok(init.timings.modelLoadMs > 0);
      assert.equal(init.pid > 0, true);

      const q1 = await worker.embedQuery('hello world');
      const q2 = await worker.embedQuery('hello world');
      assert.ok(q1 instanceof Float32Array);
      assert.equal(q1.length, 384);
      assert.equal(allFinite(q1), true);
      assert.ok(Math.abs(norm(q1) - 1) < 1e-3, `norm=${norm(q1)}`);
      assert.ok(maxAbsDiff(q1, q2) < 1e-6);

      const [sameConcurrentA, sameConcurrentB] = await Promise.all([
        worker.embedQuery('并发相同文本'),
        worker.embedQuery('并发相同文本'),
      ]);
      assert.ok(maxAbsDiff(sameConcurrentA, sameConcurrentB) < 1e-6);

      const docs = await worker.embedDocuments(['doc one', '第二段文档', 'third document']);
      assert.equal(docs.length, 3);
      for (const vec of docs) {
        assert.equal(vec.length, 384);
        assert.equal(allFinite(vec), true);
        assert.ok(Math.abs(norm(vec) - 1) < 1e-3);
      }
      const passageSameText = (await worker.embedDocuments(['hello world']))[0];
      assert.ok(cosine(q1, passageSameText) < 0.999, 'query: and passage: prefixes must change the vector');

      const longText = `query: ${'跨语言混合检索与证据有效期。'.repeat(600)}`;
      const longVec = await worker.embedQuery(longText);
      assert.equal(longVec.length, 384);
      assert.equal(allFinite(longVec), true);
      assert.ok(Math.abs(norm(longVec) - 1) < 1e-3);

      const status = await worker.status();
      assert.equal(status.state, 'ready');
      assert.equal(status.loaded, true);
      assert.equal(status.loadCount, 1);
      assert.equal(status.model.dimensions, 384);
    } finally {
      const disposed = await worker.dispose();
      assert.equal(disposed.ok, true);
      assert.equal(disposed.remainingChild, false);
    }
  });

  test('real model: EN/ZH/JA semantic relevance and exact identifiers', async () => {
    const worker = client();
    try {
      await worker.initialize();
      for (const sample of SEMANTIC_SAMPLES) {
        const q = await worker.embedQuery(sample.query);
        const [related, unrelated] = await worker.embedDocuments([sample.related, sample.unrelated]);
        const simRel = cosine(q, related);
        const simUnrel = cosine(q, unrelated);
        assert.ok(
          simRel > simUnrel + 0.02,
          `${sample.id}: expected related > unrelated + 0.02, got related=${simRel.toFixed(4)} unrelated=${simUnrel.toFixed(4)}`,
        );
      }
      for (const sample of IDENTIFIER_SAMPLES) {
        const q = await worker.embedQuery(sample.query);
        const [related, unrelated] = await worker.embedDocuments([sample.related, sample.unrelated]);
        const simRel = cosine(q, related);
        const simUnrel = cosine(q, unrelated);
        assert.ok(
          simRel > simUnrel + 0.02,
          `${sample.id}: expected related > unrelated + 0.02, got related=${simRel.toFixed(4)} unrelated=${simUnrel.toFixed(4)}`,
        );
      }
    } finally {
      await worker.dispose();
    }
  });

  test('real model: truncation, batch stability, prefix direct match, pooling/attention mask', async () => {
    const longBase = 'cross-lingual document retrieval evidence expiry version conflict '.repeat(120);
    const longA = `${longBase} alpha-tail`;
    const longB = `${longBase} beta-tail`;
    const batchTexts = [
      'short text',
      'A medium length sentence about resetting the router password and checking network settings.',
      '长按路由器复位键十秒即可重置密码，然后重新配置无线网络。',
      '日本語のテキストで、ルーターの設定方法について説明します。',
      'short text',
      'Another paragraph with more tokens to force padding in a mixed-length batch, including node:sqlite and ERR_MODULE_NOT_FOUND identifiers.',
    ];
    const worker = client();
    let workerQuery;
    let workerPassage;
    let workerBatch;
    let longAWorker;
    let longBWorker;
    let batchSingles;
    let batchSize1;
    try {
      await worker.initialize();
      workerQuery = await worker.embedQuery('hello world');
      workerPassage = (await worker.embedDocuments(['hello world']))[0];
      workerBatch = await worker.embedDocuments(batchTexts);
      [longAWorker, longBWorker] = await worker.embedDocuments([longA, longB]);
      batchSingles = [];
      for (const text of batchTexts) batchSingles.push((await worker.embedDocuments([text]))[0]);
      batchSize1 = await worker.embedDocuments(batchTexts, { batchSize: 1 });
    } finally {
      await worker.dispose();
    }

    // Long inputs truncate at 512 tokens: same prefix + different tail => identical vector.
    assert.ok(longA.length > 7000);
    const pairMaxDiff = maxAbsDiff(longAWorker, longBWorker);
    assert.ok(pairMaxDiff < 1e-5, `expected truncated long pair identical, maxDiff=${pairMaxDiff}`);
    assert.equal(longAWorker.length, 384);
    assert.equal(allFinite(longAWorker), true);
    assert.ok(Math.abs(norm(longAWorker) - 1) < 1e-3);

    // Batch composition stability: padded batches differ slightly numerically on quantized ONNX,
    // so require high cosine (>=0.99) and bounded max-abs-diff, while duplicates inside a batch are identical.
    const cosineMin = Math.min(...batchTexts.map((_, i) => cosine(workerBatch[i], batchSingles[i])));
    const maxDiff = Math.max(...batchTexts.map((_, i) => maxAbsDiff(workerBatch[i], batchSingles[i])));
    assert.ok(cosineMin > 0.99, `batch stability cosine min=${cosineMin}`);
    assert.ok(maxDiff < 0.03, `batch stability maxDiff=${maxDiff}`);
    const sizeCosineMin = Math.min(...batchTexts.map((_, i) => cosine(batchSize1[i], workerBatch[i])));
    assert.ok(sizeCosineMin > 0.99, `batchSize1 vs 16 cosine min=${sizeCosineMin}`);
    assert.equal(maxAbsDiff(workerBatch[0], workerBatch[4]), 0, 'duplicate texts in same batch must match exactly');

    // Direct runtime reference: prefix vectors match exactly; manual attention-masked mean pooling matches.
    const direct = await loadEmbeddingModel({ threadCount: THREAD_COUNT, maxTokens: 512 });
    try {
      const directRaw = (await encodeTexts(direct, ['hello world'])).vectors[0];
      const directQuery = (await encodeTexts(direct, ['query: hello world'])).vectors[0];
      const directPassage = (await encodeTexts(direct, ['passage: hello world'])).vectors[0];
      assert.ok(maxAbsDiff(workerQuery, directQuery) < 1e-6, 'worker query prefix must match direct query: vector');
      assert.ok(maxAbsDiff(workerPassage, directPassage) < 1e-6, 'worker passage prefix must match direct passage: vector');
      assert.ok(cosine(directRaw, directQuery) < 0.999, 'prefix must differ from raw text');

      const prefixedBatch = batchTexts.map((t) => `passage: ${t}`);
      const tokenizerInputs = direct.extractor.tokenizer(prefixedBatch, { padding: true, truncation: true });
      const hiddenOut = await direct.extractor.model(tokenizerInputs);
      const hidden = hiddenOut.last_hidden_state ?? hiddenOut.logits;
      const mask = tokenizerInputs.attention_mask;
      const [batchN, seqLen, hiddenDim] = hidden.dims;
      const manual = [];
      for (let row = 0; row < batchN; row += 1) {
        const pooled = new Float32Array(hiddenDim);
        let count = 0;
        for (let pos = 0; pos < seqLen; pos += 1) {
          if (Number(mask.data[row * seqLen + pos]) === 0) continue;
          count += 1;
          const offset = (row * seqLen + pos) * hiddenDim;
          for (let col = 0; col < hiddenDim; col += 1) pooled[col] += hidden.data[offset + col];
        }
        let n = 0;
        for (let col = 0; col < hiddenDim; col += 1) {
          pooled[col] /= count;
          n += pooled[col] * pooled[col];
        }
        n = Math.sqrt(n);
        for (let col = 0; col < hiddenDim; col += 1) pooled[col] /= n;
        manual.push(pooled);
      }
      const manualCosineMin = Math.min(...manual.map((v, i) => cosine(v, workerBatch[i])));
      const manualMaxDiff = Math.max(...manual.map((v, i) => maxAbsDiff(v, workerBatch[i])));
      assert.ok(manualCosineMin > 0.99999, `attention mask mean pooling cosine min=${manualCosineMin}`);
      assert.ok(manualMaxDiff < 1e-4, `attention mask mean pooling maxDiff=${manualMaxDiff}`);

      const longTokens = direct.extractor.tokenizer([`passage: ${longA}`], { truncation: true, padding: false });
      assert.equal(longTokens.input_ids.dims[1], 512, 'long input must be truncated to 512 tokens');
    } finally {
      await disposeModel(direct);
    }
  });

  test('real model: idle unload dispose and exit actions reload successfully', async () => {
    const disposeClient = client({ idleUnloadMs: 450, idleUnloadAction: 'dispose' });
    try {
      await disposeClient.initialize();
      const loadedStatus = await disposeClient.status();
      assert.equal(loadedStatus.loaded, true);
      const pid = loadedStatus.pid;
      const unloaded = await waitFor(async () => {
        const status = await disposeClient.status();
        return status.childAlive === true && status.loaded === false;
      }, 6000);
      assert.equal(unloaded, true, 'expected idle dispose to unload model');
      const status = await disposeClient.status();
      assert.equal(status.lastEvent?.event, 'modelUnloaded');
      assert.equal(status.lastUnload?.disposed, true);
      assert.equal(status.lastUnload?.reason, 'idle');
      assert.equal(status.pid, pid);
      assert.equal(pidAlive(pid), true);
      const vec = await disposeClient.embedQuery('query after idle dispose');
      assert.equal(vec.length, 384);
      assert.equal(allFinite(vec), true);
      const reloaded = await disposeClient.status();
      assert.equal(reloaded.loaded, true);
      assert.equal(reloaded.loadCount, 2);
    } finally {
      await disposeClient.dispose();
    }

    const exitClient = client({ idleUnloadMs: 450, idleUnloadAction: 'exit' });
    try {
      await exitClient.initialize();
      const oldPid = (await exitClient.status()).pid;
      const exited = await waitFor(async () => {
        const status = await exitClient.status();
        return status.childAlive === false && status.state !== 'disposed';
      }, 6000);
      assert.equal(exited, true, 'expected idle exit to terminate child');
      const idleStatus = await exitClient.status();
      assert.equal(idleStatus.lastEvent?.event, 'idleExit');
      await waitFor(() => !pidAlive(oldPid), 1500);
      assert.equal(pidAlive(oldPid), false);
      const vec = await exitClient.embedQuery('query after idle exit');
      assert.equal(vec.length, 384);
      assert.equal(allFinite(vec), true);
      const after = await exitClient.status();
      assert.equal(after.childAlive, true);
      assert.notEqual(after.pid, oldPid);
      assert.equal(after.loaded, true);
      assert.equal(after.loadCount, 1);
    } finally {
      await exitClient.dispose();
    }
  });

  test('real worker degrades with MODEL_RUNTIME_MISSING when runtime directory is absent', async () => {
    const worker = createEmbeddingWorker({
      runtimeDir: path.join(HERE, 'fixtures', 'does-not-exist-runtime-dir'),
      modelDir: paths.modelDir,
      threadCount: THREAD_COUNT,
      idleUnloadMs: 0,
      initTimeoutMs: 8000,
    });
    try {
      await assert.rejects(() => worker.initialize(), (e) => e.code === 'MODEL_RUNTIME_MISSING');
      const status = await worker.status();
      assert.equal(status.state, 'error');
      assert.equal(status.loaded, false);
      assert.equal(status.lastError?.code, 'MODEL_RUNTIME_MISSING');
    } finally {
      const disposed = await worker.dispose();
      assert.equal(disposed.ok, true);
      assert.equal(disposed.remainingChild, false);
    }
  });
}
