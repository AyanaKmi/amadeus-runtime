import { parentPort, workerData } from 'node:worker_threads';
import { disposeModel, encodeTexts, loadEmbeddingModel, round } from '../src/model-runtime.mjs';

function memory() {
  const m = process.memoryUsage();
  return {
    processRssMB: round(m.rss / 1048576, 2),
    processHeapUsedMB: round(m.heapUsed / 1048576, 2),
    processExternalMB: round(m.external / 1048576, 2),
    attribution: 'process-wide within worker_threads (shared address space)',
  };
}

let loaded = null;

async function load() {
  try {
    loaded = await loadEmbeddingModel(workerData.options || {});
    parentPort.postMessage({
      type: 'loaded',
      metadata: {
        modelId: loaded.metadata.modelId,
        dimensions: loaded.metadata.dimensions,
        maxTokens: loaded.metadata.maxTokens,
        threadCount: loaded.metadata.threadCount,
      },
      timings: loaded.timings,
      memory: memory(),
    });
  } catch (error) {
    parentPort.postMessage({
      type: 'error',
      error: { code: error?.code ?? 'MODEL_LOAD_FAILED', message: String(error?.message ?? error) },
    });
  }
}

parentPort.on('message', async (message) => {
  if (message?.type === 'embed') {
    try {
      const encoded = await encodeTexts(loaded, message.texts, {
        expectedDimensions: loaded.metadata.dimensions,
      });
      parentPort.postMessage({
        type: 'embedded',
        count: encoded.vectors.length,
        dimensions: encoded.dimensions,
        ms: encoded.ms,
        firstNorm: round(Math.hypot(...encoded.vectors[0]), 6),
        memory: memory(),
      });
    } catch (error) {
      parentPort.postMessage({ type: 'error', error: { code: error?.code, message: String(error?.message ?? error) } });
    }
  } else if (message?.type === 'dispose') {
    try {
      const result = await disposeModel(loaded);
      loaded = null;
      parentPort.postMessage({ type: 'disposed', result, memory: memory() });
    } catch (error) {
      parentPort.postMessage({ type: 'error', error: { code: error?.code, message: String(error?.message ?? error) } });
    }
  }
});

load();
