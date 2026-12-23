// Public showcase runtime entry.
// Exposes the local in-memory host, synthetic corpus and explicit local tools.
export {
  createShowcaseRuntime,
  RUNTIME_NAME,
  SHOWCASE_IDENTITY,
  SHOWCASE_SAFETY,
  SHOWCASE_MEMORY,
  SHOWCASE_LIMITS
} from './runtime-host.js';
export { createMockModel, MOCK_MODEL_ID } from './mock-model.js';
export { SYNTHETIC_CORPUS, tokenize, searchCorpus, createCorpusRetrievalProvider } from './corpus.js';
export { createSyntheticTools } from './tools.js';
