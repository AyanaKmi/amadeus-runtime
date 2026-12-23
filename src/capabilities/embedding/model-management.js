import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  IS_IN_PLACE_REPO,
  DEFAULT_MODEL_DIR,
  defaultInstallTarget,
  resolveEmbeddingPaths,
} from './paths.js';
import {
  checkModelFiles,
  checkRuntimeFiles,
  directoryStats,
  REQUIRED_MODEL_FILES,
} from './model-runtime.js';
import {
  DEFAULT_DOCUMENT_PREFIX,
  DEFAULT_QUERY_PREFIX,
  tryResolveModelIdentity,
} from './identity.js';
import { createEmbeddingProvider } from './provider.js';
import { EmbeddingError, ERROR_CODES, toErrorPayload } from './errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const INSTALL_MARKER = '.amadeus-embedding-install.json';
export const WORKER_ENTRY = path.join(HERE, 'worker.js');

function identityOptionsFor(options = {}, modelDirOverride) {
  const paths = resolveEmbeddingPaths({
    appRoot: options.appRoot,
    runtimeDir: options.runtimeDir,
    modelDir: modelDirOverride ?? options.modelDir,
    modelCacheDir: options.modelCacheDir,
    modelId: options.modelId,
    env: options.pathEnv ?? undefined,
  });
  return {
    paths,
    identity: {
      runtimeDir: paths.runtimeDir,
      modelDir: paths.modelDir,
      modelCacheDir: paths.modelCacheDir,
      modelId: options.modelId || paths.modelId,
      maxTokens: options.maxTokens,
      dtype: options.dtype,
      quantization: options.quantization,
      upstreamRevision: options.upstreamRevision,
      queryPrefix: options.queryPrefix,
      documentPrefix: options.documentPrefix ?? options.passagePrefix,
    },
  };
}

function isProtectedModelDir(target) {
  const resolved = path.resolve(target);
  if (resolved === path.resolve(DEFAULT_MODEL_DIR)) return true;
  if (!IS_IN_PLACE_REPO) return false;
  const experimentalRoot = path.resolve(REPO_ROOT, 'output', 'ta01', 'phase01');
  if (resolved === experimentalRoot || resolved.startsWith(`${experimentalRoot}${path.sep}`)) return true;
  return false;
}

function readMarker(dir) {
  const markerPath = path.join(dir, INSTALL_MARKER);
  if (!fs.existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Synchronous, no model start: model/runtime/config/installed state summary. */
export function statusEmbedding(options = {}) {
  const { paths, identity: identityOptions } = identityOptionsFor(options);
  const modelCheck = checkModelFiles(paths.modelDir);
  const runtimeCheck = checkRuntimeFiles(paths);
  const { identity, error } = tryResolveModelIdentity(identityOptions);
  const marker = readMarker(paths.modelDir);
  let providerState;
  if (!modelCheck.ok) providerState = 'uninstalled';
  else if (!runtimeCheck.ok) providerState = 'unavailable';
  else providerState = 'idle';
  return {
    ok: true,
    modelId: identityOptions.modelId,
    modelDir: paths.modelDir,
    runtimeDir: paths.runtimeDir,
    modelCacheDir: paths.modelCacheDir,
    installed: modelCheck.ok,
    installedCopy: Boolean(marker && marker.installedBy === 'amadeus-embedding'),
    installMarker: marker,
    runtimeAvailable: runtimeCheck.ok,
    missingModelFiles: modelCheck.missing,
    missingRuntimeFiles: runtimeCheck.missing,
    identity,
    modelFingerprint: identity.modelFingerprint,
    identityError: error ? toErrorPayload(error) : null,
    providerState,
    providerEnabledByDefault: false,
    workerSpawned: false,
  };
}

/** Synchronous diagnostics; never starts the model or a worker process. */
export function doctorEmbedding(options = {}) {
  const { paths, identity: identityOptions } = identityOptionsFor(options);
  const checks = [];
  const nodeVersion = process.versions.node;
  const [major, minor] = nodeVersion.split('.').map((n) => Number(n));
  const nodeOk = major > 22 || (major === 22 && minor >= 5);
  checks.push({
    name: 'node-version',
    ok: nodeOk,
    detail: `Node ${nodeVersion} (require >=22.5.0)`,
  });
  checks.push({
    name: 'worker-entry',
    ok: fs.existsSync(WORKER_ENTRY),
    detail: WORKER_ENTRY,
  });
  const modelCheck = checkModelFiles(paths.modelDir);
  checks.push({
    name: 'model-files',
    ok: modelCheck.ok,
    detail: modelCheck.ok
      ? `4 required files present in ${paths.modelDir}`
      : `missing: ${modelCheck.missing.join(', ')}`,
  });
  const runtimeCheck = checkRuntimeFiles(paths);
  checks.push({
    name: 'runtime-files',
    ok: runtimeCheck.ok,
    detail: runtimeCheck.ok
      ? `transformers + onnxruntime-node present in ${paths.runtimeNodeModules}`
      : `missing: ${runtimeCheck.missing.join(', ')}`,
  });
  const { identity, error } = tryResolveModelIdentity(identityOptions);
  checks.push({
    name: 'model-identity',
    ok: Boolean(identity.available),
    detail: identity.available
      ? `fingerprint=${identity.modelFingerprint} dimensions=${identity.dimensions} maxTokens=${identity.maxTokens}`
      : `${error?.code ?? 'INVALID_MODEL'}: ${error?.message ?? 'unavailable'}`,
  });
  if (identity.available) {
    checks.push({
      name: 'model-config',
      ok: identity.dimensions > 0 && identity.maxTokens > 0,
      detail: `dimensions=${identity.dimensions} maxTokens=${identity.maxTokens} pooling=${identity.pooling} normalization=${identity.normalization}`,
    });
  }
  if (modelCheck.ok) {
    checks.push({
      name: 'local-model-cache',
      ok: true,
      detail: `local directory ${paths.modelDir}; remote download disabled`,
    });
  }
  const ok = checks.every((check) => check.ok);
  return {
    ok,
    checks,
    modelId: identityOptions.modelId,
    modelDir: paths.modelDir,
    runtimeDir: paths.runtimeDir,
    modelCacheDir: paths.modelCacheDir,
    installed: modelCheck.ok,
    runtimeAvailable: runtimeCheck.ok,
    missingModelFiles: modelCheck.missing,
    missingRuntimeFiles: runtimeCheck.missing,
    identity,
    modelFingerprint: identity.modelFingerprint,
    identityError: error ? toErrorPayload(error) : null,
    workerSpawned: false,
  };
}

/** Real verification: starts the worker, loads the model, computes smoke vectors, disposes. */
export async function verifyEmbedding(options = {}) {
  const started = Date.now();
  const { paths, identity: identityOptions } = identityOptionsFor(options);
  const modelCheck = checkModelFiles(paths.modelDir);
  const runtimeCheck = checkRuntimeFiles(paths);
  const { identity, error: identityError } = tryResolveModelIdentity(identityOptions);
  if (!modelCheck.ok) {
    return {
      ok: false,
      code: ERROR_CODES.MODEL_NOT_FOUND,
      error: {
        code: ERROR_CODES.MODEL_NOT_FOUND,
        message: `local embedding model files are missing: ${modelCheck.missing.join(', ')}`,
        details: { missing: modelCheck.missing, modelDir: paths.modelDir },
      },
      modelDir: paths.modelDir,
      runtimeDir: paths.runtimeDir,
      identity,
      modelFingerprint: identity.modelFingerprint,
      durationMs: Date.now() - started,
    };
  }
  if (!runtimeCheck.ok) {
    return {
      ok: false,
      code: ERROR_CODES.MODEL_RUNTIME_MISSING,
      error: {
        code: ERROR_CODES.MODEL_RUNTIME_MISSING,
        message: 'node inference runtime files are missing',
        details: { missing: runtimeCheck.missing, runtimeDir: paths.runtimeDir },
      },
      modelDir: paths.modelDir,
      runtimeDir: paths.runtimeDir,
      identity,
      modelFingerprint: identity.modelFingerprint,
      durationMs: Date.now() - started,
    };
  }
  if (!identity.available) {
    return {
      ok: false,
      code: identityError?.code ?? ERROR_CODES.INVALID_MODEL,
      error: toErrorPayload(identityError ?? new EmbeddingError(ERROR_CODES.INVALID_MODEL, 'invalid model')),
      modelDir: paths.modelDir,
      runtimeDir: paths.runtimeDir,
      identity,
      modelFingerprint: null,
      durationMs: Date.now() - started,
    };
  }
  const provider = createEmbeddingProvider({
    ...options,
    enabled: true,
    runtimeDir: paths.runtimeDir,
    modelDir: paths.modelDir,
    modelCacheDir: paths.modelCacheDir,
    modelId: identityOptions.modelId,
    idleUnloadMs: options.idleUnloadMs ?? 0,
    pathEnv: options.pathEnv,
  });
  let outcome;
  try {
    const init = await provider.initialize();
    const queryStarted = performance.now();
    const vector = await provider.embedQuery(options.smokeQuery ?? 'embedding verification smoke query');
    const queryMs = Number((performance.now() - queryStarted).toFixed(2));
    const docs = await provider.embedDocuments(['embedding verification smoke document']);
    let sumSq = 0;
    for (let i = 0; i < vector.length; i += 1) {
      if (!Number.isFinite(vector[i])) {
        throw new EmbeddingError(ERROR_CODES.MODEL_OUTPUT_INVALID, 'smoke vector contains non-finite values');
      }
      sumSq += vector[i] * vector[i];
    }
    const norm = Math.sqrt(sumSq);
    if (vector.length !== identity.dimensions) {
      throw new EmbeddingError(
        ERROR_CODES.MODEL_OUTPUT_INVALID,
        `smoke vector dimensions ${vector.length} != identity dimensions ${identity.dimensions}`,
      );
    }
    if (!docs?.[0] || docs[0].length !== identity.dimensions) {
      throw new EmbeddingError(ERROR_CODES.MODEL_OUTPUT_INVALID, 'smoke document vector has unexpected dimensions');
    }
    if (Math.abs(norm - 1) > 1e-3) {
      throw new EmbeddingError(ERROR_CODES.MODEL_OUTPUT_INVALID, `smoke vector norm ${norm} is not ~1`);
    }
    const status = provider.status();
    outcome = {
      ok: true,
      code: null,
      error: null,
      modelDir: paths.modelDir,
      runtimeDir: paths.runtimeDir,
      identity,
      modelFingerprint: identity.modelFingerprint,
      model: init?.model ?? null,
      timings: init?.timings ?? null,
      smoke: {
        queryDimensions: vector.length,
        documentDimensions: docs[0].length,
        norm: Number(norm.toFixed(8)),
        queryMs,
      },
      memory: init?.memory ?? null,
      pid: init?.pid ?? null,
      workerStatus: status,
      disposed: false,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    outcome = {
      ok: false,
      code: error?.code ?? ERROR_CODES.INTERNAL,
      error: toErrorPayload(error),
      modelDir: paths.modelDir,
      runtimeDir: paths.runtimeDir,
      identity,
      modelFingerprint: identity.modelFingerprint,
      durationMs: Date.now() - started,
    };
  } finally {
    const disposed = await provider.dispose();
    outcome.dispose = disposed;
    outcome.disposed = Boolean(disposed?.ok && !disposed?.remainingChild);
    outcome.durationMs = Date.now() - started;
  }
  return outcome;
}

function copyModelFiles(sourceDir, tempDir) {
  fs.mkdirSync(tempDir, { recursive: true });
  for (const rel of REQUIRED_MODEL_FILES) {
    const normalized = rel.replaceAll('\\', '/');
    const src = path.join(sourceDir, rel);
    const dest = path.join(tempDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    void normalized;
  }
}

/**
 * Import a local model directory into an isolated target using a temp dir + atomic rename.
 * Idempotent for identical modelFingerprint; never deletes or modifies the source.
 */
export function installModel(options = {}) {
  if (typeof options.from !== 'string' || options.from.trim().length === 0) {
    throw new EmbeddingError(ERROR_CODES.INVALID_INPUT, 'install requires a source directory (from)');
  }
  const sourceDir = path.resolve(options.from);
  let stat;
  try {
    stat = fs.statSync(sourceDir);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_NOT_FOUND,
      `install source directory does not exist: ${sourceDir}`,
      { sourceDir },
    );
  }
  const sourceCheck = checkModelFiles(sourceDir);
  if (!sourceCheck.ok) {
    throw new EmbeddingError(
      ERROR_CODES.MODEL_NOT_FOUND,
      `install source model is incomplete: ${sourceCheck.missing.join(', ')}`,
      { sourceDir, missing: sourceCheck.missing },
    );
  }
  const { paths: sourcePaths, identity: sourceIdentityOptions } = identityOptionsFor(options, sourceDir);
  const sourceIdentity = sourcePaths ? tryResolveModelIdentity(sourceIdentityOptions) : null;
  if (!sourceIdentity?.identity?.available) {
    throw new EmbeddingError(
      sourceIdentity?.error?.code ?? ERROR_CODES.INVALID_MODEL,
      sourceIdentity?.error?.message ?? 'source model identity is invalid',
      { sourceDir },
    );
  }
  const identity = sourceIdentity.identity;
  const targetDir = path.resolve(options.to || defaultInstallTarget({
    appRoot: options.appRoot,
    modelId: identity.modelId,
  }));
  if (targetDir === sourceDir) {
    return {
      ok: true,
      alreadyInstalled: true,
      noop: true,
      source: sourceDir,
      target: targetDir,
      replaced: false,
      identity,
      modelFingerprint: identity.modelFingerprint,
    };
  }
  if (isProtectedModelDir(targetDir)) {
    throw new EmbeddingError(
      ERROR_CODES.INSTALL_FAILED,
      `refusing to install into protected/shared model directory: ${targetDir}`,
      { targetDir },
    );
  }
  const existingTarget = fs.existsSync(targetDir);
  let existingMarker = null;
  if (existingTarget) {
    const targetStat = fs.statSync(targetDir);
    if (!targetStat.isDirectory()) {
      throw new EmbeddingError(ERROR_CODES.INSTALL_FAILED, `install target is not a directory: ${targetDir}`, { targetDir });
    }
    existingMarker = readMarker(targetDir);
    if (existingMarker && existingMarker.installedBy === 'amadeus-embedding') {
      const existing = tryResolveModelIdentity({ modelDir: targetDir, modelId: options.modelId || identity.modelId });
      if (existing.identity?.available && existing.identity.modelFingerprint === identity.modelFingerprint) {
        return {
          ok: true,
          alreadyInstalled: true,
          noop: false,
          source: sourceDir,
          target: targetDir,
          replaced: false,
          identity: existing.identity,
          modelFingerprint: existing.identity.modelFingerprint,
        };
      }
    } else {
      throw new EmbeddingError(
        ERROR_CODES.INSTALL_FAILED,
        `install target already exists and is not an installed copy (no marker): ${targetDir}`,
        { targetDir },
      );
    }
  }

  const parentDir = path.dirname(targetDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tempDir = path.join(parentDir, `.install-${path.basename(targetDir)}-${suffix}`);
  let backupDir = null;
  try {
    copyModelFiles(sourceDir, tempDir);
    const copied = tryResolveModelIdentity({ ...identityOptionsFor(options, tempDir).identity, modelDir: tempDir, refresh: true });
    if (!copied.identity?.available || copied.identity.modelFingerprint !== identity.modelFingerprint) {
      throw new EmbeddingError(
        ERROR_CODES.INSTALL_FAILED,
        'copied model files do not match source model identity',
        { sourceDir, targetDir: tempDir },
      );
    }
    const marker = {
      schemaVersion: 1,
      installedBy: 'amadeus-embedding',
      modelId: identity.modelId,
      modelFingerprint: identity.modelFingerprint,
      installedAt: new Date().toISOString(),
      source: sourceDir,
    };
    fs.writeFileSync(path.join(tempDir, INSTALL_MARKER), `${JSON.stringify(marker, null, 2)}\n`);
    if (existingTarget) {
      backupDir = path.join(parentDir, `.backup-${path.basename(targetDir)}-${suffix}`);
      fs.renameSync(targetDir, backupDir);
      try {
        fs.renameSync(tempDir, targetDir);
      } catch (error) {
        try {
          fs.renameSync(backupDir, targetDir);
        } catch {
          // best-effort rollback
        }
        backupDir = null;
        throw error;
      }
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // leftover backup is harmless, leave it
      }
      backupDir = null;
    } else {
      fs.renameSync(tempDir, targetDir);
    }
    const targetIdentity = tryResolveModelIdentity({
      ...identityOptionsFor(options, targetDir).identity,
      modelDir: targetDir,
      refresh: true,
    });
    return {
      ok: true,
      alreadyInstalled: false,
      noop: false,
      source: sourceDir,
      target: targetDir,
      replaced: existingTarget,
      identity: targetIdentity.identity?.available ? targetIdentity.identity : identity,
      modelFingerprint: identity.modelFingerprint,
      bytes: directoryStats(targetDir).bytes,
      marker,
    };
  } catch (error) {
    if (fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    if (error instanceof EmbeddingError) throw error;
    // Windows antivirus / file lock can cause transient rename failures; retry once.
    if (error?.code === 'EPERM' || error?.code === 'EBUSY') {
      sleepSync(120);
    }
    throw new EmbeddingError(
      ERROR_CODES.INSTALL_FAILED,
      `failed to install model: ${String(error?.message ?? error)}`,
      { sourceDir, targetDir, causeCode: error?.code ?? null },
    );
  }
}

/**
 * Uninstall an installed copy only. Requires an explicit isolated target, marker and confirmation.
 * Refuses the default/experimental model directories and arbitrary non-marker directories.
 */
export function uninstallModel(options = {}) {
  const rawTarget = options.modelDir || options.target || options.dir;
  if (typeof rawTarget !== 'string' || rawTarget.trim().length === 0) {
    throw new EmbeddingError(
      ERROR_CODES.UNINSTALL_REFUSED,
      'uninstall requires an explicit isolated model directory (modelDir/target)',
      { reason: 'explicit-target-required' },
    );
  }
  if (options.yes !== true && options.confirm !== true) {
    throw new EmbeddingError(
      ERROR_CODES.UNINSTALL_REFUSED,
      'uninstall requires explicit confirmation (--yes)',
      { reason: 'confirmation-required', target: rawTarget },
    );
  }
  const targetDir = path.resolve(rawTarget);
  if (isProtectedModelDir(targetDir)) {
    throw new EmbeddingError(
      ERROR_CODES.UNINSTALL_REFUSED,
      `refusing to uninstall protected/shared model directory: ${targetDir}`,
      { reason: 'protected-model-dir', target: targetDir },
    );
  }
  if (!fs.existsSync(targetDir)) {
    return { ok: true, removed: false, alreadyAbsent: true, target: targetDir };
  }
  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) {
    throw new EmbeddingError(
      ERROR_CODES.UNINSTALL_REFUSED,
      `uninstall target is not a directory: ${targetDir}`,
      { reason: 'not-a-directory', target: targetDir },
    );
  }
  const marker = readMarker(targetDir);
  if (!marker || marker.installedBy !== 'amadeus-embedding') {
    throw new EmbeddingError(
      ERROR_CODES.UNINSTALL_REFUSED,
      `refusing to delete directory that is not an installed embedding model copy: ${targetDir}`,
      { reason: 'not-an-installed-copy', target: targetDir },
    );
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
  return {
    ok: true,
    removed: true,
    alreadyAbsent: false,
    target: targetDir,
    marker,
  };
}

/** Host processes own their worker child; CLI has no shared daemon to unload. */
export async function unloadEmbedding(options = {}) {
  if (options.provider && typeof options.provider.unload === 'function') {
    const result = await options.provider.unload();
    return { ok: true, unloaded: true, via: 'provider', result };
  }
  return {
    ok: true,
    unloaded: false,
    reason: 'no-active-provider',
    note: 'Embedding workers are per-process child processes; call provider.unload()/dispose() in the owning process.',
  };
}
