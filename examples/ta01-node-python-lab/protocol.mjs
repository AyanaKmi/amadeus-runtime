// TA-01 Phase 02 · Agent E · Node 独立 Lab 调用样例的纯协议/数值工具
// 仅使用 Node 内置能力；不接入 Amadeus 正式入口，不复制 Python 内部实现。
// 协议名与 labs/python (amadeus_lab) 对齐：ta01-lab-protocol-1。
import { isDeepStrictEqual } from 'node:util';

export const PROTOCOL_VERSION = 'ta01-lab-protocol-1';
export const KINDS = Object.freeze(['raw', 'query', 'passage']);
export const HEALTH_STATUSES = Object.freeze(['ready', 'loading', 'model_missing']);
export const DEFAULT_MODEL_ID = 'Xenova/multilingual-e5-small';

const RUNTIME_ERROR_CODES = new Set([
  'MODEL_NOT_FOUND', 'MODEL_RUNTIME_MISSING', 'MODEL_LOAD_FAILED', 'DEPENDENCY_MISSING',
  'MODEL_LOADING', 'INTERNAL_ERROR', 'RERANK_NOT_IMPLEMENTED', 'HTTP_ERROR',
]);
const ARGUMENT_ERROR_CODES = new Set([
  'INVALID_INPUT', 'EMPTY_INPUT', 'TEXT_TOO_LONG', 'DIMENSION_MISMATCH', 'ZERO_VECTOR',
  'UNKNOWN_METHOD', 'INVALID_JSON', 'NOT_FOUND', 'METHOD_NOT_ALLOWED', 'INVALID_RESPONSE',
]);

export function exitCodeFor(code) {
  if (RUNTIME_ERROR_CODES.has(code)) return 1;
  if (ARGUMENT_ERROR_CODES.has(code)) return 2;
  return 1;
}

export class LabError extends Error {
  constructor(code, message, {
    status = null, details = null, requestId = null, transport = 'http',
    cause = undefined, exitCode = undefined,
  } = {}) {
    super(String(message ?? code));
    this.name = 'LabError';
    this.code = String(code);
    this.details = details ?? null;
    this.status = status ?? null;
    this.requestId = requestId ?? null;
    this.transport = transport;
    this._exitCode = exitCode ?? exitCodeFor(this.code);
    if (cause !== undefined) this.cause = cause;
  }

  get exitCode() { return this._exitCode; }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.status !== null ? { status: this.status } : {}),
      ...(this.details !== null ? { details: this.details } : {}),
      ...(this.requestId !== null ? { requestId: this.requestId } : {}),
      transport: this.transport,
      exitCode: this._exitCode,
    };
  }
}

export function extractErrorPayload(body, fallbackCode = 'HTTP_ERROR', fallbackMessage = 'request failed') {
  if (body && typeof body === 'object' && body.error && typeof body.error === 'object') {
    return {
      code: typeof body.error.code === 'string' && body.error.code ? body.error.code : fallbackCode,
      message: typeof body.error.message === 'string' && body.error.message ? body.error.message : fallbackMessage,
      details: body.error.details ?? null,
    };
  }
  if (typeof body === 'string' && body.trim()) {
    return { code: fallbackCode, message: body.trim().slice(0, 300), details: null };
  }
  return { code: fallbackCode, message: fallbackMessage, details: null };
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);
const isNonEmptyString = value => typeof value === 'string' && value.length > 0;

// ── 协议形状校验（返回错误列表，不抛错）──────────────────────────────────────

export function checkModelMetadata(meta, { requireAll = true } = {}) {
  const errors = [];
  if (!isObject(meta)) return ['model metadata must be an object'];
  if (!isNonEmptyString(meta.id)) errors.push('model.id must be a non-empty string');
  if (!(Number.isInteger(meta.dim) && meta.dim > 0)) errors.push('model.dim must be a positive integer');
  if (!isNonEmptyString(meta.precision)) errors.push('model.precision must be a non-empty string');
  if (!isNonEmptyString(meta.pooling)) errors.push('model.pooling must be a non-empty string');
  if (meta.normalize !== true) errors.push('model.normalize must be true');
  if (typeof meta.query_prefix !== 'string') errors.push('model.query_prefix must be a string');
  if (typeof meta.passage_prefix !== 'string') errors.push('model.passage_prefix must be a string');
  if (!(Number.isInteger(meta.max_length) && meta.max_length > 0)) errors.push('model.max_length must be a positive integer');
  if (typeof meta.provider !== 'string') errors.push('model.provider must be a string');
  if (requireAll) {
    if (typeof meta.revision !== 'string') errors.push('model.revision must be a string');
    if (typeof meta.provider !== 'string' || !meta.provider) errors.push('model.provider must be a non-empty string');
  }
  return errors;
}

export function checkHttpHealth(body) {
  const errors = [];
  if (!isObject(body)) return ['health response must be an object'];
  if (body.protocol !== PROTOCOL_VERSION) errors.push(`protocol must equal ${PROTOCOL_VERSION}`);
  if (!HEALTH_STATUSES.includes(body.status)) errors.push('status must be ready|loading|model_missing');
  if (typeof body.model_loaded !== 'boolean') errors.push('model_loaded must be boolean');
  if (typeof body.service_ready !== 'boolean') errors.push('service_ready must be boolean');
  errors.push(...checkModelMetadata(body.model));
  if (!(body.dim === null || (Number.isInteger(body.dim) && body.dim > 0))) errors.push('dim must be a positive integer or null');
  if (body.dim !== null && isObject(body.model) && Number.isInteger(body.model.dim) && body.dim !== body.model.dim) errors.push('dim must match model.dim');
  if (!Array.isArray(body.providers) || body.providers.some(item => typeof item !== 'string')) errors.push('providers must be a string array');
  if (!(body.load_ms === null || isFiniteNumber(body.load_ms))) errors.push('load_ms must be number or null');
  if (!isObject(body.memory)) errors.push('memory must be an object');
  if (!(body.error === null || isObject(body.error))) errors.push('error must be object or null');
  if (!Number.isInteger(body.pid)) errors.push('pid must be an integer');
  return errors;
}

export function checkWorkerHealth(body, expectedId = undefined) {
  const errors = [];
  if (!isObject(body)) return ['worker health response must be an object'];
  if (expectedId !== undefined && body.id !== expectedId) errors.push('worker response id must match request id');
  if (body.ok !== true) errors.push('worker response ok must be true');
  if (body.protocol !== PROTOCOL_VERSION) errors.push(`protocol must equal ${PROTOCOL_VERSION}`);
  if (body.status !== 'ready') errors.push('status must be ready');
  errors.push(...checkModelMetadata(body.model));
  if (!(Number.isInteger(body.dim) && body.dim > 0)) errors.push('dim must be a positive integer');
  if (isObject(body.model) && Number.isInteger(body.model.dim) && body.dim !== body.model.dim) errors.push('dim must match model.dim');
  if (!Array.isArray(body.providers) || body.providers.some(item => typeof item !== 'string')) errors.push('providers must be a string array');
  if (!(body.load_ms === null || isFiniteNumber(body.load_ms))) errors.push('load_ms must be number or null');
  if (!Number.isInteger(body.pid)) errors.push('pid must be an integer');
  return errors;
}

export function checkWorkerReady(body) {
  const errors = [];
  if (!isObject(body)) return ['ready event must be an object'];
  if (body.event !== 'ready') errors.push('event must equal ready');
  if (body.protocol !== PROTOCOL_VERSION) errors.push(`protocol must equal ${PROTOCOL_VERSION}`);
  errors.push(...checkModelMetadata(body.model));
  if (!(Number.isInteger(body.dim) && body.dim > 0)) errors.push('dim must be a positive integer');
  if (!Array.isArray(body.providers)) errors.push('providers must be an array');
  if (!(body.load_ms === null || isFiniteNumber(body.load_ms))) errors.push('load_ms must be number or null');
  if (!Number.isInteger(body.pid)) errors.push('pid must be an integer');
  return errors;
}

export function checkEmbedResponse(body, {
  expectedCount = undefined, expectedId = undefined, expectedKind = undefined, transport = 'http',
} = {}) {
  const errors = [];
  if (!isObject(body)) return ['embed response must be an object'];
  if (body.ok === false) errors.push('embed response marked ok=false');
  if (transport === 'http') {
    if (body.protocol !== PROTOCOL_VERSION) errors.push(`protocol must equal ${PROTOCOL_VERSION}`);
  } else {
    if (expectedId !== undefined && body.id !== expectedId) errors.push('worker response id must match request id');
    if (body.ok !== true) errors.push('worker response ok must be true');
    if (body.protocol !== undefined && body.protocol !== PROTOCOL_VERSION) errors.push(`protocol must equal ${PROTOCOL_VERSION}`);
  }
  if (!Array.isArray(body.vectors)) errors.push('vectors must be an array');
  if (!Number.isInteger(body.count)) errors.push('count must be an integer');
  if (!Number.isInteger(body.dim) || body.dim <= 0) errors.push('dim must be a positive integer');
  if (Array.isArray(body.vectors)) {
    if (Number.isInteger(body.count) && body.vectors.length !== body.count) errors.push('count must equal vectors.length');
    if (expectedCount !== undefined && body.count !== expectedCount) errors.push(`count must equal ${expectedCount}`);
    if (Number.isInteger(body.dim)) {
      for (let i = 0; i < body.vectors.length; i++) {
        const row = body.vectors[i];
        if (!Array.isArray(row)) { errors.push(`vectors[${i}] must be an array`); continue; }
        if (row.length !== body.dim) errors.push(`vectors[${i}].length must equal dim`);
        if (row.some(value => !isFiniteNumber(value))) errors.push(`vectors[${i}] must contain finite numbers`);
      }
    }
  }
  if (expectedKind !== undefined && body.kind !== expectedKind) errors.push(`kind must equal ${expectedKind}`);
  if (body.kind !== undefined && !KINDS.includes(body.kind)) errors.push('kind must be raw|query|passage');
  errors.push(...checkModelMetadata(body.model).map(err => `embed.${err}`));
  if (isObject(body.model) && Number.isInteger(body.dim) && Number.isInteger(body.model.dim) && body.dim !== body.model.dim) errors.push('dim must match model.dim');
  if (!isFiniteNumber(body.ms) || body.ms < 0) errors.push('ms must be a non-negative number');
  return errors;
}

export function checkSimilarityResponse(body, {
  expectedId = undefined, expectedMode = undefined, expectedKind = undefined, transport = 'http',
} = {}) {
  const errors = [];
  if (!isObject(body)) return ['similarity response must be an object'];
  if (body.ok === false) errors.push('similarity response marked ok=false');
  if (transport === 'http') {
    if (body.protocol !== PROTOCOL_VERSION) errors.push(`protocol must equal ${PROTOCOL_VERSION}`);
  } else {
    if (expectedId !== undefined && body.id !== expectedId) errors.push('worker response id must match request id');
    if (body.ok !== true) errors.push('worker response ok must be true');
    if (body.protocol !== undefined && body.protocol !== PROTOCOL_VERSION) errors.push(`protocol must equal ${PROTOCOL_VERSION}`);
  }
  if (!(isFiniteNumber(body.similarity) && body.similarity >= -1 && body.similarity <= 1)) errors.push('similarity must be a finite number in [-1, 1]');
  if (!['text', 'vector'].includes(body.mode)) errors.push('mode must be text|vector');
  if (expectedMode !== undefined && body.mode !== expectedMode) errors.push(`mode must equal ${expectedMode}`);
  if (expectedKind !== undefined && body.mode === 'text') {
    if (transport === 'http' && body.kind !== expectedKind) errors.push(`kind must equal ${expectedKind}`);
    if (transport === 'worker' && body.kind !== undefined && body.kind !== expectedKind) errors.push(`kind must equal ${expectedKind}`);
  }
  if (!isFiniteNumber(body.ms) || body.ms < 0) errors.push('ms must be a non-negative number');
  if (transport === 'http') {
    if (body.mode === 'text' && body.kind !== undefined && !KINDS.includes(body.kind)) errors.push('kind must be raw|query|passage');
    if (body.mode === 'text' && body.model !== null && body.model !== undefined) {
      errors.push(...checkModelMetadata(body.model).map(err => `similarity.${err}`));
    }
    if (body.mode === 'vector' && body.model !== null && body.model !== undefined) errors.push('vector mode model must be null');
  }
  return errors;
}

export function checkWorkerErrorFrame(body) {
  const errors = [];
  if (!isObject(body)) return ['worker error frame must be an object'];
  if (body.ok !== false) errors.push('worker error frame ok must be false');
  if (!isObject(body.error)) errors.push('error must be an object');
  else {
    if (!isNonEmptyString(body.error.code)) errors.push('error.code must be a non-empty string');
    if (typeof body.error.message !== 'string') errors.push('error.message must be a string');
  }
  return errors;
}

export function checkBenchmarkResult(result) {
  const errors = [];
  if (!isObject(result)) return ['benchmark result must be an object'];
  if (result.protocol !== PROTOCOL_VERSION) errors.push(`protocol must equal ${PROTOCOL_VERSION}`);
  if (result.schemaVersion !== 1) errors.push('schemaVersion must equal 1');
  if (typeof result.generatedBy !== 'string') errors.push('generatedBy must be a string');
  if (typeof result.timestamp !== 'string' || Number.isNaN(Date.parse(result.timestamp))) errors.push('timestamp must be an ISO datetime string');
  for (const key of ['environment', 'model', 'meta', 'timings', 'memory', 'transport']) {
    if (!isObject(result[key])) errors.push(`${key} must be an object`);
  }
  if (isObject(result.model)) {
    errors.push(...checkModelMetadata(result.model).map(err => `model.${err}`));
    if (!isObject(result.model.providers)) { /* optional extra fields */ }
  }
  if (isObject(result.transport)) {
    for (const name of ['worker', 'http']) {
      const entry = result.transport[name];
      if (!isObject(entry) && entry !== undefined) errors.push(`transport.${name} must be an object`);
      if (isObject(entry) && entry.skipped !== true && entry.ok === false && !isObject(entry.error)) {
        errors.push(`transport.${name}.error must be an object when ok=false`);
      }
    }
  }
  return errors;
}

// ── 请求构造（HTTP/worker 共用字段，字段名与 labs/python 对齐）──────────────────

export function buildEmbedParams({ texts, kind = 'raw', batchSize = 16, model = undefined } = {}) {
  if (!Array.isArray(texts)) throw new LabError('INVALID_INPUT', 'texts must be an array of strings', { transport: 'client' });
  const params = { texts, kind, batch_size: batchSize };
  if (model !== undefined && model !== null) params.model = model;
  return params;
}

export function buildSimilarityParams({ a, b, aVector, bVector, kind = 'raw', model = undefined } = {}) {
  const textMode = a !== undefined || b !== undefined;
  const vectorMode = aVector !== undefined || bVector !== undefined;
  if (textMode === vectorMode) {
    throw new LabError('INVALID_INPUT', 'provide either a/b (text mode) or aVector/bVector (vector mode), not both', { transport: 'client' });
  }
  if (textMode) {
    const params = { a, b, kind };
    if (model !== undefined && model !== null) params.model = model;
    return params;
  }
  return { aVector, bVector };
}

export function prefixForKind(kind, metadata = {}) {
  if (!KINDS.includes(kind)) throw new LabError('INVALID_INPUT', `kind must be raw|query|passage, got ${String(kind)}`);
  if (kind === 'query') return metadata.query_prefix ?? 'query: ';
  if (kind === 'passage') return metadata.passage_prefix ?? 'passage: ';
  return '';
}

// ── 向量与排序一致性度量（纯函数）─────────────────────────────────────────────

export function l2Norm(vector) {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    throw new LabError('DIMENSION_MISMATCH', `vector dimensions differ: ${a?.length} != ${b?.length}`, { transport: 'client' });
  }
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (!(denom > 0)) throw new LabError('ZERO_VECTOR', 'cosine similarity is undefined for zero vectors', { transport: 'client' });
  return Math.max(-1, Math.min(1, dot / denom));
}

export function compareVectorPair(a, b) {
  if (a.length !== b.length) throw new LabError('DIMENSION_MISMATCH', `vector dimensions differ: ${a.length} != ${b.length}`, { transport: 'client' });
  let maxAbsDiff = 0, sumAbsDiff = 0, sumSqDiff = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs(a[i] - b[i]);
    if (diff > maxAbsDiff) maxAbsDiff = diff;
    sumAbsDiff += diff;
    sumSqDiff += diff * diff;
  }
  return {
    dim: a.length,
    cosine: cosineSimilarity(a, b),
    maxAbsDiff,
    meanAbsDiff: sumAbsDiff / a.length,
    l2Distance: Math.sqrt(sumSqDiff),
    normA: l2Norm(a),
    normB: l2Norm(b),
  };
}

export function summarizeVectorPairs(pairs) {
  if (!pairs.length) return { pairs: 0, dim: null, meanCosine: null, minCosine: null, maxAbsDiff: null, meanAbsDiff: null, meanL2Distance: null, maxNormDeviation: null };
  let cosSum = 0, minCos = Infinity, maxAbs = 0, absSum = 0, l2Sum = 0, maxNormDev = 0;
  for (const pair of pairs) {
    cosSum += pair.cosine;
    if (pair.cosine < minCos) minCos = pair.cosine;
    if (pair.maxAbsDiff > maxAbs) maxAbs = pair.maxAbsDiff;
    absSum += pair.meanAbsDiff;
    l2Sum += pair.l2Distance;
    maxNormDev = Math.max(maxNormDev, Math.abs(pair.normA - 1), Math.abs(pair.normB - 1));
  }
  return {
    pairs: pairs.length,
    dim: pairs[0].dim,
    meanCosine: cosSum / pairs.length,
    minCosine: minCos,
    maxAbsDiff: maxAbs,
    meanAbsDiff: absSum / pairs.length,
    meanL2Distance: l2Sum / pairs.length,
    maxNormDeviation: maxNormDev,
  };
}

export function rankScores(scores) {
  return scores
    .map((score, index) => ({ score, index }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(entry => entry.index);
}

export function averageRanks(values) {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value || a.index - b.index);
  const ranks = new Array(values.length);
  let position = 0;
  while (position < order.length) {
    let end = position;
    while (end + 1 < order.length && order[end + 1].value === order[position].value) end++;
    const average = (position + end) / 2 + 1;
    for (let i = position; i <= end; i++) ranks[order[i].index] = average;
    position = end + 1;
  }
  return ranks;
}

export function spearmanRho(a, b) {
  if (a.length !== b.length) throw new LabError('DIMENSION_MISMATCH', 'score arrays must have equal length', { transport: 'client' });
  if (a.length < 2) return null;
  const ra = averageRanks(a), rb = averageRanks(b);
  const meanA = ra.reduce((sum, value) => sum + value, 0) / ra.length;
  const meanB = rb.reduce((sum, value) => sum + value, 0) / rb.length;
  let cov = 0, va = 0, vb = 0;
  for (let i = 0; i < ra.length; i++) {
    const da = ra[i] - meanA, db = rb[i] - meanB;
    cov += da * db; va += da * da; vb += db * db;
  }
  const denom = Math.sqrt(va * vb);
  return denom > 0 ? cov / denom : null;
}

export function kendallTau(a, b) {
  if (a.length !== b.length) throw new LabError('DIMENSION_MISMATCH', 'score arrays must have equal length', { transport: 'client' });
  if (a.length < 2) return null;
  let concordant = 0, discordant = 0, tieA = 0, tieB = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = i + 1; j < a.length; j++) {
      const signA = Math.sign(a[i] - a[j]);
      const signB = Math.sign(b[i] - b[j]);
      if (signA === 0) tieA++;
      if (signB === 0) tieB++;
      if (signA === 0 || signB === 0) continue;
      if (signA === signB) concordant++; else discordant++;
    }
  }
  const denominator = Math.sqrt((concordant + discordant + tieA) * (concordant + discordant + tieB));
  return denominator > 0 ? (concordant - discordant) / denominator : null;
}

export function compareRankings(scoresA, scoresB, topK = 5) {
  if (scoresA.length !== scoresB.length) throw new LabError('DIMENSION_MISMATCH', 'score arrays must have equal length', { transport: 'client' });
  const orderA = rankScores(scoresA);
  const orderB = rankScores(scoresB);
  const k = Math.min(topK, orderA.length);
  const topA = orderA.slice(0, k);
  const topB = orderB.slice(0, k);
  const overlap = topA.filter(index => topB.includes(index)).length;
  return {
    count: scoresA.length,
    topK: k,
    orderA,
    orderB,
    topKOverlap: overlap,
    topKAgreement: k ? overlap / k : null,
    kendallTau: kendallTau(scoresA, scoresB),
    spearmanRho: spearmanRho(scoresA, scoresB),
  };
}

// ── 最小 JSON Schema 校验器（仅支持本样例 schema 使用的关键字，无第三方依赖）───

function resolvePointer(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref: ${ref}`);
  return ref.slice(2).split('/').reduce((node, token) => node?.[token.replaceAll('~1', '/').replaceAll('~0', '~')], root);
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value, expected) {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

export function validateSchema(schema, value, root = schema, path = '$') {
  const errors = [];
  if (schema === true || schema === undefined) return errors;
  if (schema === false) return [{ path, message: 'schema is false' }];
  if (typeof schema === 'object' && schema.$ref) {
    return validateSchema(resolvePointer(root, schema.$ref), value, root, path);
  }
  if (schema.allOf) for (const sub of schema.allOf) errors.push(...validateSchema(sub, value, root, path));
  if (schema.anyOf) {
    const matched = schema.anyOf.some(sub => validateSchema(sub, value, root, path).length === 0);
    if (!matched) errors.push({ path, message: 'value does not match anyOf' });
  }
  if (schema.oneOf) {
    const count = schema.oneOf.filter(sub => validateSchema(sub, value, root, path).length === 0).length;
    if (count !== 1) errors.push({ path, message: `value must match exactly one oneOf branch (matched ${count})` });
  }
  if (schema.const !== undefined && !isDeepStrictEqual(value, schema.const)) errors.push({ path, message: `must equal const ${JSON.stringify(schema.const)}` });
  if (schema.enum && !schema.enum.some(item => isDeepStrictEqual(item, value))) errors.push({ path, message: `must be one of ${JSON.stringify(schema.enum)}` });
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(type => matchesType(value, type))) {
      errors.push({ path, message: `expected type ${types.join('|')}, got ${typeOf(value)}` });
      return errors;
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push({ path, message: `must be >= ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) errors.push({ path, message: `must be <= ${schema.maximum}` });
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push({ path, message: `length must be >= ${schema.minLength}` });
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push({ path, message: `length must be <= ${schema.maxLength}` });
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push({ path, message: `must match pattern ${schema.pattern}` });
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ path, message: `array length must be >= ${schema.minItems}` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ path, message: `array length must be <= ${schema.maxItems}` });
    if (schema.items) {
      for (let i = 0; i < value.length; i++) errors.push(...validateSchema(schema.items, value[i], root, `${path}[${i}]`));
    }
  }
  if (isObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key)) errors.push({ path, message: `missing required property ${key}` });
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key)) errors.push(...validateSchema(propertySchema, value[key], root, `${path}.${key}`));
    }
    if (schema.additionalProperties !== undefined) {
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(properties, key)) continue;
        if (schema.additionalProperties === false) errors.push({ path, message: `unexpected property ${key}` });
        else if (typeof schema.additionalProperties === 'object') {
          errors.push(...validateSchema(schema.additionalProperties, value[key], root, `${path}.${key}`));
        }
      }
    }
  }
  return errors;
}
