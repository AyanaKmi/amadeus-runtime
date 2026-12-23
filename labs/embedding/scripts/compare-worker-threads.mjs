#!/usr/bin/env node
// Compare ONNX native memory lifetime in Worker Threads vs standalone child process.
// Writes output/embedding-lab/worker/worker-threads-vs-child.json.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { createEmbeddingWorker } from '../src/client.mjs';
import { resolvePaths } from '../src/paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const OUT_DIR = path.join(REPO_ROOT, 'output', 'embedding-lab', 'worker');
const THREAD_COUNT = Number(process.env.TA01_D05_THREAD_COUNT || 6);
const CYCLES = 2;
const round = (n, d = 2) => Number(Number(n).toFixed(d));
const mem = () => {
  const m = process.memoryUsage();
  return {
    rssMB: round(m.rss / 1048576, 2),
    heapUsedMB: round(m.heapUsed / 1048576, 2),
    externalMB: round(m.external / 1048576, 2),
  };
};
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

const DOCS = Array.from({ length: 16 }, (_, i) => (
  `passage ${i}: account recovery checklist item ${i} covering router password reset, evidence version conflict and node:sqlite requirements.`
));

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
            // ignore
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
    proc.on('exit', () => {
      clearTimeout(timer);
      resolve({ pid: workerPid, rssMB: memory?.rssMB ?? null, spawnToStatusMs });
    });
  });
}

async function runChildMode() {
  const baseline = mem();
  let peakParentBytes = process.memoryUsage().rss;
  const sampler = setInterval(() => {
    peakParentBytes = Math.max(peakParentBytes, process.memoryUsage().rss);
  }, 10);
  const idleChildProbe = await measureIdleWorkerBaseline();
  const cycles = [];
  const paths = resolvePaths();
  for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
    const client = createEmbeddingWorker({
      runtimeDir: paths.runtimeDir,
      modelDir: paths.modelDir,
      threadCount: THREAD_COUNT,
      batchSize: 16,
      idleUnloadMs: 0,
    });
    const parentBeforeLoad = mem();

    const initStart = performance.now();
    const initInfo = await client.initialize();
    const coldLoadMs = round(performance.now() - initStart);
    const pid = initInfo.pid;
    const loadedStatus = await client.status();
    const loadedParent = mem();

    for (let i = 0; i < 2; i += 1) await client.embedQuery('warmup query about router password reset');
    const queryStart = performance.now();
    const queryVec = await client.embedQuery('how to reset the router password');
    const warmQueryMs = round(performance.now() - queryStart);
    const batchStart = performance.now();
    const vectors = await client.embedDocuments(DOCS, { batchSize: 16 });
    const batchMs = round(performance.now() - batchStart);
    const afterWorkStatus = await client.status();
    const parentBeforeDispose = mem();

    const disposeStart = performance.now();
    const disposeResult = await client.dispose();
    const disposeMs = round(performance.now() - disposeStart);
    await sleep(120);
    const parentAfterDispose = mem();
    const childAliveAfterDispose = pidAlive(pid);
    cycles.push({
      cycle,
      pid,
      idleChildRssMB: idleChildProbe.rssMB,
      idleChildSpawnToStatusMs: idleChildProbe.spawnToStatusMs,
      parentBeforeLoad,
      coldLoadMs,
      loadTimings: initInfo.timings,
      loadedChildStatus: {
        rssMB: loadedStatus.memory?.rssMB ?? null,
        heapUsedMB: loadedStatus.memory?.heapUsedMB ?? null,
        externalMB: loadedStatus.memory?.externalMB ?? null,
      },
      loadedParent,
      warmQueryMs,
      queryDimensions: queryVec.length,
      batchMs,
      batchCount: vectors.length,
      peakChildRssMB: afterWorkStatus.memory?.peakRssMB ?? null,
      parentBeforeDispose,
      disposeMs,
      disposeResult,
      parentAfterDispose,
      childAliveAfterDispose,
      childProcessRemainingAfterDispose: childAliveAfterDispose ? 1 : 0,
    });
  }
  clearInterval(sampler);
  const end = mem();
  return {
    mode: 'child_process',
    attribution: 'parent host process and child worker process have separate OS RSS; recorded separately and not summed',
    baseline,
    end,
    parentPeakRssMB: round(peakParentBytes / 1048576, 2),
    cycles,
    remainingChildProcesses: cycles.reduce((sum, c) => sum + c.childProcessRemainingAfterDispose, 0),
    finalStatus: await (async () => {
      // The clients from each cycle are disposed; a fresh status probe would spawn a child, so skip.
      return { childrenRemaining: cycles.reduce((sum, c) => sum + c.childProcessRemainingAfterDispose, 0) };
    })(),
  };
}

function waitForMessage(worker, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`worker_threads message timeout waiting for ${type}`));
    }, 60000);
    const onMessage = (message) => {
      if (message.type === type) {
        cleanup();
        resolve(message);
      } else if (message.type === 'error') {
        cleanup();
        reject(new Error(`${message.error?.code}: ${message.error?.message}`));
      }
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', onError);
    };
    worker.on('message', onMessage);
    worker.on('error', onError);
  });
}

async function runThreadsMode() {
  const baseline = mem();
  let peakProcessBytes = process.memoryUsage().rss;
  const sampler = setInterval(() => {
    peakProcessBytes = Math.max(peakProcessBytes, process.memoryUsage().rss);
  }, 10);
  const paths = resolvePaths();
  const cycles = [];
  for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
    const worker = new Worker(new URL('../fixtures/model-thread-worker.mjs', import.meta.url), {
      workerData: {
        options: {
          runtimeDir: paths.runtimeDir,
          modelDir: paths.modelDir,
          threadCount: THREAD_COUNT,
          maxTokens: 512,
        },
      },
    });
    const loadedMessage = await waitForMessage(worker, 'loaded');
    const loadedProcess = mem();
    worker.postMessage({ type: 'embed', texts: ['query: how to reset the router password'] });
    await waitForMessage(worker, 'embedded');
    const afterQueryProcess = mem();
    worker.postMessage({ type: 'embed', texts: DOCS.map((d) => `passage: ${d}`) });
    const batchMessage = await waitForMessage(worker, 'embedded');
    const afterBatchProcess = mem();
    worker.postMessage({ type: 'dispose' });
    const disposedMessage = await waitForMessage(worker, 'disposed');
    const afterDisposeProcess = mem();
    await worker.terminate();
    await sleep(120);
    const afterTerminateProcess = mem();
    let afterGcProcess = null;
    if (typeof global.gc === 'function') {
      global.gc();
      await sleep(250);
      afterGcProcess = mem();
    }
    cycles.push({
      cycle,
      metadata: loadedMessage.metadata,
      loadTimings: loadedMessage.timings,
      loadedProcess,
      workerReportedAtLoad: loadedMessage.memory,
      afterQueryProcess,
      batchCount: batchMessage.count,
      batchMs: batchMessage.ms,
      afterBatchProcess,
      disposeResult: disposedMessage.result,
      workerReportedAfterDispose: disposedMessage.memory,
      afterDisposeProcess,
      afterTerminateProcess,
      afterGcProcess,
      gcAvailable: Boolean(afterGcProcess),
    });
  }
  clearInterval(sampler);
  return {
    mode: 'worker_threads',
    attribution: 'worker_threads shares one process address space; process RSS is process-wide and cannot be split into parent vs worker',
    baseline,
    end: mem(),
    processPeakRssMB: round(peakProcessBytes / 1048576, 2),
    cycles,
  };
}

function spawnFreshNode(mode) {
  return new Promise((resolve, reject) => {
    const args = ['--expose-gc', fileURLToPath(import.meta.url), '--mode', mode];
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`mode ${mode} timed out`));
    }, 120000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`mode ${mode} exited ${code}: ${stderr.slice(-500)}`));
        return;
      }
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      try {
        resolve(JSON.parse(lines[lines.length - 1]));
      } catch (error) {
        reject(new Error(`failed to parse mode ${mode} output: ${error.message}; tail=${lines.slice(-2).join(' | ')}`));
      }
    });
  });
}

const modeArgIndex = process.argv.indexOf('--mode');
if (modeArgIndex >= 0) {
  const mode = process.argv[modeArgIndex + 1];
  const result = mode === 'threads' ? await runThreadsMode() : mode === 'child' ? await runChildMode() : null;
  if (!result) {
    console.error(`unknown mode: ${mode}`);
    process.exit(2);
  }
  console.log(JSON.stringify(result));
} else {
  const [threadsResult, childResult] = [
    await spawnFreshNode('threads'),
    await spawnFreshNode('child'),
  ];
  const threadsCycle1 = threadsResult.cycles[0];
  const threadsCycle2 = threadsResult.cycles[threadsResult.cycles.length - 1];
  const childCycle1 = childResult.cycles[0];
  const childCycle2 = childResult.cycles[childResult.cycles.length - 1];
  const output = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    task: 'retrieval lab worker_threads vs child_process memory release experiment',
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      threadCount: THREAD_COUNT,
      cycles: CYCLES,
      exposeGcForThreads: true,
    },
    methodology: {
      serial: true,
      freshProcessPerMode: true,
      model: 'real local Xenova/multilingual-e5-small q8 ONNX',
      batchDocuments: DOCS.length,
      workerThreadsDisposeApi: 'pipeline.dispose() then worker.terminate() (+ global.gc when available)',
      childProcessDisposeApi: 'client.dispose() -> worker dispose + shutdown/exit',
      memoryRule: 'parent and child RSS are recorded separately and are never summed; worker_threads RSS is process-wide',
    },
    workerThreads: threadsResult,
    childProcess: childResult,
    comparison: {
      workerThreads: {
        baselineProcessRssMB: threadsResult.baseline.rssMB,
        afterLoadProcessRssMB: threadsCycle1.loadedProcess.rssMB,
        afterBatchProcessRssMB: threadsCycle1.afterBatchProcess.rssMB,
        afterDisposeProcessRssMB: threadsCycle1.afterDisposeProcess.rssMB,
        afterTerminateProcessRssMB: threadsCycle1.afterTerminateProcess.rssMB,
        afterGcProcessRssMB: threadsCycle1.afterGcProcess?.rssMB ?? null,
        secondCycleAfterTerminateProcessRssMB: threadsCycle2.afterTerminateProcess.rssMB,
        secondCycleAfterGcProcessRssMB: threadsCycle2.afterGcProcess?.rssMB ?? null,
        processPeakRssMB: threadsResult.processPeakRssMB,
      },
      childProcess: {
        parentBaselineRssMB: childResult.baseline.rssMB,
        idleChildRssMB: childCycle1.idleChildRssMB,
        parentAfterLoadRssMB: childCycle1.loadedParent.rssMB,
        childAfterLoadRssMB: childCycle1.loadedChildStatus.rssMB,
        childPeakRssMB: childCycle1.peakChildRssMB,
        parentAfterDisposeRssMB: childCycle1.parentAfterDispose.rssMB,
        childAliveAfterDispose: childCycle1.childAliveAfterDispose,
        remainingChildProcesses: childResult.remainingChildProcesses,
        secondCycleParentAfterDisposeRssMB: childCycle2.parentAfterDispose.rssMB,
        secondCycleChildAliveAfterDispose: childCycle2.childAliveAfterDispose,
        parentPeakRssMB: childResult.parentPeakRssMB,
      },
      observed:
        'See measured fields; conclusions are derived only from the recorded numbers, not theoretical savings.',
    },
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'worker-threads-vs-child.json'), `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ ok: true, output: 'output/embedding-lab/worker/worker-threads-vs-child.json', comparison: output.comparison }, null, 2));
}
