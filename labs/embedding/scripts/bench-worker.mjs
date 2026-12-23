#!/usr/bin/env node
// D05 benchmark for the standalone embedding worker process.
// Writes output/embedding-lab/worker/d05-benchmark.json.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createEmbeddingWorker } from '../src/client.mjs';
import { inspectModelFiles, readJson } from '../src/model-runtime.mjs';
import { resolvePaths } from '../src/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const OUT_DIR = path.join(REPO_ROOT, 'output', 'embedding-lab', 'worker');
fs.mkdirSync(OUT_DIR, { recursive: true });

const THREAD_COUNT = Number(process.env.TA01_D05_THREAD_COUNT || 6);
const BATCH_SIZE = 16;
const round = (n, d = 2) => Number(Number(n).toFixed(d));
const rssBytes = () => process.memoryUsage().rss;
const rssMB = () => round(rssBytes() / 1048576, 2);
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
};

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function summarizeMs(values) {
  return {
    runs: values.length,
    minMs: round(Math.min(...values)),
    p50Ms: round(percentile(values, 50)),
    p95Ms: round(percentile(values, 95)),
    maxMs: round(Math.max(...values)),
    meanMs: round(values.reduce((a, b) => a + b, 0) / values.length),
  };
}

function startEventLoopMonitor(onTick) {
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  const keepAlive = setInterval(() => {
    if (onTick) onTick();
  }, 5);
  const started = performance.now();
  return () => {
    clearInterval(keepAlive);
    histogram.disable();
    const elapsed = performance.now() - started;
    const result = {
      unit: 'ms',
      windowMs: round(elapsed),
      meanMs: round(histogram.mean / 1e6, 3),
      p50Ms: round(histogram.percentile(50) / 1e6, 3),
      p95Ms: round(histogram.percentile(95) / 1e6, 3),
      maxMs: round(histogram.max / 1e6, 3),
      count: histogram.count,
    };
    if (!Number.isFinite(result.meanMs)) result.meanMs = null;
    if (!Number.isFinite(result.p95Ms)) result.p95Ms = null;
    return result;
  };
}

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

const DOC_TOPICS = [
  'Router password reset instructions: press and hold the reset button on the back of the device for ten seconds until the indicator light turns off.',
  '长按路由器背面的复位键十秒即可重置路由器密码，重置完成后需要重新配置无线网络名称与管理员密码。',
  'ルーターのリセットボタンを10秒間押すとパスワードが初期化され、管理画面から再設定できます。',
  'node:sqlite is available starting from Node.js 22.5.0 and provides a synchronous SQLite API.',
  'Amadeus 运行时要求 Node.js >= 22.5.0，测试命令通过 dev-evidence 包装器串行执行。',
  'ERR_MODULE_NOT_FOUND is raised when an ESM import target does not exist on disk.',
  'Token cache identity includes modelId, modelRevision, dimensions and normalization settings.',
  'Evidence admission checks lexical coverage, identifier coverage and dense/BM25 agreement.',
];
const DOCS = Array.from({ length: 64 }, (_, i) => {
  const sentence = DOC_TOPICS[i % DOC_TOPICS.length];
  const extra = i % 5 === 0
    ? ` Additional context ${i}: versioned document content with identifiers and expiry notes.`
    : i % 7 === 0
      ? ` 补充说明 ${i}：该文档包含中英日混合术语、版本号 v${i} 以及失效条件说明。`
      : '';
  return `passage ${i}: ${sentence}${extra}`;
});

function measureEmptyNodeHost() {
  const result = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.memoryUsage().rss))'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  return result.status === 0 ? round(Number(result.stdout) / 1048576, 2) : null;
}

async function measureIdleWorkerBaseline() {
  const workerScript = path.join(REPO_ROOT, 'labs', 'embedding', 'src', 'worker.mjs');
  return await new Promise((resolve, reject) => {
    const started = performance.now();
    const proc = spawn(process.execPath, [workerScript], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buffer = '';
    let memory = null;
    let workerPid = null;
    let spawnToStatusMs = null;
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      reject(new Error('idle worker baseline probe timed out'));
    }, 10000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) {
          try {
            const message = JSON.parse(line);
            if (message.type === 'response' && message.id === 1 && message.ok) {
              memory = message.result.memory;
              workerPid = message.result.pid;
              spawnToStatusMs = round(performance.now() - started);
              proc.stdin.write(`${JSON.stringify({ type: 'request', id: 2, method: 'shutdown', params: {} })}\n`);
            }
          } catch {
            // ignore non-JSON probe line
          }
        }
        index = buffer.indexOf('\n');
      }
    });
    proc.stdin.write(`${JSON.stringify({ type: 'config', config: { idleUnloadMs: 0 } })}\n`);
    proc.stdin.write(`${JSON.stringify({ type: 'request', id: 1, method: 'status', params: {} })}\n`);
    proc.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      resolve({
        pid: workerPid,
        rssMB: memory?.rssMB ?? null,
        heapUsedMB: memory?.heapUsedMB ?? null,
        externalMB: memory?.externalMB ?? null,
        spawnToStatusMs,
        exitCode: code,
      });
    });
  });
}

const paths = resolvePaths();
const inspected = inspectModelFiles(paths);
const runtimeDir = paths.runtimeDir;
const transformersVersion = readJson(path.join(paths.runtimeNodeModules, '@huggingface', 'transformers', 'package.json')).version;
const onnxRuntimeVersion = readJson(paths.onnxRuntimePackage).version;

const parentBaselineBytes = rssBytes();
let parentPeakBytes = parentBaselineBytes;
const sampleParent = () => {
  const current = rssBytes();
  if (current > parentPeakBytes) parentPeakBytes = current;
};

// Empty host baselines: bare Node process, benchmark host process, and a spawned idle worker child (no runtime/model).
const emptyNodeHostMB = measureEmptyNodeHost();
const idleWorkerBaseline = await measureIdleWorkerBaseline();

const worker = createEmbeddingWorker({
  threadCount: THREAD_COUNT,
  batchSize: BATCH_SIZE,
  idleUnloadMs: 0,
});

const baselineParentMB = baselineParentMBFromBytes();
function baselineParentMBFromBytes() {
  return round(parentBaselineBytes / 1048576, 2);
}

// Cold initialize: child spawn + runtime import + local ONNX load over stdio IPC.
const initStart = performance.now();
const initInfo = await worker.initialize();
const coldLoadMs = round(performance.now() - initStart);
sampleParent();
const loadedStatus = await worker.status();
const rssLoaded = {
  parentMB: rssMB(),
  childMB: loadedStatus.memory?.rssMB ?? null,
  childPeakMB: loadedStatus.memory?.peakRssMB ?? null,
};

// First inference.
const firstStart = performance.now();
const firstVector = await worker.embedQuery(QUERIES[0]);
const firstQueryMs = round(performance.now() - firstStart);
sampleParent();
const afterFirstStatus = await worker.status();

// Warm up 3 times.
for (let i = 0; i < 3; i += 1) await worker.embedQuery(QUERIES[i % QUERIES.length]);

// Warm single-query latency (40 samples across 8 queries).
const warmLatencies = [];
const warmStopMonitor = startEventLoopMonitor(sampleParent);
for (let roundIdx = 0; roundIdx < 5; roundIdx += 1) {
  for (const query of QUERIES) {
    const started = performance.now();
    const vec = await worker.embedQuery(query);
    const ms = performance.now() - started;
    if (vec.length !== 384) throw new Error(`unexpected dimension ${vec.length}`);
    warmLatencies.push(ms);
  }
}
const warmEventLoop = warmStopMonitor();
const warmSummary = summarizeMs(warmLatencies);
const afterWarmStatus = await worker.status();

// Document batch encoding (64 docs, batchSize 16).
const batchStopMonitor = startEventLoopMonitor(sampleParent);
const batchStart = performance.now();
const batchVectors = await worker.embedDocuments(DOCS, { batchSize: BATCH_SIZE });
const batchWallMs = performance.now() - batchStart;
const batchEventLoop = batchStopMonitor();
const documentsPerSecond = round(DOCS.length / (batchWallMs / 1000), 2);
const afterBatchStatus = await worker.status();

const peakStatus = await worker.status();
const childPidBeforeDispose = peakStatus.pid;
const parentBeforeDisposeMB = rssMB();

// Dispose/shutdown and verify child process exit + memory attribution.
const disposeStart = performance.now();
const disposeResult = await worker.dispose();
const disposeMs = round(performance.now() - disposeStart);
await new Promise((resolve) => setTimeout(resolve, 150));
sampleParent();
const afterDisposeParentMB = rssMB();
const childAliveAfterDispose = pidAlive(childPidBeforeDispose);
const statusAfterDispose = await worker.status();

const d05 = {
  modelId: initInfo.model.modelId,
  modelRevision: initInfo.model.revision,
  quantization: initInfo.model.quantization,
  dimensions: initInfo.model.dimensions,
  maxTokens: initInfo.model.maxTokens,
  batchSize: BATCH_SIZE,
  threadCount: THREAD_COUNT,
  coldLoadMs,
  firstQueryMs,
  warmQueryP50: warmSummary.p50Ms,
  warmQueryP95: warmSummary.p95Ms,
  documentsPerSecond,
  rssBaseline: {
    emptyNodeHostMB,
    parentMB: baselineParentMB,
    childMB: idleWorkerBaseline.rssMB,
    note: 'emptyNodeHostMB=bare node process; parentMB=benchmark host process; childMB=spawned idle worker before runtime/model load. Separate processes, not summed.',
  },
  rssLoaded: {
    parentMB: rssLoaded.parentMB,
    childMB: rssLoaded.childMB,
    childPeakMB: rssLoaded.childPeakMB,
    note: 'parent host and worker child measured separately',
  },
  rssPeak: {
    parentMB: round(parentPeakBytes / 1048576, 2),
    childMB: peakStatus.memory?.peakRssMB ?? null,
    note: 'parent peak sampled during workload; child peak tracked inside worker',
  },
  rssAfterDispose: {
    parentBeforeDisposeMB,
    parentAfterMB: afterDisposeParentMB,
    childMB: null,
    childExited: !childAliveAfterDispose,
    childPidAliveAfterDispose: childAliveAfterDispose,
    remainingChildProcesses: childAliveAfterDispose ? 1 : 0,
    childPeakBeforeExitMB: peakStatus.memory?.peakRssMB ?? null,
    note: 'child process exited; its RSS is no longer attributed to the parent measurement',
  },
  eventLoopDelay: {
    ...batchEventLoop,
    measuredOn: 'parent host event loop during document batch encoding',
    warmQueryEventLoop: warmEventLoop,
  },
  diskBytes: inspected.diskBytes,
  onnxBytes: inspected.onnxBytes,
  tokenizerBytes: inspected.tokenizerBytes,
};

const result = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  task: 'retrieval lab D05 embedding worker benchmark',
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model ?? null,
    totalMemoryGB: round(os.totalmem() / 1073741824, 2),
    transformersVersion,
    onnxruntimeNodeVersion: onnxRuntimeVersion,
    runtimeDir,
    modelDir: paths.modelDir,
  },
  methodology: {
    serial: true,
    workerTransport: 'stdio JSONL child process',
    queriesCount: QUERIES.length,
    warmQueryRuns: warmLatencies.length,
    warmupRuns: 3,
    documentsCount: DOCS.length,
    batchSize: BATCH_SIZE,
    modelLoadLocalOnly: true,
    remoteModelsAllowed: false,
    generatedSyntheticDocs: true,
  },
  d05,
  stages: {
    emptyHost: {
      emptyNodeHostMB,
      benchmarkHostProcessRssMB: baselineParentMB,
    },
    workerSpawnedIdle: {
      probe: idleWorkerBaseline,
      note: 'separate fresh idle worker process baseline before runtime/model load; probe exits after status',
    },
    runtimeAndModelLoad: {
      coldLoadMs,
      timings: initInfo.timings,
      pid: initInfo.pid,
      memory: initInfo.memory,
      loadedStatus: {
        parentRssMB: rssLoaded.parentMB,
        childRssMB: loadedStatus.memory?.rssMB ?? null,
        childPeakRssMB: loadedStatus.memory?.peakRssMB ?? null,
      },
    },
    firstInference: {
      firstQueryMs,
      vectorDimensions: firstVector.length,
      parentRssMB: rssMB(),
      childRssMB: afterFirstStatus.memory?.rssMB ?? null,
      childPeakRssMB: afterFirstStatus.memory?.peakRssMB ?? null,
    },
    warmQueries: {
      ...warmSummary,
      eventLoopDelay: warmEventLoop,
      parentRssMB: rssMB(),
      childRssMB: afterWarmStatus.memory?.rssMB ?? null,
      childPeakRssMB: afterWarmStatus.memory?.peakRssMB ?? null,
      latenciesMs: warmLatencies.map((v) => round(v, 3)),
    },
    batchEncoding: {
      documents: DOCS.length,
      batchSize: BATCH_SIZE,
      wallMs: round(batchWallMs),
      documentsPerSecond,
      vectors: batchVectors.length,
      dimensions: batchVectors[0]?.length ?? null,
      eventLoopDelay: batchEventLoop,
      parentRssMB: rssMB(),
      childRssMB: afterBatchStatus.memory?.rssMB ?? null,
      childPeakRssMB: afterBatchStatus.memory?.peakRssMB ?? null,
    },
    dispose: {
      disposeMs,
      ...disposeResult,
      parentBeforeDisposeMB,
      parentAfterDisposeMB: afterDisposeParentMB,
      childAliveAfterDispose,
      statusAfterDispose: {
        state: statusAfterDispose.state,
        loaded: statusAfterDispose.loaded,
        pid: statusAfterDispose.pid,
      },
    },
  },
  notes: [
    'Parent/child RSS are reported separately; they are never summed into one number.',
    'eventLoopDelay is measured on the parent host process while the child worker encodes embeddings.',
    'No fixed/random vectors are used; the worker runs the real local multilingual-e5-small ONNX model.',
  ],
};

fs.writeFileSync(path.join(OUT_DIR, 'd05-benchmark.json'), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ ok: true, output: 'output/embedding-lab/worker/d05-benchmark.json', d05 }, null, 2));
