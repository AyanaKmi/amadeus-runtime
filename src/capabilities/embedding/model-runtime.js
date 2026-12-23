import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveEmbeddingPaths } from './paths.js';
import { EmbeddingError, ERROR_CODES } from './errors.js';

export const REQUIRED_MODEL_FILES = Object.freeze([
  'config.json',
  'tokenizer_config.json',
  'tokenizer.json',
  path.join('onnx', 'model_quantized.onnx'),
]);

export function checkModelFiles(modelDirOrPaths) {
  const modelDir = typeof modelDirOrPaths === 'string'
    ? modelDirOrPaths
    : (modelDirOrPaths?.modelDir ?? resolveEmbeddingPaths({}).modelDir);
  const missing = [];
  for (const rel of REQUIRED_MODEL_FILES) {
    if (!fs.existsSync(path.join(modelDir, rel))) missing.push(rel.replaceAll('\\', '/'));
  }
  return { ok: missing.length === 0, missing, modelDir };
}

export function checkRuntimeFiles(runtimeDirOrPaths) {
  const paths = typeof runtimeDirOrPaths === 'string'
    ? resolveEmbeddingPaths({ runtimeDir: runtimeDirOrPaths })
    : (runtimeDirOrPaths?.transformersEntry ? runtimeDirOrPaths : resolveEmbeddingPaths(runtimeDirOrPaths ?? {}));
  const missing = [];
  if (!fs.existsSync(paths.transformersEntry)) missing.push('@huggingface/transformers/dist/transformers.node.mjs');
  if (!fs.existsSync(paths.onnxRuntimePackage)) missing.push('onnxruntime-node/package.json');
  return { ok: missing.length === 0, missing, runtimeDir: paths.runtimeDir };
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function directoryStats(dir) {
  if (!fs.existsSync(dir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = directoryStats(p);
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += fs.statSync(p).size;
    }
  }
  return { files, bytes };
}

export function inspectModelFiles(paths = resolveEmbeddingPaths({})) {
  const configPath = path.join(paths.modelDir, 'config.json');
  const tokenizerConfigPath = path.join(paths.modelDir, 'tokenizer_config.json');
  const config = fs.existsSync(configPath) ? readJson(configPath) : null;
  const tokenizerConfig = fs.existsSync(tokenizerConfigPath) ? readJson(tokenizerConfigPath) : null;
  const files = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) {
        files.push({
          relativePath: path.relative(paths.modelDir, p).replaceAll('\\', '/'),
          bytes: fs.statSync(p).size,
        });
      }
    }
  };
  walk(paths.modelDir);
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const modelMaxTokens = Math.min(
    Number.isInteger(config?.max_position_embeddings) ? config.max_position_embeddings : 512,
    Number.isInteger(tokenizerConfig?.model_max_length) ? tokenizerConfig.model_max_length : 512,
  );
  return {
    paths,
    config,
    tokenizerConfig,
    files,
    diskBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    onnxBytes: files.find((f) => f.relativePath === 'onnx/model_quantized.onnx')?.bytes ?? null,
    tokenizerBytes: files.find((f) => f.relativePath === 'tokenizer.json')?.bytes ?? null,
    modelMaxTokens,
    hiddenSize: Number.isInteger(config?.hidden_size) ? config.hidden_size : null,
  };
}

/** Load transformers.js on demand inside the worker; never called from the host process. */
export async function loadRuntimeModule(paths) {
  const checked = checkRuntimeFiles(paths);
  if (!checked.ok) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_RUNTIME_MISSING,
      'node inference runtime files are missing',
      { missing: checked.missing, runtimeDir: paths.runtimeDir },
    );
  }
  try {
    return await import(pathToFileURL(paths.transformersEntry).href);
  } catch (error) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_RUNTIME_MISSING,
      `failed to import @huggingface/transformers runtime: ${String(error?.message ?? error).slice(0, 300)}`,
      { runtimeDir: paths.runtimeDir },
    );
  }
}

export async function loadEmbeddingModel(options = {}) {
  const paths = resolveEmbeddingPaths(options);
  const modelCheck = checkModelFiles(paths);
  if (!modelCheck.ok) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_NOT_FOUND,
      `local embedding model files are missing: ${modelCheck.missing.join(', ')}`,
      { modelId: paths.modelId, modelDir: paths.modelDir, missing: modelCheck.missing },
    );
  }
  let inspected;
  try {
    inspected = inspectModelFiles(paths);
  } catch (error) {
    throw new EmbeddingError(
      ERROR_CODES.INVALID_MODEL,
      `failed to parse local model metadata: ${String(error?.message ?? error).slice(0, 300)}`,
      { modelDir: paths.modelDir },
    );
  }
  if (!Number.isInteger(inspected.hiddenSize) || inspected.hiddenSize < 1) {
    throw new EmbeddingError(
      ERROR_CODES.INVALID_MODEL,
      'model config.json is missing a valid hidden_size',
      { modelDir: paths.modelDir },
    );
  }
  const maxTokensRequested = options.maxTokens ?? inspected.modelMaxTokens;
  if (!Number.isInteger(maxTokensRequested) || maxTokensRequested < 1) {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'maxTokens must be a positive integer');
  }
  if (maxTokensRequested > inspected.modelMaxTokens) {
    throw new EmbeddingError(
      ERROR_CODES.INVALID_INPUT,
      `maxTokens ${maxTokensRequested} exceeds model limit ${inspected.modelMaxTokens}`,
      { modelMaxTokens: inspected.modelMaxTokens },
    );
  }
  const dtype = options.dtype || 'q8';
  if (dtype !== 'q8') {
    // Only the local quantized q8 ONNX file is supported; never download other dtypes.
    throw new EmbeddingError(
      ERROR_CODES.MODEL_NOT_FOUND,
      `only the local quantized q8 ONNX model is available (requested dtype=${dtype})`,
      { availableDtypes: ['q8'], requestedDtype: dtype },
    );
  }
  const threadCount = options.threadCount ?? null;
  if (threadCount !== null && (!Number.isInteger(threadCount) || threadCount < 1)) {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'threadCount must be a positive integer or null');
  }

  const totalStart = performance.now();
  const runtimeStart = performance.now();
  const transformers = await loadRuntimeModule(paths);
  const runtimeImportMs = performance.now() - runtimeStart;
  const { pipeline, env } = transformers;

  // Local-only configuration: never touch the network.
  env.allowLocalModels = true;
  env.allowRemoteModels = false;
  env.localModelPath = paths.localModelPath;
  env.cacheDir = paths.modelCacheDir;

  const pipelineOptions = { dtype, device: 'cpu' };
  if (threadCount !== null) {
    pipelineOptions.session_options = { intraOpNumThreads: threadCount, interOpNumThreads: 1 };
  }
  const modelStart = performance.now();
  let extractor;
  try {
    extractor = await pipeline('feature-extraction', paths.loadModelId, pipelineOptions);
  } catch (error) {
    const message = String(error?.message ?? error);
    const missingLike = /not found|ENOENT|ModelFileNotFound/i.test(message);
    throw new EmbeddingError(
      missingLike ? ERROR_CODES.MODEL_NOT_FOUND : ERROR_CODES.MODEL_LOAD_FAILED,
      `failed to load local embedding model: ${message.slice(0, 300)}`,
      { modelId: paths.modelId },
    );
  }
  const modelLoadMs = performance.now() - modelStart;

  // Pin tokenizer truncation to the requested maxTokens (default 512, model limit).
  try {
    if (extractor.tokenizer?._tokenizerConfig) {
      extractor.tokenizer._tokenizerConfig.model_max_length = maxTokensRequested;
    }
  } catch {
    // Fall through to the check below.
  }
  const effectiveMaxTokens = extractor?.tokenizer?.model_max_length;
  if (effectiveMaxTokens !== maxTokensRequested) {
    try {
      await extractor?.dispose?.();
    } catch {
      // ignore dispose errors while failing load
    }
    throw new EmbeddingError(
      ERROR_CODES.MODEL_LOAD_FAILED,
      `tokenizer max length ${String(effectiveMaxTokens)} does not match requested ${maxTokensRequested}`,
    );
  }

  let transformersVersion = null;
  let onnxruntimeNodeVersion = null;
  try {
    transformersVersion = readJson(path.join(paths.runtimeNodeModules, '@huggingface', 'transformers', 'package.json')).version;
    onnxruntimeNodeVersion = readJson(paths.onnxRuntimePackage).version;
  } catch {
    // versions are informational
  }

  const queryPrefix = options.queryPrefix ?? 'query: ';
  const documentPrefix = options.documentPrefix ?? options.passagePrefix ?? 'passage: ';
  const metadata = {
    modelId: options.modelId || paths.modelId,
    upstreamRevision: options.upstreamRevision || 'unknown',
    revision: options.revision || 'local-cache (no revision metadata in snapshot)',
    revisionKnown: false,
    dtype,
    quantization: 'INT8 q8 (onnx/model_quantized.onnx)',
    device: 'cpu',
    provider: 'CPUExecutionProvider',
    dimensions: inspected.hiddenSize,
    maxTokens: maxTokensRequested,
    modelMaxTokens: inspected.modelMaxTokens,
    pooling: 'mean',
    normalization: 'l2',
    queryPrefix,
    documentPrefix,
    passagePrefix: documentPrefix,
    threadCount,
    threadCountEffective: threadCount === null ? 'onnxruntime-default' : threadCount,
    transformersVersion,
    onnxruntimeNodeVersion,
    diskBytes: inspected.diskBytes,
    onnxBytes: inspected.onnxBytes,
    tokenizerBytes: inspected.tokenizerBytes,
    architecture: inspected.config?.architectures?.[0] ?? null,
    hiddenSize: inspected.hiddenSize,
    layers: inspected.config?.num_hidden_layers ?? null,
    attentionHeads: inspected.config?.num_attention_heads ?? null,
    localModelPath: paths.localModelPath,
    modelDir: paths.modelDir,
    allowRemoteModels: false,
  };

  return {
    paths,
    extractor,
    metadata,
    timings: {
      runtimeImportMs: round(runtimeImportMs),
      modelLoadMs: round(modelLoadMs),
      totalLoadMs: round(performance.now() - totalStart),
    },
  };
}

export async function disposeModel(loaded) {
  if (!loaded?.extractor) return { disposed: false, method: 'none' };
  const extractor = loaded.extractor;
  let method = 'none';
  try {
    if (typeof extractor.dispose === 'function') {
      await extractor.dispose();
      method = 'pipeline.dispose';
    } else if (typeof extractor.model?.dispose === 'function') {
      await extractor.model.dispose();
      method = 'model.dispose';
    }
  } finally {
    try {
      loaded.extractor = null;
    } catch {
      // ignore
    }
  }
  return { disposed: method !== 'none', method };
}

/**
 * Run feature-extraction with mean pooling + L2 normalization and validate output shape/finiteness/norm.
 */
export async function encodeTexts(loaded, texts, options = {}) {
  if (!loaded?.extractor) {
    throw new EmbeddingError(ERROR_CODES.WORKER_UNAVAILABLE, 'model is not loaded');
  }
  const started = performance.now();
  const output = await loaded.extractor(texts, { pooling: 'mean', normalize: true });
  const dims = output?.dims;
  if (!Array.isArray(dims) || dims.length !== 2 || dims[0] !== texts.length) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_OUTPUT_INVALID,
      `unexpected model output shape ${JSON.stringify(dims)} for ${texts.length} texts`,
    );
  }
  const [count, dimensions] = dims;
  if (options.expectedDimensions && dimensions !== options.expectedDimensions) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_OUTPUT_INVALID,
      `model returned ${dimensions} dimensions, expected ${options.expectedDimensions}`,
    );
  }
  const data = output.data;
  if (!data || data.length !== count * dimensions) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_OUTPUT_INVALID,
      `model output data length ${data?.length} does not match shape ${JSON.stringify(dims)}`,
    );
  }
  const vectors = [];
  for (let row = 0; row < count; row += 1) {
    const vector = new Float32Array(dimensions);
    let sumSq = 0;
    const offset = row * dimensions;
    for (let col = 0; col < dimensions; col += 1) {
      const value = data[offset + col];
      if (!Number.isFinite(value)) {
        throw new EmbeddingError(
          ERROR_CODES.MODEL_OUTPUT_INVALID,
          `non-finite model output at row ${row}, column ${col}`,
        );
      }
      vector[col] = value;
      sumSq += value * value;
    }
    const norm = Math.sqrt(sumSq);
    if (!Number.isFinite(norm) || norm === 0) {
      throw new EmbeddingError(
        ERROR_CODES.MODEL_OUTPUT_INVALID,
        `zero or non-finite vector norm at row ${row}`,
      );
    }
    for (let col = 0; col < dimensions; col += 1) vector[col] /= norm;
    vectors.push(vector);
  }
  return {
    vectors,
    dimensions,
    ms: round(performance.now() - started),
  };
}

export function round(value, digits = 2) {
  return Number(Number(value).toFixed(digits));
}
