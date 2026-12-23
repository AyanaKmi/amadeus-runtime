#!/usr/bin/env node
// Real local model verification: environment, model identity, correctness samples.
// Writes output/embedding-lab/{environment/environment.json,models/model-identity.json,models/correctness.json}.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmbeddingWorker } from '../src/client.mjs';
import {
  disposeModel,
  encodeTexts,
  inspectModelFiles,
  loadEmbeddingModel,
  readJson,
} from '../src/model-runtime.mjs';
import { resolvePaths } from '../src/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const OUT_ROOT = path.join(REPO_ROOT, 'output', 'embedding-lab');
const envDir = path.join(OUT_ROOT, 'environment');
const modelsDir = path.join(OUT_ROOT, 'models');
fs.mkdirSync(envDir, { recursive: true });
fs.mkdirSync(modelsDir, { recursive: true });

const THREAD_COUNT = Number(process.env.TA01_D05_THREAD_COUNT || 6);
const round = (n, d = 4) => Number(Number(n).toFixed(d));
const rssMB = () => round(process.memoryUsage().rss / 1048576, 2);

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function maxAbsDiff(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; i += 1) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

function vectorStats(v) {
  let finite = true;
  let norm = 0;
  for (let i = 0; i < v.length; i += 1) {
    if (!Number.isFinite(v[i])) finite = false;
    norm += v[i] * v[i];
  }
  return {
    dimensions: v.length,
    allFinite: finite,
    norm: round(Math.sqrt(norm), 6),
    isFloat32Array: v instanceof Float32Array,
  };
}

const paths = resolvePaths();
const inspected = inspectModelFiles(paths);
const runtimeTransformersPackage = readJson(path.join(paths.runtimeNodeModules, '@huggingface', 'transformers', 'package.json'));
const runtimeOnnxPackage = readJson(paths.onnxRuntimePackage);

// --- Environment report -----------------------------------------------------
const modelHashes = {};
for (const file of inspected.files) {
  const full = path.join(paths.modelDir, file.relativePath);
  modelHashes[file.relativePath] = { bytes: file.bytes, sha256: sha256File(full) };
}
const environment = {
  generatedAt: new Date().toISOString(),
  task: 'retrieval lab / Agent D (Embedding worker & ONNX runtime)',
  host: {
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    osRelease: os.release(),
    arch: process.arch,
    cpuModel: os.cpus()[0]?.model ?? null,
    cpuCount: os.cpus().length,
    totalMemoryGB: round(os.totalmem() / 1073741824, 2),
    freeMemoryGB: round(os.freemem() / 1073741824, 2),
    processBaselineRssMB: rssMB(),
  },
  runtime: {
    runtimeDir: paths.runtimeDir,
    transformersEntry: paths.transformersEntry,
    transformersVersion: runtimeTransformersPackage.version,
    onnxruntimeNodeVersion: runtimeOnnxPackage.version,
    packageJsonVersion: readJson(path.join(paths.runtimeDir, 'package.json')).dependencies['@huggingface/transformers'],
    reusedLocalRuntime: true,
    installedIntoRepo: false,
  },
  model: {
    modelId: paths.modelId,
    modelDir: paths.modelDir,
    modelCacheDir: paths.modelCacheDir,
    allowRemoteModelsConfigured: false,
    files: modelHashes,
    diskBytes: inspected.diskBytes,
    onnxBytes: inspected.onnxBytes,
    tokenizerBytes: inspected.tokenizerBytes,
    config: inspected.config,
    tokenizerConfig: inspected.tokenizerConfig,
    modelMaxTokens: inspected.modelMaxTokens,
    hiddenSize: inspected.hiddenSize,
  },
  notes: [
    'Model and runtime are reused read-only from runtime/node-inference; nothing was downloaded.',
    'Remote model loading is disabled (env.allowRemoteModels=false, env.allowLocalModels=true).',
    'Snapshot has no revision metadata file, so revision is reported as local-cache (not a fabricated HF commit).',
  ],
};
fs.writeFileSync(path.join(envDir, 'environment.json'), `${JSON.stringify(environment, null, 2)}\n`);

// --- Real worker correctness samples ---------------------------------------
const SAMPLES = {
  semantic: [
    {
      id: 'en-router',
      language: 'en',
      query: 'how to reset the router password',
      related: 'To reset the router password, press the reset button on the back for ten seconds.',
      unrelated: 'The weather in Tokyo is sunny and warm today.',
    },
    {
      id: 'zh-router',
      language: 'zh',
      query: '如何重置路由器密码',
      related: '长按路由器背面的复位键十秒即可重置路由器密码。',
      unrelated: '今天东京天气晴朗，气温二十五度。',
    },
    {
      id: 'ja-router',
      language: 'ja',
      query: 'ルーターのパスワードをリセットする方法',
      related: 'ルーター背面のリセットボタンを10秒間押すとパスワードが初期化されます。',
      unrelated: '今日の東京は晴れて暖かいです。',
    },
    {
      id: 'cross-zh-query-en-passage',
      language: 'zh->en',
      query: '如何重置路由器密码',
      related: 'To reset the router password, press the reset button on the back for ten seconds.',
      unrelated: 'The weather in Tokyo is sunny and warm today.',
    },
  ],
  identifiers: [
    {
      id: 'node-sqlite-version',
      query: 'node:sqlite 最低 Node 版本',
      related: 'Amadeus 运行时要求 Node.js >= 22.5.0，node:sqlite 模块在 Node.js 22.5.0 引入。',
      unrelated: 'PostgreSQL 16 requires Python 3.11 and listens on port 5432.',
    },
    {
      id: 'esm-error-code',
      query: 'ERR_MODULE_NOT_FOUND',
      related: 'Node.js throws ERR_MODULE_NOT_FOUND when an ESM import path does not exist.',
      unrelated: 'HTTP 404 means the requested resource was not found on the server.',
    },
    {
      id: 'exact-token-repeat',
      query: 'ERR_MODULE_NOT_FOUND ESM import path',
      related: 'ERR_MODULE_NOT_FOUND ESM import path resolution error for missing module files.',
      unrelated: 'The restaurant menu includes soup, salad, pasta and dessert.',
    },
  ],
};

const longBase = 'cross-lingual document retrieval evidence expiry version conflict '.repeat(120); // > 512 tokens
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

const worker = createEmbeddingWorker({ threadCount: THREAD_COUNT, idleUnloadMs: 0 });
const initStart = performance.now();
const initInfo = await worker.initialize();
const initMs = performance.now() - initStart;

const queryVectors = {};
const docVectors = {};
const record = (label, vector) => {
  queryVectors[label] = Array.from(vector);
  return vector;
};

record('hello-world', await worker.embedQuery('hello world'));
record('long-query', await worker.embedQuery(`query length test ${longA}`));
const repeatedHello = await worker.embedQuery('hello world');
record('same-text-second', repeatedHello);

for (const sample of SAMPLES.semantic) {
  record(`semantic:${sample.id}:query`, await worker.embedQuery(sample.query));
  const [relatedVec, unrelatedVec] = await worker.embedDocuments([sample.related, sample.unrelated]);
  docVectors[`semantic:${sample.id}:related`] = Array.from(relatedVec);
  docVectors[`semantic:${sample.id}:unrelated`] = Array.from(unrelatedVec);
}
for (const sample of SAMPLES.identifiers) {
  record(`identifier:${sample.id}:query`, await worker.embedQuery(sample.query));
  const [relatedVec, unrelatedVec] = await worker.embedDocuments([sample.related, sample.unrelated]);
  docVectors[`identifier:${sample.id}:related`] = Array.from(relatedVec);
  docVectors[`identifier:${sample.id}:unrelated`] = Array.from(unrelatedVec);
}

const helloDocVec = (await worker.embedDocuments(['hello world']))[0];
docVectors['hello-world'] = Array.from(helloDocVec);
const [longVecA, longVecB] = await worker.embedDocuments([longA, longB]);
docVectors.longA = Array.from(longVecA);
docVectors.longB = Array.from(longVecB);

const batchFull = await worker.embedDocuments(batchTexts);
const batchSingles = [];
for (const text of batchTexts) batchSingles.push((await worker.embedDocuments([text]))[0]);
const batchSize1 = await worker.embedDocuments(batchTexts, { batchSize: 1 });
const batchSize16 = await worker.embedDocuments(batchTexts, { batchSize: 16 });
const workerStatusBeforeDispose = await worker.status();
const workerDispose = await worker.dispose();

// --- Direct runtime reference checks (same process after worker disposal) ---
const direct = await loadEmbeddingModel({ threadCount: THREAD_COUNT, maxTokens: 512 });
const directRaw = (await encodeTexts(direct, ['hello world'])).vectors[0];
const directQuery = (await encodeTexts(direct, ['query: hello world'])).vectors[0];
const directPassage = (await encodeTexts(direct, ['passage: hello world'])).vectors[0];

// Manual mean pooling with attention mask on a padded mixed-length batch.
const prefixedBatch = batchTexts.map((t) => `passage: ${t}`);
const tokenizerInputs = direct.extractor.tokenizer(prefixedBatch, { padding: true, truncation: true });
const hiddenOut = await direct.extractor.model(tokenizerInputs);
const hidden = hiddenOut.last_hidden_state ?? hiddenOut.logits;
const attentionMask = tokenizerInputs.attention_mask;
const [batchN, seqLen, hiddenDim] = hidden.dims;
const manualPooled = [];
for (let row = 0; row < batchN; row += 1) {
  const pooled = new Float32Array(hiddenDim);
  let tokenCount = 0;
  for (let pos = 0; pos < seqLen; pos += 1) {
    const maskValue = Number(attentionMask.data[row * seqLen + pos]);
    if (maskValue === 0) continue;
    tokenCount += 1;
    const offset = (row * seqLen + pos) * hiddenDim;
    for (let col = 0; col < hiddenDim; col += 1) pooled[col] += hidden.data[offset + col];
  }
  let norm = 0;
  for (let col = 0; col < hiddenDim; col += 1) {
    pooled[col] /= tokenCount;
    norm += pooled[col] * pooled[col];
  }
  norm = Math.sqrt(norm);
  for (let col = 0; col < hiddenDim; col += 1) pooled[col] /= norm;
  manualPooled.push(pooled);
}
const directPipelineBatch = (await encodeTexts(direct, prefixedBatch)).vectors;

// Truncation token count proof on the long string.
const longTokens = direct.extractor.tokenizer([`passage: ${longA}`], { truncation: true, padding: false });
const longTokenCount = longTokens.input_ids.dims[1];

// Single (unpadded) vs batched padded reference stability.
const directSingleShort = (await encodeTexts(direct, ['passage: short text'])).vectors[0];
const directDirectDiff = maxAbsDiff(directRaw, directQuery);
const directDispose = await disposeModel(direct);

// --- Correctness assembly ---------------------------------------------------
const semanticResults = SAMPLES.semantic.map((sample) => {
  const q = queryVectors[`semantic:${sample.id}:query`];
  const related = docVectors[`semantic:${sample.id}:related`];
  const unrelated = docVectors[`semantic:${sample.id}:unrelated`];
  return {
    id: sample.id,
    language: sample.language,
    query: sample.query,
    related,
    unrelated,
    cosineQueryRelated: round(cosine(q, related), 6),
    cosineQueryUnrelated: round(cosine(q, unrelated), 6),
    margin: round(cosine(q, related) - cosine(q, unrelated), 6),
    relatedGreaterThanUnrelated: cosine(q, related) > cosine(q, unrelated),
  };
});
const identifierResults = SAMPLES.identifiers.map((sample) => {
  const q = queryVectors[`identifier:${sample.id}:query`];
  const related = docVectors[`identifier:${sample.id}:related`];
  const unrelated = docVectors[`identifier:${sample.id}:unrelated`];
  return {
    id: sample.id,
    query: sample.query,
    related,
    unrelated,
    cosineQueryRelated: round(cosine(q, related), 6),
    cosineQueryUnrelated: round(cosine(q, unrelated), 6),
    margin: round(cosine(q, related) - cosine(q, unrelated), 6),
    relatedGreaterThanUnrelated: cosine(q, related) > cosine(q, unrelated),
  };
});

const correctness = {
  generatedAt: new Date().toISOString(),
  modelId: paths.modelId,
  threadCount: THREAD_COUNT,
  worker: {
    initialized: true,
    dimensions: initInfo.model?.dimensions,
    maxTokens: initInfo.model?.maxTokens,
    pooling: initInfo.model?.pooling,
    normalization: initInfo.model?.normalization,
    queryPrefix: initInfo.model?.queryPrefix,
    passagePrefix: initInfo.model?.passagePrefix,
    initMs: round(initMs, 2),
    loadTimings: initInfo.timings,
    statusBeforeDispose: {
      state: workerStatusBeforeDispose.state,
      loaded: workerStatusBeforeDispose.loaded,
      loadCount: workerStatusBeforeDispose.loadCount,
      memory: workerStatusBeforeDispose.memory,
    },
    dispose: workerDispose,
  },
  basic: {
    vectorStats: vectorStats(Float32Array.from(queryVectors['hello-world'])),
    sameTextMaxAbsDiff: round(maxAbsDiff(queryVectors['hello-world'], queryVectors['same-text-second']), 8),
    sameTextIdentical: maxAbsDiff(queryVectors['hello-world'], queryVectors['same-text-second']) < 1e-6,
    longQueryStats: vectorStats(Float32Array.from(queryVectors['long-query'])),
  },
  prefix: {
    queryVsPassageCosine: round(cosine(queryVectors['hello-world'], docVectors['hello-world']), 6),
    directPrefixesDifferRaw: directDirectDiff > 1e-3,
    directRawVsQueryCosine: round(cosine(directRaw, directQuery), 6),
    directRawVsPassageCosine: round(cosine(directRaw, directPassage), 6),
    workerQueryVsDirectQueryCosine: round(cosine(queryVectors['hello-world'], directQuery), 6),
    workerPassageVsDirectPassageCosine: round(cosine(docVectors['hello-world'], directPassage), 6),
    workerQueryVsDirectQueryMaxAbsDiff: round(maxAbsDiff(queryVectors['hello-world'], directQuery), 8),
    workerPassageVsDirectPassageMaxAbsDiff: round(maxAbsDiff(docVectors['hello-world'], directPassage), 8),
  },
  semantic: semanticResults,
  identifiers: identifierResults,
  truncation: {
    longTextChars: longA.length,
    longTokenCount,
    maxTokens: 512,
    truncatedAt512: longTokenCount === 512,
    pairCosine: round(cosine(docVectors.longA, docVectors.longB), 8),
    pairMaxAbsDiff: round(maxAbsDiff(docVectors.longA, docVectors.longB), 8),
    pairIdentical: maxAbsDiff(docVectors.longA, docVectors.longB) < 1e-5,
    longDocsStats: vectorStats(Float32Array.from(docVectors.longA)),
  },
  batchStability: {
    count: batchTexts.length,
    fullBatchVsSinglesMaxAbsDiff: round(Math.max(...batchTexts.map((_, i) => maxAbsDiff(batchFull[i], batchSingles[i]))), 8),
    fullBatchVsSinglesCosineMin: round(Math.min(...batchTexts.map((_, i) => cosine(batchFull[i], batchSingles[i]))), 8),
    batchSize1VsBatchSize16MaxAbsDiff: round(Math.max(...batchTexts.map((_, i) => maxAbsDiff(batchSize1[i], batchSize16[i]))), 8),
    batchSize1VsBatchSize16CosineMin: round(Math.min(...batchTexts.map((_, i) => cosine(batchSize1[i], batchSize16[i]))), 8),
    perRow: batchTexts.map((_, i) => ({
      index: i,
      maxAbsDiffFullVsSingle: round(maxAbsDiff(batchFull[i], batchSingles[i]), 8),
      cosineFullVsSingle: round(cosine(batchFull[i], batchSingles[i]), 8),
    })),
    duplicateTextMaxAbsDiff: round(maxAbsDiff(batchFull[0], batchFull[4]), 8),
    paddedSingleVsBatchShortMaxAbsDiff: round(maxAbsDiff(directSingleShort, directPipelineBatch[0]), 8),
    paddedSingleVsBatchShortCosine: round(cosine(directSingleShort, directPipelineBatch[0]), 8),
    directBatchVsWorkerBatchMaxAbsDiff: round(
      Math.max(...batchTexts.map((_, i) => maxAbsDiff(directPipelineBatch[i], batchFull[i]))),
      8,
    ),
  },
  poolingAndAttentionMask: {
    maskedTokenCounts: Array.from({ length: batchN }, (_, row) => {
      let count = 0;
      for (let pos = 0; pos < seqLen; pos += 1) if (Number(attentionMask.data[row * seqLen + pos]) !== 0) count += 1;
      return count;
    }),
    paddedSequenceLength: seqLen,
    manualMaskedMeanVsPipelineMaxAbsDiff: round(
      Math.max(...manualPooled.map((v, i) => maxAbsDiff(v, directPipelineBatch[i]))),
      8,
    ),
    manualMaskedMeanVsWorkerMaxAbsDiff: round(
      Math.max(...manualPooled.map((v, i) => maxAbsDiff(v, batchFull[i]))),
      8,
    ),
    manualMaskedMeanVsPipelineCosineMin: round(
      Math.min(...manualPooled.map((v, i) => cosine(v, directPipelineBatch[i]))),
      8,
    ),
  },
  directReference: {
    dispose: directDispose,
  },
  notes: [
    'All vectors above were produced by the real local multilingual-e5-small ONNX model via the worker; no fixed/random vectors are used.',
    'Fake worker fixtures exist only for lifecycle unit tests.',
  ],
};

fs.writeFileSync(path.join(modelsDir, 'correctness.json'), `${JSON.stringify(correctness, null, 2)}\n`);
const modelIdentity = {
  generatedAt: new Date().toISOString(),
  modelId: paths.modelId,
  revision: initInfo.model?.revision ?? 'local-cache (no revision metadata in snapshot)',
  revisionKnown: false,
  quantization: initInfo.model?.quantization ?? 'INT8 q8 (onnx/model_quantized.onnx)',
  dtype: initInfo.model?.dtype ?? 'q8',
  dimensions: initInfo.model?.dimensions ?? inspected.hiddenSize,
  maxTokens: initInfo.model?.maxTokens ?? inspected.modelMaxTokens,
  pooling: initInfo.model?.pooling ?? 'mean',
  normalization: initInfo.model?.normalization ?? 'l2',
  queryPrefix: initInfo.model?.queryPrefix ?? 'query: ',
  passagePrefix: initInfo.model?.passagePrefix ?? 'passage: ',
  device: initInfo.model?.device ?? 'cpu',
  provider: initInfo.model?.provider ?? 'CPUExecutionProvider',
  architecture: initInfo.model?.architecture,
  layers: initInfo.model?.layers,
  attentionHeads: initInfo.model?.attentionHeads,
  transformersVersion: runtimeTransformersPackage.version,
  onnxruntimeNodeVersion: runtimeOnnxPackage.version,
  diskBytes: inspected.diskBytes,
  onnxBytes: inspected.onnxBytes,
  tokenizerBytes: inspected.tokenizerBytes,
  files: modelHashes,
  loadConfiguration: {
    runtimeDir: paths.runtimeDir,
    modelDir: paths.modelDir,
    localModelPath: paths.localModelPath,
    allowLocalModels: true,
    allowRemoteModels: false,
    dtype: 'q8',
    sessionOptions: { intraOpNumThreads: THREAD_COUNT, interOpNumThreads: 1 },
    tokenizerModelMaxLength: inspected.tokenizerConfig.model_max_length,
    maxPositionEmbeddings: inspected.config.max_position_embeddings,
  },
  loadTimings: initInfo.timings,
  notes: [
    'Local ONNX file already present from local (model_quantized.onnx, 118,308,185 bytes); nothing downloaded or modified.',
    'Revision commit cannot be determined from the local snapshot; recorded honestly as unknown/local-cache.',
  ],
};
fs.writeFileSync(path.join(modelsDir, 'model-identity.json'), `${JSON.stringify(modelIdentity, null, 2)}\n`);

console.log(JSON.stringify({
  ok: true,
  outputs: [
    'output/embedding-lab/environment/environment.json',
    'output/embedding-lab/models/model-identity.json',
    'output/embedding-lab/models/correctness.json',
  ],
  semantic: semanticResults.map((r) => ({ id: r.id, related: r.cosineQueryRelated, unrelated: r.cosineQueryUnrelated, margin: r.margin })),
  identifiers: identifierResults.map((r) => ({ id: r.id, related: r.cosineQueryRelated, unrelated: r.cosineQueryUnrelated, margin: r.margin })),
  truncation: correctness.truncation,
  batchStability: correctness.batchStability,
  pooling: correctness.poolingAndAttentionMask,
  prefix: correctness.prefix,
}, null, 2));
