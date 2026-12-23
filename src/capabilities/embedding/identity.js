import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveEmbeddingPaths } from './paths.js';
import { EmbeddingError, ERROR_CODES } from './errors.js';

export const ENCODING_PIPELINE_VERSION = 'amadeus-embedding-v1';

// Package-owned persisted fingerprint protocol.
//
// @amadeus/embedding is a self-contained workspace package that can be packed
// and installed without the repository around it, so identity.js must not
// import src/kernel/** (outside the package root). The fingerprint material is
// a fixed, closed set of primitive fields. Its serialized bytes are the
// canonical I-JSON object form (UTF-16 sorted keys, JSON.stringify scalar
// encoding), preserved byte-for-byte from the W1 canonical-json/v1 consumer:
// tests compare these output bytes against src/kernel/canonical-json.js.
const FINGERPRINT_MATERIAL_KEYS = Object.freeze([
  'configSha256',
  'dimensions',
  'documentPrefix',
  'encodingPipelineVersion',
  'maxTokens',
  'modelFileSha256',
  'modelId',
  'normalization',
  'pooling',
  'quantization',
  'queryPrefix',
  'tokenizerFingerprint',
  'upstreamRevision',
]);

function fingerprintScalarBytes(value, key) {
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`embedding fingerprint ${key} must be a finite number`);
    if (value === 0) return '0';
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new TypeError(`embedding fingerprint ${key} must be a safe integer`);
    }
    return JSON.stringify(value);
  }
  throw new TypeError(`embedding fingerprint ${key} must be a JSON scalar`);
}

function serializeFingerprintMaterial(material) {
  const supplied = Object.keys(material);
  if (supplied.length !== FINGERPRINT_MATERIAL_KEYS.length
    || supplied.some(key => !FINGERPRINT_MATERIAL_KEYS.includes(key))) {
    throw new TypeError('embedding fingerprint material has unexpected keys');
  }
  return `{${FINGERPRINT_MATERIAL_KEYS.map(key => `${JSON.stringify(key)}:${fingerprintScalarBytes(material[key], key)}`).join(',')}}`;
}
export const DEFAULT_QUERY_PREFIX = 'query: ';
export const DEFAULT_DOCUMENT_PREFIX = 'passage: ';
export const DEFAULT_QUANTIZATION = 'INT8 q8 (onnx/model_quantized.onnx)';

const IDENTITY_FILES = Object.freeze([
  { role: 'config', relativePath: 'config.json' },
  { role: 'tokenizer', relativePath: 'tokenizer.json' },
  { role: 'tokenizerConfig', relativePath: 'tokenizer_config.json' },
  { role: 'model', relativePath: 'onnx/model_quantized.onnx' },
]);

const identityCache = new Map();

export function clearIdentityCache() {
  identityCache.clear();
}

export function hashFileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function shortHash(value, length = 16) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, length);
}

function statSignature(files) {
  return files
    .map((f) => `${f.relativePath}:${f.bytes}:${f.mtimeMs}:${f.ctimeMs}`)
    .join('|');
}

/**
 * Resolve the full model identity from local files (sync, no model start, no network).
 * Any change to model/tokenizer/config file bytes changes the corresponding hash and modelFingerprint.
 */
export function resolveModelIdentity(options = {}) {
  const paths = resolveEmbeddingPaths(options);
  const modelId = typeof options.modelId === 'string' && options.modelId.trim()
    ? options.modelId.trim()
    : paths.modelId;
  const upstreamRevision = typeof options.upstreamRevision === 'string' && options.upstreamRevision.trim()
    ? options.upstreamRevision.trim()
    : 'unknown';
  const queryPrefix = options.queryPrefix ?? DEFAULT_QUERY_PREFIX;
  const documentPrefix = options.documentPrefix ?? options.passagePrefix ?? DEFAULT_DOCUMENT_PREFIX;

  const missing = [];
  const fileStats = [];
  for (const spec of IDENTITY_FILES) {
    const absolutePath = path.join(paths.modelDir, spec.relativePath);
    let stat = null;
    try {
      stat = fs.statSync(absolutePath);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      missing.push(spec.relativePath);
    } else {
      fileStats.push({
        role: spec.role,
        relativePath: spec.relativePath,
        absolutePath,
        bytes: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      });
    }
  }
  if (missing.length > 0) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_NOT_FOUND,
      `local embedding model files are missing: ${missing.join(', ')}`,
      { modelId, modelDir: paths.modelDir, missing },
    );
  }

  const signature = statSignature(fileStats);
  const cacheKey = [
    paths.modelDir,
    modelId,
    upstreamRevision,
    queryPrefix,
    documentPrefix,
    options.maxTokens ?? '',
    options.dtype ?? 'q8',
    options.quantization ?? '',
  ].join('\u0000');
  const cached = identityCache.get(cacheKey);
  if (!options.refresh && cached && cached.signature === signature) {
    return cached.identity;
  }

  let config;
  let tokenizerConfig;
  try {
    config = JSON.parse(fs.readFileSync(path.join(paths.modelDir, 'config.json'), 'utf8'));
    tokenizerConfig = JSON.parse(fs.readFileSync(path.join(paths.modelDir, 'tokenizer_config.json'), 'utf8'));
  } catch (error) {
    throw new EmbeddingError(
      ERROR_CODES.INVALID_MODEL,
      `failed to parse local model metadata: ${String(error?.message ?? error).slice(0, 300)}`,
      { modelDir: paths.modelDir },
    );
  }
  const dimensions = config?.hidden_size;
  if (!Number.isInteger(dimensions) || dimensions < 1) {
    throw new EmbeddingError(
      ERROR_CODES.INVALID_MODEL,
      'model config.json is missing a valid hidden_size',
      { modelDir: paths.modelDir },
    );
  }
  const modelMaxTokens = Math.min(
    Number.isInteger(config?.max_position_embeddings) ? config.max_position_embeddings : 512,
    Number.isInteger(tokenizerConfig?.model_max_length) ? tokenizerConfig.model_max_length : 512,
  );
  const maxTokens = options.maxTokens ?? modelMaxTokens;
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'maxTokens must be a positive integer');
  }
  if (maxTokens > modelMaxTokens) {
    throw new EmbeddingError(
      ERROR_CODES.INVALID_INPUT,
      `maxTokens ${maxTokens} exceeds model limit ${modelMaxTokens}`,
      { modelMaxTokens },
    );
  }
  const dtype = options.dtype ?? 'q8';
  const quantization = options.quantization ?? (dtype === 'q8' ? DEFAULT_QUANTIZATION : `${dtype} (local ONNX)`);

  const sha256ByRole = {};
  for (const file of fileStats) {
    sha256ByRole[file.role] = hashFileSync(file.absolutePath);
  }
  const tokenizerFingerprint = crypto.createHash('sha256')
    .update(`tokenizer.json:${sha256ByRole.tokenizer}\ntokenizer_config.json:${sha256ByRole.tokenizerConfig}`)
    .digest('hex');

  const fingerprintMaterial = {
    modelId,
    upstreamRevision,
    dimensions,
    maxTokens,
    quantization,
    pooling: 'mean',
    normalization: 'l2',
    queryPrefix,
    documentPrefix,
    encodingPipelineVersion: ENCODING_PIPELINE_VERSION,
    configSha256: sha256ByRole.config,
    modelFileSha256: sha256ByRole.model,
    tokenizerFingerprint,
  };
  const modelFingerprint = shortHash(serializeFingerprintMaterial(fingerprintMaterial), 16);

  const identity = {
    modelId,
    upstreamRevision,
    modelFileSha256: sha256ByRole.model,
    tokenizerFingerprint,
    dimensions,
    quantization,
    pooling: 'mean',
    normalization: 'l2',
    queryPrefix,
    documentPrefix,
    maxTokens,
    encodingPipelineVersion: ENCODING_PIPELINE_VERSION,
    modelFingerprint,
    dtype,
    configSha256: sha256ByRole.config,
    tokenizerSha256: sha256ByRole.tokenizer,
    tokenizerConfigSha256: sha256ByRole.tokenizerConfig,
    modelMaxTokens,
    files: {
      'config.json': { bytes: fileStats.find((f) => f.role === 'config').bytes, sha256: sha256ByRole.config },
      'tokenizer.json': { bytes: fileStats.find((f) => f.role === 'tokenizer').bytes, sha256: sha256ByRole.tokenizer },
      'tokenizer_config.json': {
        bytes: fileStats.find((f) => f.role === 'tokenizerConfig').bytes,
        sha256: sha256ByRole.tokenizerConfig,
      },
      'onnx/model_quantized.onnx': {
        bytes: fileStats.find((f) => f.role === 'model').bytes,
        sha256: sha256ByRole.model,
      },
    },
    modelDir: paths.modelDir,
    available: true,
  };

  identityCache.set(cacheKey, { signature, identity });
  return identity;
}

/** Identity placeholder for status when model files are missing/invalid; never throws. */
export function unavailableModelIdentity(options = {}, error = null) {
  const paths = resolveEmbeddingPaths(options);
  const modelId = options.modelId || paths.modelId;
  return {
    modelId,
    upstreamRevision: options.upstreamRevision || 'unknown',
    modelFileSha256: null,
    tokenizerFingerprint: null,
    dimensions: null,
    quantization: options.quantization || DEFAULT_QUANTIZATION,
    pooling: 'mean',
    normalization: 'l2',
    queryPrefix: options.queryPrefix ?? DEFAULT_QUERY_PREFIX,
    documentPrefix: options.documentPrefix ?? options.passagePrefix ?? DEFAULT_DOCUMENT_PREFIX,
    maxTokens: null,
    encodingPipelineVersion: ENCODING_PIPELINE_VERSION,
    modelFingerprint: null,
    modelDir: paths.modelDir,
    available: false,
    errorCode: error?.code ?? ERROR_CODES.MODEL_NOT_FOUND,
    missing: Array.isArray(error?.details?.missing) ? error.details.missing : undefined,
  };
}

export function tryResolveModelIdentity(options = {}) {
  try {
    return { identity: resolveModelIdentity(options), error: null };
  } catch (error) {
    return { identity: unavailableModelIdentity(options, error), error };
  }
}
