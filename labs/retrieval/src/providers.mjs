// Embedding providers for retrieval labs.
//
// - createDeterministicFixtureProvider(): deterministic hash-derived vectors.
//   ONLY for algorithm correctness, cache, ranking unit tests and synthetic
//   performance benchmarks. It MUST NOT be used as retrieval-quality evidence.
// - createRealEmbeddingProvider(): real multilingual-e5-small (q8) vectors via
//   the sibling labs/embedding/src/client.mjs when available, otherwise a direct
//   @huggingface/transformers adapter using the same local model. The
//   chosen backend is recorded truthfully; no fixed/random vectors are passed
//   off as model results. Real model/runtime are never bundled or downloaded:
//   supply them locally and optionally point AMADEUS_EMBEDDING_RUNTIME_DIR
//   (or legacy TA01_NODE_INFERENCE_DIR) at a node-inference directory.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '../../..');
export const DEFAULT_MODEL_ID = 'Xenova/multilingual-e5-small';
function envPath(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim()) return path.resolve(value.trim());
  }
  return null;
}
export const DEFAULT_NODE_INFERENCE_DIR = envPath(
  'AMADEUS_EMBEDDING_RUNTIME_DIR', 'TA01_NODE_INFERENCE_DIR',
) ?? path.join(REPO_ROOT, 'runtime', 'node-inference');
export const DEFAULT_MODEL_DIR = envPath(
  'AMADEUS_EMBEDDING_MODEL_DIR',
) ?? path.join(DEFAULT_NODE_INFERENCE_DIR, 'model-cache', ...DEFAULT_MODEL_ID.split('/'));
export const EMBEDDING_PIPELINE_VERSION = 'e5-query-passage-mean-l2-v1';
export const CHUNKING_VERSION = 'phase03c1-item-chunk-text-v1';

function hashBytes(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function normalizeToFloat32(vector) {
  if (!vector || typeof vector.length !== 'number' || vector.length === 0) {
    throw new Error('embedding provider returned empty vector');
  }
  const out = new Float32Array(vector.length);
  let sumSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = Number(vector[i]);
    if (!Number.isFinite(v)) throw new Error(`embedding provider returned non-finite value at index ${i}`);
    out[i] = Math.fround(v);
    sumSq += out[i] * out[i];
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) throw new Error('embedding provider returned zero vector');
  for (let i = 0; i < out.length; i += 1) out[i] = Math.fround(out[i] / norm);
  return out;
}

/**
 * Deterministic pseudo-embedding fixture. Stable across calls/processes for a
 * given (dimensions, seed). Used only for non-quality tests and vector perf.
 */
export function createDeterministicFixtureProvider({
  dimensions = 32, seed = 'amadeus-lab-1-fixture-v1', modelId = 'deterministic-fixture-provider',
} = {}) {
  let initialised = false;
  let calls = 0;
  const cache = new Map();
  const embedOne = (text, prefixKind = '') => {
    const cacheKey = `${prefixKind}\u0000${text}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    let digest = Buffer.from(hashBytes(`${seed}\u0000${prefixKind}\u0000${text}`), 'hex');
    const vec = new Float32Array(dimensions);
    let offset = 0;
    let counter = 0;
    let sumSq = 0;
    for (let i = 0; i < dimensions; i += 1) {
      if (offset + 4 > digest.length) {
        counter += 1;
        digest = crypto.createHash('sha256').update(digest).update(String(counter)).digest();
        offset = 0;
      }
      const u = digest.readUInt32LE(offset) / 4294967296;
      offset += 4;
      // Map uniform [0,1) to deterministic signed component.
      const v = Math.fround(u * 2 - 1);
      vec[i] = v;
      sumSq += v * v;
    }
    const norm = Math.sqrt(sumSq) || 1;
    for (let i = 0; i < dimensions; i += 1) vec[i] = Math.fround(vec[i] / norm);
    cache.set(cacheKey, vec);
    return vec;
  };
  return {
    kind: 'deterministic-fixture',
    modelId,
    modelRevision: `${seed}:d${dimensions}`,
    dimensions,
    normalization: 'l2',
    queryPrefix: '',
    passagePrefix: '',
    embeddingPipelineVersion: EMBEDDING_PIPELINE_VERSION,
    async initialize() { initialised = true; return this.status(); },
    async embedQuery(text) { calls += 1; return embedOne(String(text), 'query'); },
    async embedDocuments(texts) { calls += 1; return (texts ?? []).map((t) => embedOne(String(t), 'passage')); },
    status() { return { ready: initialised, kind: 'deterministic-fixture', modelId, dimensions, calls }; },
    async dispose() { initialised = false; },
  };
}

function resolveModelPaths(modelDir) {
  const resolved = path.resolve(modelDir || DEFAULT_MODEL_DIR);
  const base = path.basename(resolved);
  if (base === 'model-cache') {
    return {
      modelDir: path.join(resolved, ...DEFAULT_MODEL_ID.split('/')),
      cacheDir: resolved,
    };
  }
  // Accept either .../model-cache/Xenova/multilingual-e5-small or its parent cache dir.
  if (base === 'multilingual-e5-small') {
    return { modelDir: resolved, cacheDir: path.resolve(resolved, '../../..') };
  }
  return { modelDir: resolved, cacheDir: path.dirname(resolved) };
}

function modelIdentity(modelDir, modelId) {
  const files = ['config.json', 'tokenizer_config.json', 'tokenizer.json'];
  const parts = [];
  for (const name of files) {
    const file = path.join(modelDir, name);
    if (fs.existsSync(file)) {
      const data = fs.readFileSync(file);
      parts.push(`${name}:${hashBytes(data).slice(0, 16)}`);
    }
  }
  const onnxDir = path.join(modelDir, 'onnx');
  if (fs.existsSync(onnxDir)) {
    const onnxFiles = fs.readdirSync(onnxDir).sort();
    for (const name of onnxFiles) {
      const stat = fs.statSync(path.join(onnxDir, name));
      parts.push(`${name}:${stat.size}`);
    }
  }
  const revision = parts.length ? hashBytes(parts.join('|')).slice(0, 24) : 'unknown';
  return { modelId, modelRevision: revision, identityParts: parts };
}

async function createDirectRealProvider({ modelDir, modelId = DEFAULT_MODEL_ID, batchSize = 16, dtype = 'q8' }) {
  const paths = resolveModelPaths(modelDir);
  const nodeInferenceDir = DEFAULT_NODE_INFERENCE_DIR;
  const transformersEntry = path.join(nodeInferenceDir, 'node_modules/@huggingface/transformers/dist/transformers.node.mjs');
  if (!fs.existsSync(transformersEntry)) {
    throw new Error(`transformers runtime missing: ${transformersEntry}`);
  }
  if (!fs.existsSync(paths.modelDir)) {
    throw new Error(`embedding model directory missing: ${paths.modelDir}`);
  }
  const mod = await import(pathToFileURL(transformersEntry).href);
  const { pipeline, env } = mod;
  env.cacheDir = paths.cacheDir;
  env.localModelPath = paths.cacheDir;
  env.allowLocalModels = true;
  env.allowRemoteModels = false;
  let extractor = null;
  let ready = false;
  let calls = 0;
  let embeddedTexts = 0;
  let loadMs = null;
  const cache = new Map();
  const identity = modelIdentity(paths.modelDir, modelId);

  const ensure = async () => {
    if (extractor) return extractor;
    const t0 = performance.now();
    extractor = await pipeline('feature-extraction', modelId, { dtype });
    loadMs = Number((performance.now() - t0).toFixed(2));
    ready = true;
    return extractor;
  };
  const encodeBatch = async (texts, prefix) => {
    const ex = await ensure();
    const out = new Array(texts.length);
    for (let start = 0; start < texts.length; start += batchSize) {
      const slice = texts.slice(start, start + batchSize);
      const prefixed = slice.map((t) => `${prefix}${t}`);
      const tensor = await ex(prefixed, { pooling: 'mean', normalize: true });
      const rows = tensor.tolist();
      embeddedTexts += slice.length;
      for (let i = 0; i < slice.length; i += 1) out[start + i] = normalizeToFloat32(rows[i]);
    }
    return out;
  };
  const embedQuery = async (text) => {
    const key = `query\u0000${text}`;
    if (cache.has(key)) return cache.get(key);
    calls += 1;
    const [vec] = await encodeBatch([String(text)], 'query: ');
    cache.set(key, vec);
    return vec;
  };
  const embedDocuments = async (texts) => {
    const list = (texts ?? []).map(String);
    const missing = [];
    const missingIdx = [];
    const result = new Array(list.length);
    for (let i = 0; i < list.length; i += 1) {
      const key = `passage\u0000${list[i]}`;
      if (cache.has(key)) result[i] = cache.get(key);
      else {
        const seen = missing.indexOf(list[i]);
        if (seen >= 0) missingIdx.push({ i, at: seen });
        else {
          missingIdx.push({ i, at: missing.length });
          missing.push(list[i]);
        }
      }
    }
    if (missing.length) {
      calls += 1;
      const vectors = await encodeBatch(missing, 'passage: ');
      for (let j = 0; j < missing.length; j += 1) cache.set(`passage\u0000${missing[j]}`, vectors[j]);
      for (const item of missingIdx) result[item.i] = vectors[item.at];
    }
    return result;
  };
  return {
    kind: 'real-model-direct-fallback',
    backend: 'labs/retrieval/src/providers.mjs#createDirectRealProvider',
    backendNote: 'Agent D labs/embedding/src/client.mjs was not available at run time; same local model/runtime used directly (real model vectors).',
    modelId,
    modelRevision: identity.modelRevision,
    modelIdentityParts: identity.identityParts,
    modelDir: paths.modelDir,
    runtimeDir: nodeInferenceDir,
    dtype,
    dimensions: 384,
    normalization: 'l2',
    queryPrefix: 'query: ',
    passagePrefix: 'passage: ',
    embeddingPipelineVersion: EMBEDDING_PIPELINE_VERSION,
    async initialize() { await ensure(); return this.status(); },
    embedQuery,
    embedDocuments,
    status() {
      return {
        ready, kind: this.kind, backend: this.backend, modelId, modelRevision: identity.modelRevision,
        dimensions: 384, loadMs, calls, embeddedTexts,
      };
    },
    async dispose() {
      ready = false;
      if (extractor && typeof extractor.dispose === 'function') {
        try { await extractor.dispose(); } catch { /* best effort */ }
      }
      extractor = null;
    },
  };
}

async function createDClientProvider({ modelDir, modelId = DEFAULT_MODEL_ID, clientPath }) {
  const dClientPath = clientPath || path.join(REPO_ROOT, 'labs/embedding/src/client.mjs');
  if (!fs.existsSync(dClientPath)) throw new Error(`Agent D client not found: ${dClientPath}`);
  const mod = await import(pathToFileURL(dClientPath).href);
  if (typeof mod.createEmbeddingWorker !== 'function') {
    throw new Error('labs/embedding/src/client.mjs does not export createEmbeddingWorker');
  }
  const paths = resolveModelPaths(modelDir);
  const nodeInferenceDir = DEFAULT_NODE_INFERENCE_DIR;
  const identity = modelIdentity(paths.modelDir, modelId);
  const worker = mod.createEmbeddingWorker({
    modelDir: paths.modelDir,
    modelPath: paths.modelDir,
    modelCacheDir: paths.cacheDir,
    cacheDir: paths.cacheDir,
    runtimeDir: nodeInferenceDir,
    nodeInferenceDir,
    modelId,
    model: modelId,
    dtype: 'q8',
    batchSize: 16,
  });
  if (!worker || typeof worker.initialize !== 'function') throw new Error('Agent D worker missing initialize()');
  await worker.initialize();
  const toVec = (v) => normalizeToFloat32(v instanceof Float32Array ? v : Array.from(v));
  const cache = new Map();
  let calls = 0;
  let embeddedTexts = 0;
  const statusInfo = typeof worker.status === 'function' ? worker.status() : {};
  if (statusInfo && statusInfo.dimensions && statusInfo.dimensions !== 384 && !Number.isNaN(Number(statusInfo.dimensions))) {
    // keep 384 default; validate actual vectors below via dimension check
  }
  return {
    kind: 'real-model-agent-d-client',
    backend: 'labs/embedding/src/client.mjs#createEmbeddingWorker',
    modelId: statusInfo?.modelId || modelId,
    modelRevision: statusInfo?.modelRevision || `local-files-fingerprint:${identity.modelRevision}`,
    revisionKnown: Boolean(statusInfo?.modelRevision),
    modelIdentityParts: identity.identityParts,
    modelDir: paths.modelDir,
    runtimeDir: nodeInferenceDir,
    dtype: statusInfo?.dtype || 'q8',
    dimensions: 384,
    normalization: 'l2',
    queryPrefix: statusInfo?.queryPrefix ?? 'query: ',
    passagePrefix: statusInfo?.passagePrefix ?? 'passage: ',
    embeddingPipelineVersion: EMBEDDING_PIPELINE_VERSION,
    async initialize() { return this.status(); },
    async embedQuery(text) {
      const key = `query\u0000${text}`;
      if (cache.has(key)) return cache.get(key);
      calls += 1;
      const vec = toVec(await worker.embedQuery(String(text)));
      if (vec.length !== 384) throw new Error(`Agent D client returned dimension ${vec.length}, expected 384`);
      cache.set(key, vec);
      return vec;
    },
    async embedDocuments(texts) {
      const list = (texts ?? []).map(String);
      const result = new Array(list.length);
      const missing = [];
      const positions = [];
      for (let i = 0; i < list.length; i += 1) {
        const key = `passage\u0000${list[i]}`;
        if (cache.has(key)) result[i] = cache.get(key);
        else positions.push({ i, key, text: list[i] });
      }
      const unique = [];
      const seen = new Map();
      for (const pos of positions) {
        if (!seen.has(pos.text)) { seen.set(pos.text, unique.length); unique.push(pos.text); }
      }
      if (unique.length) {
        calls += 1;
        const raw = await worker.embedDocuments(unique);
        const vectors = raw.map((v) => {
          const vec = toVec(v);
          if (vec.length !== 384) throw new Error(`Agent D client returned dimension ${vec.length}, expected 384`);
          return vec;
        });
        embeddedTexts += unique.length;
        for (let j = 0; j < unique.length; j += 1) cache.set(`passage\u0000${unique[j]}`, vectors[j]);
        for (const pos of positions) result[pos.i] = vectors[seen.get(pos.text)];
      }
      return result;
    },
    status() {
      return {
        ready: true, kind: this.kind, backend: this.backend,
        modelId: this.modelId, modelRevision: this.modelRevision,
        dimensions: 384, calls, embeddedTexts,
        workerStatus: typeof worker.status === 'function' ? worker.status() : null,
      };
    },
    async dispose() {
      if (typeof worker.dispose === 'function') await worker.dispose();
      cache.clear();
    },
  };
}

export async function createRealEmbeddingProvider({
  modelDir, modelId = DEFAULT_MODEL_ID, preferDClient = true, clientPath = null, batchSize = 16,
} = {}) {
  if (preferDClient) {
    const dPath = clientPath || path.join(REPO_ROOT, 'labs/embedding/src/client.mjs');
    if (fs.existsSync(dPath)) {
      try {
        return await createDClientProvider({ modelDir, modelId, clientPath: dPath });
      } catch (err) {
        // Real model quality must still run with the same model; record why D's
        // client was not used rather than pretending it was.
        const fallback = await createDirectRealProvider({ modelDir, modelId, batchSize });
        fallback.backendNote = `Agent D client failed (${err?.message ?? err}); direct real-model fallback used.`;
        fallback.dClientError = String(err?.message ?? err);
        return fallback;
      }
    }
  }
  return createDirectRealProvider({ modelDir, modelId, batchSize });
}

export function assertRealProvider(provider) {
  if (!provider || !String(provider.kind ?? '').startsWith('real-model')) {
    throw new Error('real quality evaluation requires a real-model embedding provider');
  }
  return provider;
}
