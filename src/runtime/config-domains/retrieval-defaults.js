// Public-safe pure retrieval defaults/enums. No I/O, no runtime config imports.
// Shared by the private config domain descriptor registry and public-safe
// consumers (src/bot/corpus/hybrid.js, src/bot/corpus/search.js) so the public
// export closure does not need the full private descriptor composition graph.
export const RETRIEVAL_DEFAULTS = Object.freeze({
  mode: 'lexical',
  hybrid: Object.freeze({
    candidateK: 50,
    finalK: 10,
    rrfK: 60,
    lexicalWeight: 0.5,
    denseWeight: 0.5,
    identifierProtection: Object.freeze({
      enabled: true,
      retentionK: 1,
      applyToAll: false
    })
  }),
  confidence: Object.freeze({ mode: 'diagnostic' })
});

export const RETRIEVAL_MODES = Object.freeze(['lexical', 'hybrid', 'auto']);
export const CONFIDENCE_MODES = Object.freeze(['off', 'diagnostic', 'enforce']);
