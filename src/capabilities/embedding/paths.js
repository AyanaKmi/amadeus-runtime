import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = HERE;

const CANDIDATE_REPO_ROOT = path.resolve(HERE, '..', '..', '..');

function detectInPlaceRepo() {
  const relative = path.relative(CANDIDATE_REPO_ROOT, HERE);
  const normalized = relative.split(path.sep).join('/');
  const matchesLayout = process.platform === 'win32'
    ? normalized.toLowerCase() === 'src/capabilities/embedding'
    : normalized === 'src/capabilities/embedding';
  if (!matchesLayout) return false;
  if (!fs.existsSync(path.join(CANDIDATE_REPO_ROOT, 'package.json'))) return false;
  if (fs.existsSync(path.join(CANDIDATE_REPO_ROOT, 'scripts', 'embedding.mjs'))) return true;
  // Packaged desktop builds exclude scripts/ but keep the Electron main entry.
  return fs.existsSync(path.join(CANDIDATE_REPO_ROOT, 'electron', 'main.js'));
}

export const IS_IN_PLACE_REPO = detectInPlaceRepo();
export const REPO_ROOT = IS_IN_PLACE_REPO ? CANDIDATE_REPO_ROOT : PACKAGE_ROOT;
export const DEFAULT_MODEL_ID = 'Xenova/multilingual-e5-small';
/** Neutral storage root used when the package is consumed outside the repo and no appRoot is given. */
export const NEUTRAL_EMBEDDING_ROOT = path.join(os.tmpdir(), 'amadeus-embedding');
export const DEFAULT_RUNTIME_DIR = IS_IN_PLACE_REPO
  ? path.join(REPO_ROOT, 'output', 'ta01', 'phase01', 'node-inference')
  : path.join(NEUTRAL_EMBEDDING_ROOT, 'node-inference');
export const DEFAULT_MODEL_CACHE_DIR = path.join(DEFAULT_RUNTIME_DIR, 'model-cache');
export const DEFAULT_MODEL_DIR = path.join(
  DEFAULT_MODEL_CACHE_DIR,
  ...DEFAULT_MODEL_ID.split('/'),
);

const clean = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined);

/**
 * Resolve the application-owned base directory for default embedding storage.
 * Precedence: explicit options.appRoot -> in-place repo root -> neutral temp root.
 */
export function resolveEmbeddingDataRoot(options = {}) {
  const appRoot = clean(options.appRoot);
  if (appRoot) return path.resolve(appRoot);
  return IS_IN_PLACE_REPO ? REPO_ROOT : NEUTRAL_EMBEDDING_ROOT;
}

function defaultRuntimeDirFor(options = {}) {
  const appRoot = clean(options.appRoot);
  if (appRoot) return path.join(path.resolve(appRoot), 'node-inference');
  return DEFAULT_RUNTIME_DIR;
}

/**
 * Resolve model/runtime locations with no hard-coded machine paths and no network default model dir:
 * - runtimeDir: options.runtimeDir -> AMADEUS_EMBEDDING_RUNTIME_DIR -> TA01_NODE_INFERENCE_DIR
 *   -> options.appRoot/node-inference -> repo default (in-place) or tmpdir/amadeus-embedding
 * - modelDir: options.modelDir -> AMADEUS_EMBEDDING_MODEL_DIR -> <modelCacheDir>/<modelId>
 * The default only reuses a locally provisioned model; nothing is downloaded automatically.
 */
export function resolveEmbeddingPaths(options = {}) {
  const env = options.env ?? process.env;
  const appRoot = clean(options.appRoot);
  const runtimeDir = path.resolve(
    clean(options.runtimeDir)
      || clean(env.AMADEUS_EMBEDDING_RUNTIME_DIR)
      || clean(env.TA01_NODE_INFERENCE_DIR)
      || defaultRuntimeDirFor({ appRoot }),
  );
  const modelId = clean(options.modelId) || DEFAULT_MODEL_ID;
  const modelCacheDir = path.resolve(
    clean(options.modelCacheDir)
      || clean(options.cacheDir)
      || path.join(runtimeDir, 'model-cache'),
  );
  const modelDir = path.resolve(
    clean(options.modelDir)
      || clean(env.AMADEUS_EMBEDDING_MODEL_DIR)
      || path.join(modelCacheDir, ...modelId.split('/')),
  );
  const runtimeNodeModules = path.join(runtimeDir, 'node_modules');
  const transformersEntry = path.join(
    runtimeNodeModules, '@huggingface', 'transformers', 'dist', 'transformers.node.mjs',
  );
  const onnxRuntimePackage = path.join(runtimeNodeModules, 'onnxruntime-node', 'package.json');
  return {
    repoRoot: REPO_ROOT,
    inPlaceRepo: IS_IN_PLACE_REPO,
    appRoot: appRoot ? path.resolve(appRoot) : null,
    runtimeDir,
    runtimeNodeModules,
    transformersEntry,
    onnxRuntimePackage,
    modelCacheDir,
    modelId,
    modelDir,
    // transformers.js loads `localModelPath/<loadModelId>/...`; point at the parent of the model dir.
    localModelPath: path.dirname(modelDir),
    loadModelId: path.basename(modelDir),
  };
}

/** Default managed installation target (isolated from the phase01 experimental model cache). */
export function defaultInstallTarget(options = {}) {
  const modelId = clean(options.modelId) || DEFAULT_MODEL_ID;
  const appRoot = clean(options.appRoot);
  if (appRoot) {
    return path.resolve(path.join(appRoot, 'embedding-models', ...modelId.split('/')));
  }
  if (IS_IN_PLACE_REPO) {
    return path.resolve(path.join(REPO_ROOT, '.cache', 'embedding-models', ...modelId.split('/')));
  }
  return path.resolve(path.join(NEUTRAL_EMBEDDING_ROOT, 'embedding-models', ...modelId.split('/')));
}
