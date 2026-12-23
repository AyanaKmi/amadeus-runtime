#!/usr/bin/env node
// Measured optimization experiments: thread count, batch size, input length, lazy/eager, idle unload.
// Serial execution, fresh worker per configuration. Writes output/embedding-lab/worker/optimization-experiments.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmbeddingWorker } from '../src/client.mjs';
import { disposeModel, loadEmbeddingModel, readJson } from '../src/model-runtime.mjs';
import { resolvePaths } from '../src/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const OUT_DIR = path.join(REPO_ROOT, 'output', 'embedding-lab', 'worker');
fs.mkdirSync(OUT_DIR, { recursive: true });

const round = (n, d = 2) => Number(Number(n).toFixed(d));
const BASE_THREAD_COUNT = Number(process.env.TA01_D05_THREAD_COUNT || 6);
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
};
const summary = (values) => ({
  runs: values.length,
  p50Ms: round(percentile(values, 50), 3),
  p95Ms: round(percentile(values, 95), 3),
  meanMs: round(values.reduce((a, b) => a + b, 0) / values.length, 3),
  minMs: round(Math.min(...values), 3),
  maxMs: round(Math.max(...values), 3),
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pidAlive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const QUERIES = [
  'how to reset the router password',
  '如何重置路由器密码',
  'ルーターのパスワードをリセットする方法',
  'node:sqlite minimum Node.js version',
  'ERR_MODULE_NOT_FOUND ESM import path',
  'token cache invalidation after model revision change',
  'evidence expiry conflict between document versions',
  '跨语言检索中的精确标识符保护',
];
const TOPICS = [
  'Router password reset instructions: press and hold the reset button on the back for ten seconds.',
  '长按路由器背面的复位键十秒即可重置路由器密码，然后重新配置无线网络。',
  'ルーターのリセットボタンを10秒間押すとパスワードが初期化されます。',
  'node:sqlite is available starting from Node.js 22.5.0 with a synchronous API.',
  'Amadeus 运行时要求 Node.js >= 22.5.0，并通过 dev-evidence 包装器执行验证命令。',
  'ERR_MODULE_NOT_FOUND is raised when an ESM import target does not exist.',
  'Token cache identity includes modelId, modelRevision, dimensions and normalization.',
  'Evidence admission checks lexical coverage, identifier coverage and dense/BM25 agreement.',
];
const makeDocs = (count, indexOffset = 0, suffix = '') => Array.from({ length: count }, (_, i) => {
  const idx = i + indexOffset;
  return `passage ${idx}: ${TOPICS[idx % TOPICS.length]} additional context ${idx} v${idx % 7}${suffix}`;
});

const paths = resolvePaths();
const transformersVersion = readJson(path.join(paths.runtimeNodeModules, '@huggingface', 'transformers', 'package.json')).version;
const onnxRuntimeVersion = readJson(paths.onnxRuntimePackage).version;

async function measureWorker({
  threadCount = BASE_THREAD_COUNT,
  batchSize = 16,
  docCount = 48,
  queries = QUERIES,
  queryRounds = 2,
  docs = null,
  dispose = true,
  idleUnloadMs = 0,
  idleUnloadAction = 'dispose',
}) {
  const client = createEmbeddingWorker({
    threadCount,
    batchSize,
    idleUnloadMs,
    idleUnloadAction,
    requestTimeoutMs: 60000,
  });
  const parentBaselineMB = round(process.memoryUsage().rss / 1048576, 2);
  try {
    const initStart = performance.now();
    const initInfo = await client.initialize();
    const coldLoadMs = round(performance.now() - initStart);
    const loadedStatus = await client.status();
    for (let i = 0; i < 2; i += 1) await client.embedQuery(queries[i % queries.length]);
    const latencies = [];
    for (let r = 0; r < queryRounds; r += 1) {
      for (const q of queries) {
        const t = performance.now();
        await client.embedQuery(q);
        latencies.push(performance.now() - t);
      }
    }
    const docsToUse = docs ?? makeDocs(docCount);
    for (let i = 0; i < 2; i += 1) await client.embedDocuments(docsToUse.slice(0, Math.min(4, docsToUse.length)));
    const batchStart = performance.now();
    const vectors = await client.embedDocuments(docsToUse, { batchSize });
    const batchWallMs = performance.now() - batchStart;
    const afterWork = await client.status();
    const result = {
      coldLoadMs,
      loadTimings: initInfo.timings,
      warmQuery: summary(latencies),
      documents: docsToUse.length,
      batchSize,
      batchWallMs: round(batchWallMs),
      documentsPerSecond: round(docsToUse.length / (batchWallMs / 1000), 2),
      vectorDimensions: vectors[0]?.length ?? null,
      parentRssBaselineMB: parentBaselineMB,
      parentRssAfterWorkMB: round(process.memoryUsage().rss / 1048576, 2),
      childRssLoadedMB: loadedStatus.memory?.rssMB ?? null,
      childRssAfterWorkMB: afterWork.memory?.rssMB ?? null,
      childPeakRssMB: afterWork.memory?.peakRssMB ?? null,
      processPeakMB: round(afterWork.memory?.peakRssMB ?? 0, 2),
    };
    if (dispose) {
      const pid = afterWork.pid;
      const disposeRes = await client.dispose();
      await sleep(80);
      result.dispose = {
        ...disposeRes,
        childAliveAfterDispose: pidAlive(pid),
        parentRssAfterDisposeMB: round(process.memoryUsage().rss / 1048576, 2),
      };
    }
    return result;
  } finally {
    if (dispose) await client.dispose();
  }
}

// --- 1. Thread count experiment --------------------------------------------
const threadRuns = [];
for (const threadCountOption of [1, 2, 4, 6, 12, null]) {
  const measured = await measureWorker({ threadCount: threadCountOption, batchSize: 16, docCount: 48 });
  threadRuns.push({
    threadCount: threadCountOption === null ? 'onnxruntime-default' : threadCountOption,
    requestedThreadCount: threadCountOption,
    coldLoadMs: measured.coldLoadMs,
    warmQueryP50Ms: measured.warmQuery.p50Ms,
    warmQueryP95Ms: measured.warmQuery.p95Ms,
    documentsPerSecond: measured.documentsPerSecond,
    batchWallMs: measured.batchWallMs,
    childRssLoadedMB: measured.childRssLoadedMB,
    childRssAfterWorkMB: measured.childRssAfterWorkMB,
    childPeakRssMB: measured.childPeakRssMB,
    parentRssBaselineMB: measured.parentRssBaselineMB,
    parentRssAfterWorkMB: measured.parentRssAfterWorkMB,
    parentRssAfterDisposeMB: measured.dispose?.parentRssAfterDisposeMB ?? null,
    childAliveAfterDispose: measured.dispose?.childAliveAfterDispose ?? null,
    loadTimings: measured.loadTimings,
  });
}

// --- 2. Batch size experiment (fixed threads) -------------------------------
const batchRuns = [];
for (const batchSize of [1, 4, 8, 16, 32, 64]) {
  const measured = await measureWorker({ threadCount: BASE_THREAD_COUNT, batchSize, docCount: 64, queryRounds: 1 });
  batchRuns.push({
    batchSize,
    documents: measured.documents,
    batchWallMs: measured.batchWallMs,
    documentsPerSecond: measured.documentsPerSecond,
    coldLoadMs: measured.coldLoadMs,
    warmQueryP50Ms: measured.warmQuery.p50Ms,
    warmQueryP95Ms: measured.warmQuery.p95Ms,
    childRssAfterWorkMB: measured.childRssAfterWorkMB,
    childPeakRssMB: measured.childPeakRssMB,
  });
}

// --- 3. Input length experiment --------------------------------------------
const lengthBase = 'cross-lingual retrieval evidence expiry conflict ';
const lengthTexts = [
  { label: 'short', text: 'router password reset' },
  { label: 'medium', text: lengthBase.repeat(8) },
  { label: 'long-under-512', text: lengthBase.repeat(40) },
  { label: 'over-512-truncated', text: lengthBase.repeat(180) },
];
const lengthRuns = [];
for (const entry of lengthTexts) {
  const docs = Array.from({ length: 8 }, (_, i) => `${entry.text} item ${i}`);
  const measured = await measureWorker({
    threadCount: BASE_THREAD_COUNT,
    batchSize: 8,
    queries: Array.from({ length: 4 }, () => entry.text),
    queryRounds: 2,
    docs,
  });
  lengthRuns.push({
    label: entry.label,
    chars: entry.text.length,
    docChars: docs[0].length,
    warmQueryP50Ms: measured.warmQuery.p50Ms,
    warmQueryP95Ms: measured.warmQuery.p95Ms,
    warmQueryMinMs: measured.warmQuery.minMs,
    documentsPerSecond: measured.documentsPerSecond,
    batchWallMs: measured.batchWallMs,
    childPeakRssMB: measured.childPeakRssMB,
    vectorDimensions: measured.vectorDimensions,
  });
}

// Exact tokenizer token counts (padding=false, truncation=true, max 512) for the length samples.
const direct = await loadEmbeddingModel({ threadCount: BASE_THREAD_COUNT, maxTokens: 512 });
const tokenCounts = {};
for (const entry of lengthTexts) {
  const encoded = direct.extractor.tokenizer([`query: ${entry.text}`], { truncation: true, padding: false });
  tokenCounts[entry.label] = encoded.input_ids.dims[1];
}
await disposeModel(direct);
for (const run of lengthRuns) run.tokensWithTruncation = tokenCounts[run.label] ?? null;

// --- 4. Lazy vs eager load --------------------------------------------------
const eagerClient = createEmbeddingWorker({ threadCount: BASE_THREAD_COUNT, batchSize: 16, idleUnloadMs: 0 });
const eagerStart = performance.now();
const eagerInit = await eagerClient.initialize();
const eagerInitMs = performance.now() - eagerStart;
const eagerFirstStart = performance.now();
await eagerClient.embedQuery('how to reset the router password');
const eagerFirstQueryMs = performance.now() - eagerFirstStart;
const eagerDispose = await eagerClient.dispose();

const lazyClient = createEmbeddingWorker({ threadCount: BASE_THREAD_COUNT, batchSize: 16, idleUnloadMs: 0 });
const lazyParentBefore = round(process.memoryUsage().rss / 1048576, 2);
const lazyStart = performance.now();
const lazyFirstVec = await lazyClient.embedQuery('how to reset the router password');
const lazyTimeToFirstVectorMs = performance.now() - lazyStart;
const lazyStatusAfter = await lazyClient.status();
const lazyDispose = await lazyClient.dispose();

const lazyVsEager = {
  eager: {
    initMs: round(eagerInitMs),
    firstQueryMs: round(eagerFirstQueryMs),
    totalToFirstVectorMs: round(eagerInitMs + eagerFirstQueryMs),
    loadTimings: eagerInit.timings,
    memoryAfterInit: eagerInit.memory,
    dispose: eagerDispose,
  },
  lazy: {
    parentRssBeforeMB: lazyParentBefore,
    timeToFirstVectorMs: round(lazyTimeToFirstVectorMs),
    timeToFirstVectorIncludes: 'child spawn + runtime import + model load + first inference',
    firstVectorDimensions: lazyFirstVec.length,
    childRssAfterFirstRequestMB: lazyStatusAfter.memory?.rssMB ?? null,
    childPeakRssMB: lazyStatusAfter.memory?.peakRssMB ?? null,
    loadCount: lazyStatusAfter.loadCount,
    dispose: lazyDispose,
  },
};

// --- 5. Idle unload: dispose model in-process vs exit worker ----------------
async function idleUnloadExperiment(action) {
  const client = createEmbeddingWorker({
    threadCount: BASE_THREAD_COUNT,
    batchSize: 16,
    idleUnloadMs: 900,
    idleUnloadAction: action,
  });
  try {
    await client.initialize();
    await client.embedQuery('how to reset the router password');
    await client.embedDocuments(makeDocs(16, 0));
    const loadedStatus = await client.status();
    const pidBefore = loadedStatus.pid;
    const childRssLoadedMB = loadedStatus.memory?.rssMB ?? null;
    const parentRssBeforeIdleMB = round(process.memoryUsage().rss / 1048576, 2);
    const waitStart = performance.now();
    let idleStatus = null;
    let idleWaitMs = null;
    while (performance.now() - waitStart < 8000) {
      await sleep(100);
      const st = await client.status();
      if (action === 'dispose' ? (!st.loaded && st.childAlive) : (!st.childAlive && st.state !== 'disposed')) {
        idleStatus = st;
        idleWaitMs = round(performance.now() - waitStart);
        break;
      }
    }
    const afterIdle = {
      action,
      idleWaitMs,
      event: idleStatus?.lastEvent?.event ?? null,
      childAliveAfterIdle: idleStatus?.childAlive ?? false,
      loadedAfterIdle: idleStatus?.loaded ?? null,
      childRssAfterIdleMB: idleStatus?.memory?.rssMB ?? null,
      childPeakBeforeIdleMB: childRssLoadedMB,
      workerReportedLastUnload: idleStatus?.lastUnload ?? null,
      parentRssBeforeIdleMB,
      parentRssAfterIdleMB: round(process.memoryUsage().rss / 1048576, 2),
      pidAliveAfterIdle: pidAlive(pidBefore),
    };
    const reloadStart = performance.now();
    const vec = await client.embedQuery('how to reset the router password');
    const reloadQueryMs = round(performance.now() - reloadStart);
    const reloadStatus = await client.status();
    const afterReload = {
      reloadQueryMs,
      vectorDimensions: vec.length,
      loaded: reloadStatus.loaded,
      state: reloadStatus.state,
      pidChanged: reloadStatus.pid !== pidBefore,
      loadCount: reloadStatus.loadCount,
      childRssMB: reloadStatus.memory?.rssMB ?? null,
    };
    return { ...afterIdle, afterReload, dispose: await client.dispose() };
  } finally {
    await client.dispose();
  }
}

const idleDispose = await idleUnloadExperiment('dispose');
const idleExit = await idleUnloadExperiment('exit');

const result = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  task: 'retrieval lab embedding worker optimization experiments',
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? null,
    totalMemoryGB: round(os.totalmem() / 1073741824, 2),
    transformersVersion,
    onnxruntimeNodeVersion: onnxRuntimeVersion,
    modelDir: paths.modelDir,
  },
  methodology: {
    serial: true,
    freshWorkerPerConfig: true,
    measuredOnly: true,
    syntheticDocs: true,
    batchChunking: 'embedDocuments splits into configured batchSize chunks; each chunk is one ONNX inference call',
    threadCountSetting: 'session_options.intraOpNumThreads=N, interOpNumThreads=1 (onnxruntime-node)',
    fixedModel: 'local Xenova/multilingual-e5-small q8 (INT8) ONNX; quantization variant comparison not possible locally',
  },
  quantization: {
    status: 'NOT_RUN',
    measuredLocal: {
      dtype: 'q8',
      quantization: 'INT8 q8 (onnx/model_quantized.onnx)',
      onnxBytes: fs.statSync(path.join(paths.modelDir, 'onnx', 'model_quantized.onnx')).size,
    },
    reason: 'Only onnx/model_quantized.onnx (q8) exists in the reused local cache; fp32/fp16 variants are not present and downloading new model files is prohibited by the task contract. No comparison numbers are fabricated.',
  },
  threadCount: { runs: threadRuns },
  batchSize: { runs: batchRuns },
  inputLength: { runs: lengthRuns, tokenCounts },
  lazyVsEager,
  idleUnload: { dispose: idleDispose, exit: idleExit },
  derivedFromMeasurements: {
    threadCountBestWarmP50: [...threadRuns]
      .filter((r) => typeof r.requestedThreadCount === 'number')
      .sort((a, b) => a.warmQueryP50Ms - b.warmQueryP50Ms)[0]?.threadCount ?? null,
    threadCountBestDocsPerSecond: [...threadRuns]
      .filter((r) => typeof r.requestedThreadCount === 'number')
      .sort((a, b) => b.documentsPerSecond - a.documentsPerSecond)[0]?.threadCount ?? null,
    batchSizeBestDocsPerSecond: [...batchRuns].sort((a, b) => b.documentsPerSecond - a.documentsPerSecond)[0]?.batchSize ?? null,
    baseThreadCountForNonThreadExperiments: BASE_THREAD_COUNT,
    note: 'Derived selections are computed from the recorded serial runs in this file; rerun to refresh on a different host.',
  },
};

fs.writeFileSync(path.join(OUT_DIR, 'optimization-experiments.json'), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({
  ok: true,
  output: 'output/embedding-lab/worker/optimization-experiments.json',
  threadCount: threadRuns,
  batchSize: batchRuns,
  inputLength: lengthRuns,
  lazyVsEager,
  idleDispose,
  idleExit,
}, null, 2));
