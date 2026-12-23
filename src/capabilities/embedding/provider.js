import { createWorkerClient } from './worker-client.js';
import { checkModelFiles, checkRuntimeFiles } from './model-runtime.js';
import { resolveEmbeddingPaths } from './paths.js';
import { resolveModelIdentity, tryResolveModelIdentity, ENCODING_PIPELINE_VERSION } from './identity.js';
import { EmbeddingError, ERROR_CODES, toErrorPayload } from './errors.js';

// Standalone (@amadeus/embedding packed workspace) direct library-call protocol
// semantics. These are NOT the formal product configuration defaults:
//   - omitted maxTokens means "use the loaded model's own max token limit"
//     (model-runtime resolves it; local models default to 512). Formal runtime
//     config always supplies EMBEDDING_DEFAULTS.maxTokens from the runtime
//     embedding descriptor via the business entry (src/bot/corpus/runtime.js).
//   - idleUnloadMs fallback 30000 ms is a direct library lifecycle default for
//     unmanaged callers; the formal runtime entry supplies the descriptor's
//     idleUnloadMs (300000 ms).
// Keep this module self-contained: never import files outside this package.
const DIRECT_CALL_UNSPECIFIED_MAX_TOKENS = undefined;
const DIRECT_CALL_PROTOCOL_DEFAULTS = Object.freeze({
  dtype: 'q8',
  maxTokens: DIRECT_CALL_UNSPECIFIED_MAX_TOKENS,
  threadCount: null,
  batchSize: 16,
  maxQueue: 32,
  maxInputChars: 100000,
  idleUnloadMs: 30000,
  requestTimeoutMs: 30000,
  initTimeoutMs: 60000,
});

const MEMORY_OWNED_CODES = new Set([
  ERROR_CODES.MODEL_NOT_FOUND,
  ERROR_CODES.MODEL_RUNTIME_MISSING,
  ERROR_CODES.MODEL_LOAD_FAILED,
  ERROR_CODES.INVALID_MODEL,
  ERROR_CODES.WORKER_START_FAILED,
  ERROR_CODES.WORKER_CRASHED,
  ERROR_CODES.WORKER_UNAVAILABLE,
  ERROR_CODES.WORKER_PROTOCOL_ERROR,
  ERROR_CODES.MODEL_OUTPUT_INVALID,
  ERROR_CODES.INTERNAL,
]);

export function createEmbeddingProvider(options = {}) {
  const enabled = options.enabled === true;
  const usingBuiltinWorker = !options.workerScript;
  const pathOptions = {
    appRoot: options.appRoot,
    runtimeDir: options.runtimeDir,
    modelDir: options.modelDir,
    modelCacheDir: options.modelCacheDir,
    modelId: options.modelId,
    env: options.pathEnv ?? undefined,
  };
  const paths = resolveEmbeddingPaths({
    appRoot: pathOptions.appRoot,
    runtimeDir: pathOptions.runtimeDir,
    modelDir: pathOptions.modelDir,
    modelCacheDir: pathOptions.modelCacheDir,
    modelId: pathOptions.modelId,
    env: pathOptions.env,
  });
  const identityOptions = {
    runtimeDir: paths.runtimeDir,
    modelDir: paths.modelDir,
    modelCacheDir: paths.modelCacheDir,
    modelId: pathOptions.modelId || paths.modelId,
    maxTokens: options.maxTokens,
    dtype: options.dtype,
    quantization: options.quantization,
    upstreamRevision: options.upstreamRevision,
    queryPrefix: options.queryPrefix,
    documentPrefix: options.documentPrefix ?? options.passagePrefix,
  };

  let disposed = false;
  let disposing = false;
  let disposePromise = null;
  let initPromise = null;
  let lastError = null;
  let lastIdentity = null;
  let lastInitializeResult = null;

  const client = createWorkerClient({
    workerScript: options.workerScript,
    nodePath: options.nodePath,
    workerArgs: options.workerArgs,
    env: options.env,
    appRoot: options.appRoot,
    runtimeDir: paths.runtimeDir,
    modelCacheDir: paths.modelCacheDir,
    modelDir: paths.modelDir,
    modelId: pathOptions.modelId || paths.modelId,
    // Formal runtime config callers pass descriptor defaults explicitly (see
    // src/bot/corpus/runtime.js#embeddingOptionsFromConfig). Direct standalone
    // callers get the documented protocol defaults above.
    dtype: options.dtype ?? DIRECT_CALL_PROTOCOL_DEFAULTS.dtype,
    maxTokens: options.maxTokens === undefined ? DIRECT_CALL_UNSPECIFIED_MAX_TOKENS : options.maxTokens,
    threadCount: options.threadCount ?? DIRECT_CALL_PROTOCOL_DEFAULTS.threadCount,
    batchSize: options.batchSize ?? DIRECT_CALL_PROTOCOL_DEFAULTS.batchSize,
    maxQueue: options.maxQueue ?? DIRECT_CALL_PROTOCOL_DEFAULTS.maxQueue,
    maxInputChars: options.maxInputChars ?? DIRECT_CALL_PROTOCOL_DEFAULTS.maxInputChars,
    idleUnloadMs: options.idleUnloadMs ?? DIRECT_CALL_PROTOCOL_DEFAULTS.idleUnloadMs,
    idleUnloadAction: options.idleUnloadAction ?? 'exit',
    queryPrefix: options.queryPrefix ?? 'query: ',
    documentPrefix: options.documentPrefix ?? options.passagePrefix ?? 'passage: ',
    requestTimeoutMs: options.requestTimeoutMs ?? DIRECT_CALL_PROTOCOL_DEFAULTS.requestTimeoutMs,
    initTimeoutMs: options.initTimeoutMs ?? DIRECT_CALL_PROTOCOL_DEFAULTS.initTimeoutMs,
    gracefulShutdownTimeoutMs: options.gracefulShutdownTimeoutMs ?? 3000,
    vectorType: options.vectorType ?? 'float32',
    autoRestart: options.autoRestart !== false,
    workerConfig: options.workerConfig,
    onEvent: (event) => {
      if (event.type === 'worker-crash') {
        lastError = {
          code: ERROR_CODES.WORKER_CRASHED,
          message: `embedding worker crashed (code=${event.code ?? 'null'}, signal=${event.signal ?? 'null'})`,
          details: { exitCode: event.code, signal: event.signal },
        };
      }
    },
  });

  function recordError(error) {
    const payload = toErrorPayload(error);
    if (MEMORY_OWNED_CODES.has(payload.code)) lastError = payload;
  }

  function getModelIdentity(callOptions = {}) {
    const { identity } = tryResolveModelIdentity({ ...identityOptions, refresh: callOptions?.refresh === true });
    lastIdentity = identity;
    return identity;
  }

  function preflight() {
    if (!usingBuiltinWorker || options.preflight === false) return null;
    const modelCheck = checkModelFiles(paths);
    if (!modelCheck.ok) {
      throw new EmbeddingError(
        ERROR_CODES.MODEL_NOT_FOUND,
        `local embedding model files are missing: ${modelCheck.missing.join(', ')}`,
        { modelId: paths.modelId, modelDir: paths.modelDir, missing: modelCheck.missing },
      );
    }
    const runtimeCheck = checkRuntimeFiles(paths);
    if (!runtimeCheck.ok) {
      throw new EmbeddingError(
        ERROR_CODES.MODEL_RUNTIME_MISSING,
        'node inference runtime files are missing',
        { missing: runtimeCheck.missing, runtimeDir: paths.runtimeDir },
      );
    }
    const identity = resolveModelIdentity(identityOptions);
    lastIdentity = identity;
    return identity;
  }

  function assertUsable() {
    if (disposed || disposing) {
      throw new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding provider has been disposed');
    }
    if (!enabled) {
      throw new EmbeddingError(
        ERROR_CODES.EMBEDDING_DISABLED,
        'embedding provider is disabled (enabled=false)',
      );
    }
  }

  async function initialize() {
    if (disposed || disposing) {
      throw new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding provider has been disposed');
    }
    if (!enabled) {
      throw new EmbeddingError(
        ERROR_CODES.EMBEDDING_DISABLED,
        'embedding provider is disabled (enabled=false)',
      );
    }
    if (initPromise) return initPromise;
    const promise = (async () => {
      const identity = preflight();
      const result = await client.initialize();
      const model = result?.model ?? null;
      const expectedDimensions = identity?.dimensions;
      if (expectedDimensions && model?.dimensions && model.dimensions !== expectedDimensions) {
        throw new EmbeddingError(
          ERROR_CODES.INVALID_MODEL,
          `worker model dimensions ${model.dimensions} do not match model identity ${expectedDimensions}`,
          { expectedDimensions, actualDimensions: model.dimensions },
        );
      }
      lastError = null;
      lastInitializeResult = {
        model,
        timings: result?.timings ?? null,
        memory: result?.memory ?? null,
        pid: result?.pid ?? null,
        workerLoadMs: result?.timings?.totalLoadMs ?? null,
      };
      return {
        ...result,
        modelIdentity: identity ?? getModelIdentity(),
        pid: result?.pid ?? null,
      };
    })();
    initPromise = promise;
    promise.catch((error) => {
      recordError(error);
    }).finally(() => {
      if (initPromise === promise) initPromise = null;
    });
    return promise;
  }

  async function embedQuery(text, callOptions = {}) {
    assertUsable();
    try {
      preflight();
      const vector = await client.embedQuery(text, {
        signal: callOptions.signal,
        timeoutMs: callOptions.timeoutMs,
      });
      lastError = null;
      return vector;
    } catch (error) {
      recordError(error);
      throw error;
    }
  }

  async function embedDocuments(texts, callOptions = {}) {
    assertUsable();
    try {
      preflight();
      const vectors = await client.embedDocuments(texts, {
        signal: callOptions.signal,
        timeoutMs: callOptions.timeoutMs,
        batchSize: callOptions.batchSize,
      });
      lastError = null;
      return vectors;
    } catch (error) {
      recordError(error);
      throw error;
    }
  }

  function status() {
    const snapshot = client.snapshot();
    const modelCheck = checkModelFiles(paths);
    const runtimeCheck = checkRuntimeFiles(paths);
    const installed = modelCheck.ok;
    const runtimeAvailable = runtimeCheck.ok;
    const identity = getModelIdentity();
    let state;
    if (disposed) state = 'stopped';
    else if (disposing) state = 'stopping';
    else if (!enabled) state = 'disabled';
    else if (snapshot.workerAlive && (snapshot.modelLoaded || snapshot.pending > 0)) {
      state = snapshot.pending > 0 ? 'busy' : 'ready';
    } else if (usingBuiltinWorker && !installed) state = 'uninstalled';
    else if (usingBuiltinWorker && !runtimeAvailable) state = 'unavailable';
    else if (lastError && MEMORY_OWNED_CODES.has(lastError.code)) state = 'failed';
    else if (snapshot.workerAlive) state = 'idle';
    else state = 'idle';
    return {
      state,
      enabled,
      model: identity,
      modelIdentity: identity,
      installed,
      runtimeAvailable,
      runtimeDir: paths.runtimeDir,
      modelDir: paths.modelDir,
      missingModelFiles: installed ? [] : modelCheck.missing,
      missingRuntimeFiles: runtimeAvailable ? [] : runtimeCheck.missing,
      pid: snapshot.workerAlive ? snapshot.pid : null,
      lastPid: snapshot.pid ?? null,
      pending: snapshot.pending,
      queueDepth: snapshot.pending,
      workerAlive: snapshot.workerAlive,
      modelLoaded: snapshot.modelLoaded,
      workerStarted: snapshot.spawnCount > 0,
      workerSpawns: snapshot.spawnCount,
      disposing,
      disposed,
      lastError: lastError ?? null,
      lastEvent: snapshot.lastEvent ?? null,
      lastExit: snapshot.lastExit ?? null,
      lastCrash: snapshot.lastCrash ?? null,
      lastWorkerError: snapshot.lastWorkerError ?? null,
      lastInitialize: lastInitializeResult,
      encodingPipelineVersion: ENCODING_PIPELINE_VERSION,
    };
  }

  async function unload() {
    if (disposed || disposing) {
      throw new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding provider has been disposed');
    }
    if (!enabled) {
      throw new EmbeddingError(ERROR_CODES.EMBEDDING_DISABLED, 'embedding provider is disabled (enabled=false)');
    }
    const snapshot = client.snapshot();
    if (!snapshot.workerAlive) {
      return { ok: true, unloaded: false, reason: 'no-worker' };
    }
    try {
      return await client.unload();
    } catch (error) {
      recordError(error);
      throw error;
    }
  }

  async function workerStatus() {
    if (disposed || disposing) {
      throw new EmbeddingError(ERROR_CODES.DISPOSED, 'embedding provider has been disposed');
    }
    if (!enabled) {
      throw new EmbeddingError(ERROR_CODES.EMBEDDING_DISABLED, 'embedding provider is disabled (enabled=false)');
    }
    if (!client.snapshot().workerAlive) {
      return { ...status(), workerStatusAvailable: false };
    }
    try {
      const result = await client.workerStatus();
      return { ...result, workerStatusAvailable: true };
    } catch (error) {
      recordError(error);
      throw error;
    }
  }

  function dispose() {
    if (disposePromise) return disposePromise;
    disposing = true;
    disposePromise = (async () => {
      initPromise = null;
      let result;
      try {
        result = await client.dispose();
      } finally {
        disposed = true;
        disposing = false;
      }
      return result;
    })();
    return disposePromise;
  }

  return {
    initialize,
    embedQuery,
    embedDocuments,
    status,
    getModelIdentity,
    dispose,
    close: dispose,
    unload,
    workerStatus,
    options: {
      enabled,
      modelId: pathOptions.modelId || paths.modelId,
      modelDir: paths.modelDir,
      runtimeDir: paths.runtimeDir,
      encodingPipelineVersion: ENCODING_PIPELINE_VERSION,
    },
  };
}
