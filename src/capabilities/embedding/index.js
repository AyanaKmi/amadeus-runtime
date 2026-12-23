export { createEmbeddingProvider } from './provider.js';
export { EmbeddingError, ERROR_CODES, toErrorPayload, fromErrorPayload } from './errors.js';
export {
  resolveEmbeddingPaths,
  resolveEmbeddingDataRoot,
  defaultInstallTarget,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_DIR,
  DEFAULT_MODEL_CACHE_DIR,
  DEFAULT_RUNTIME_DIR,
  NEUTRAL_EMBEDDING_ROOT,
  PACKAGE_ROOT,
  IS_IN_PLACE_REPO,
  REPO_ROOT,
} from './paths.js';
export {
  resolveModelIdentity,
  tryResolveModelIdentity,
  unavailableModelIdentity,
  clearIdentityCache,
  hashFileSync,
  ENCODING_PIPELINE_VERSION,
  DEFAULT_QUERY_PREFIX,
  DEFAULT_DOCUMENT_PREFIX,
} from './identity.js';
export {
  checkModelFiles,
  checkRuntimeFiles,
  REQUIRED_MODEL_FILES,
  directoryStats,
} from './model-runtime.js';
export {
  statusEmbedding as statusEmbedding,
  doctorEmbedding as doctorEmbedding,
  verifyEmbedding as verifyEmbedding,
  installModel,
  uninstallModel,
  unloadEmbedding,
  INSTALL_MARKER,
  // Short verb aliases matching the model-management contract naming.
  statusEmbedding as status,
  doctorEmbedding as doctor,
  verifyEmbedding as verify,
  installModel as install,
  uninstallModel as uninstall,
  unloadEmbedding as unload,
} from './model-management.js';
export { createWorkerClient, DEFAULT_WORKER_SCRIPT, CLIENT_DEFAULTS } from './worker-client.js';
