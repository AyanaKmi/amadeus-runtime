import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const DEFAULT_RUNTIME_DIR = path.resolve(
  process.env.AMADEUS_EMBEDDING_RUNTIME_DIR
    || process.env.TA01_NODE_INFERENCE_DIR
    || path.join(REPO_ROOT, 'runtime', 'node-inference'),
);
export const DEFAULT_MODEL_ID = 'Xenova/multilingual-e5-small';

/**
 * Resolve the model and runtime locations without hard-coding machine paths.
 * Override the node-inference directory with options.runtimeDir,
 * AMADEUS_EMBEDDING_RUNTIME_DIR, or legacy TA01_NODE_INFERENCE_DIR.
 * Override the cache root with options.modelCacheDir or AMADEUS_EMBEDDING_MODEL_CACHE_DIR.
 */
export function resolvePaths(options = {}) {
  const runtimeDir = path.resolve(
    options.runtimeDir || DEFAULT_RUNTIME_DIR,
  );
  const modelCacheDir = path.resolve(
    options.modelCacheDir
      || process.env.AMADEUS_EMBEDDING_MODEL_CACHE_DIR
      || path.join(runtimeDir, 'model-cache'),
  );
  const modelId = options.modelId || DEFAULT_MODEL_ID;
  const modelDir = path.resolve(
    options.modelDir || path.join(modelCacheDir, ...modelId.split('/')),
  );
  const runtimeNodeModules = path.join(runtimeDir, 'node_modules');
  const transformersEntry = path.join(
    runtimeNodeModules, '@huggingface', 'transformers', 'dist', 'transformers.node.mjs',
  );
  const onnxRuntimePackage = path.join(runtimeNodeModules, 'onnxruntime-node', 'package.json');
  return {
    repoRoot: REPO_ROOT,
    runtimeDir,
    runtimeNodeModules,
    transformersEntry,
    onnxRuntimePackage,
    modelCacheDir,
    modelId,
    modelDir,
    // transformers.js loads `localModelPath/<modelId>/...`; point at the parent of the model dir.
    localModelPath: path.dirname(modelDir),
    loadModelId: path.basename(modelDir),
  };
}
