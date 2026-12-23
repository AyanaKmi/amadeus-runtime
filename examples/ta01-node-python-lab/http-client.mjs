// TA-01 Phase 02 · Agent E · 独立 HTTP 客户端（Node 内置 fetch + AbortController）
// 只调用 labs/python 的本地实验服务，不接入生产入口。
import {
  LabError, PROTOCOL_VERSION, buildEmbedParams, buildSimilarityParams,
  checkEmbedResponse, checkHttpHealth, checkSimilarityResponse, extractErrorPayload,
} from './protocol.mjs';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:8300';

function normalizeBaseUrl(baseUrl) {
  const raw = String(baseUrl || DEFAULT_BASE_URL).trim();
  if (!/^https?:\/\//i.test(raw)) throw new LabError('INVALID_INPUT', `base URL must start with http:// or https://: ${raw}`, { transport: 'http' });
  return raw.replace(/\/+$/, '');
}

export class LabHttpClient {
  constructor({
    baseUrl = process.env.LAB_BASE_URL || DEFAULT_BASE_URL,
    timeoutMs = 30000,
    healthTimeoutMs = 5000,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.timeoutMs = Number(timeoutMs);
    this.healthTimeoutMs = Number(healthTimeoutMs);
    this.fetchImpl = fetchImpl;
    this.seq = 0;
  }

  nextRequestId(tag = 'req') {
    this.seq += 1;
    return `node-${process.pid}-${this.seq}-${tag}`;
  }

  async #request(method, path, { body = undefined, timeoutMs = this.timeoutMs, requestId, tag = 'req' } = {}) {
    if (typeof this.fetchImpl !== 'function') {
      throw new LabError('NETWORK_ERROR', 'global fetch is unavailable in this Node runtime (Node 22+ expected)', { transport: 'http' });
    }
    const id = requestId ?? this.nextRequestId(tag);
    const url = `${this.baseUrl}${path}`;
    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, effectiveTimeout));
    let response;
    let text;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: body !== undefined
          ? { 'content-type': 'application/json', accept: 'application/json' }
          : { accept: 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      const aborted = controller.signal.aborted || error?.name === 'AbortError';
      throw new LabError(
        aborted ? 'TIMEOUT' : 'NETWORK_ERROR',
        aborted
          ? `HTTP ${method} ${path} timed out after ${effectiveTimeout}ms`
          : `cannot reach ${url}: ${error?.message ?? error}`,
        { requestId: id, transport: 'http', cause: error },
      );
    } finally {
      clearTimeout(timer);
    }

    let parsed;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = undefined;
    }

    if (!response.ok) {
      if (parsed === undefined || parsed === null) {
        throw new LabError('INVALID_RESPONSE', `HTTP ${response.status} returned non-JSON body: ${String(text).slice(0, 200)}`, {
          status: response.status, requestId: id, transport: 'http',
        });
      }
      const payload = extractErrorPayload(parsed, `HTTP_${response.status}`, `HTTP ${response.status}`);
      throw new LabError(payload.code, payload.message, {
        status: response.status,
        details: payload.details,
        requestId: typeof parsed?.requestId === 'string' ? parsed.requestId : id,
        transport: 'http',
      });
    }
    if (parsed === undefined || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LabError('INVALID_RESPONSE', `HTTP ${response.status} returned non-JSON object body`, {
        status: response.status, requestId: id, transport: 'http',
      });
    }
    // 注意：/health 200 的 model_missing 响应会带顶层 error 字段（属于正常载荷），
    // 因此不能在通用请求层把 200 + error 视为传输错误；非 2xx 已在上方处理。
    return { parsed, requestId: typeof parsed.requestId === 'string' ? parsed.requestId : id };
  }

  async health({ timeoutMs = this.healthTimeoutMs, requestId } = {}) {
    const { parsed, requestId: id } = await this.#request('GET', '/health', { timeoutMs, requestId, tag: 'health' });
    const errors = checkHttpHealth(parsed);
    if (errors.length) throw new LabError('INVALID_RESPONSE', `health response violates ${PROTOCOL_VERSION}: ${errors.join('; ')}`, { requestId: id, transport: 'http' });
    return { ...parsed, requestId: id };
  }

  async embed(texts, { kind = 'raw', batchSize = 16, model = undefined, timeoutMs = this.timeoutMs, requestId } = {}) {
    const id = requestId ?? this.nextRequestId('embed');
    const params = buildEmbedParams({ texts, kind, batchSize, model });
    // 服务端 Pydantic 请求模型为 extra="forbid"：requestId 仅作为本地关联 ID，不写入请求体。
    const { parsed } = await this.#request('POST', '/embed', {
      body: params, timeoutMs, requestId: id, tag: 'embed',
    });
    const errors = checkEmbedResponse(parsed, { expectedCount: params.texts.length, expectedKind: params.kind, transport: 'http' });
    if (errors.length) throw new LabError('INVALID_RESPONSE', `embed response violates ${PROTOCOL_VERSION}: ${errors.join('; ')}`, { requestId: typeof parsed?.requestId === 'string' ? parsed.requestId : id, transport: 'http' });
    return { ...parsed, requestId: typeof parsed.requestId === 'string' ? parsed.requestId : id };
  }

  async similarity({ a, b, aVector, bVector, kind = 'raw', model = undefined, timeoutMs = this.timeoutMs, requestId } = {}) {
    const id = requestId ?? this.nextRequestId('similarity');
    const params = buildSimilarityParams({ a, b, aVector, bVector, kind, model });
    const mode = (params.a !== undefined || params.b !== undefined) ? 'text' : 'vector';
    const { parsed } = await this.#request('POST', '/similarity', {
      body: params, timeoutMs, requestId: id, tag: 'similarity',
    });
    const errors = checkSimilarityResponse(parsed, {
      expectedMode: mode,
      ...(mode === 'text' ? { expectedKind: params.kind } : {}),
      transport: 'http',
    });
    if (errors.length) throw new LabError('INVALID_RESPONSE', `similarity response violates ${PROTOCOL_VERSION}: ${errors.join('; ')}`, { requestId: typeof parsed?.requestId === 'string' ? parsed.requestId : id, transport: 'http' });
    return { ...parsed, requestId: typeof parsed.requestId === 'string' ? parsed.requestId : id };
  }

  similarityText(a, b, options = {}) {
    return this.similarity({ a, b, ...options });
  }

  similarityVectors(aVector, bVector, options = {}) {
    return this.similarity({ aVector, bVector, ...options });
  }
}

export function createHttpClientFromEnv(overrides = {}) {
  return new LabHttpClient({
    baseUrl: overrides.baseUrl ?? process.env.LAB_BASE_URL ?? DEFAULT_BASE_URL,
    timeoutMs: overrides.timeoutMs ?? Number(process.env.LAB_TIMEOUT_MS || 30000),
    healthTimeoutMs: overrides.healthTimeoutMs ?? Number(process.env.LAB_HEALTH_TIMEOUT_MS || 5000),
  });
}
