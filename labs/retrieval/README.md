# Retrieval Lab (self-contained)

Retrieval algorithms and an offline synthetic evaluation pipeline. This is a **Retrieval Pipeline** (candidate recall → lexical/dense ranking → fusion → identifier protection → Top-K with source locators → context assembly → metrics), not a complete RAG system: no answer-generation model is called (`generation.status = NOT_RUN`), and no reranker is implemented.

## Source layout

```text
labs/retrieval/
├── src/
│   ├── vector-index.mjs            # experimental in-memory exact Float32 scan (not the persistent formal vector-index manager)
│   ├── vector-cache.mjs            # experimental side-car content-addressed vector cache (different layout from formal manager)
│   ├── providers.mjs               # deterministic test provider + optional real-model provider
│   ├── lexical.mjs                 # thin adapter over formal LexicalCoreIndex (H0-core / hybrid lexical branch)
│   ├── formal-bm25.mjs             # formal CorpusSearch adapter (H0-formal, separate caliber)
│   ├── fusion.mjs                  # formal rank-fusion RRF + labs-only candidate union
│   ├── identifier-protection.mjs   # thin adapter over formal hybrid-identifiers (keeps QUERY_TYPES)
│   ├── query-rewrite.mjs           # deterministic rewrite (no LLM): decomposition, spacing, aliases, token split
│   ├── admission.mjs               # diagnostic/enforce evidence-sufficiency features; model answer NOT_RUN
│   ├── bootstrap.mjs               # deterministic paired query/group bootstrap
│   ├── evaluation.mjs              # adapter over scripts/retrieval-eval/metrics.mjs
│   └── experiment-core.mjs         # H0-formal/H0-core/H1..H7 runner
├── data/
│   ├── synthetic-documents.json    # 7 self-authored CC0 documents with paragraph IDs
│   └── synthetic-dataset.json      # 10 hand-authored queries, graded labels, hard cases
├── run-synthetic-pipeline.mjs      # canonical offline reproducible pipeline + evaluator
├── bench-vector.mjs                # synthetic vector scan benchmark (algorithm/perf only)
├── run-experiment.mjs              # original experiment CLI; supply --dataset/--corpus/--config explicitly
├── run-dev-ablation.mjs            # original real-model ablation CLI; legacy fixtures are not bundled
└── README.md
```

## Formal algorithm consumption vs experiment-specific differences

Consumed directly from the formal modules (no duplicated algorithm):

- `lexical.mjs` delegates indexing/scoring/features to `src/bot/corpus/lexical-core.js#LexicalCoreIndex` and `query-analysis.js`. Labs-only adapter concerns: active-only fixture eligibility (`passesFloor` identity/authority gate, expiry, explicit `excludedItemIds`/`excludedChunkIds`) and `featuresFor()` returning `null` for unknown ids.
- `fusion.mjs` re-exports `targetIdOf`/`normalizeRanking`/`rankMap` and delegates `rrfFuse`/weighted/standard/multi-query RRF to `src/bot/corpus/rank-fusion.js#fuseRankings`. H2 `candidateUnionRanking` stays labs-only (best-source-rank union, no raw score sum).
- `identifier-protection.mjs` is a thin re-export adapter over `src/bot/corpus/hybrid-identifiers.js`; only the frozen labs `QUERY_TYPES` constant is local.
- `formal-bm25.mjs` wraps formal `CorpusSearch` (H0-formal, composite ranking) separately from H0-core.
- `admission.mjs` and `query-rewrite.mjs` use formal `query-analysis.js`/identifier extraction, but their feature/classifier and deterministic rewrite policy remain lab experiments (formal `src/bot/corpus/admission.js` serves a different role and is not the same API).
- `bootstrap.mjs` is a lab statistics experiment; `evaluation.mjs` delegates metrics to `scripts/retrieval-eval/metrics.mjs`.

Intentionally kept separate (real semantic/lifecycle difference, not merged):

- `vector-index.mjs`/`vector-cache.mjs` are in-memory exact-scan and single-directory side-car cache experiments; they are not the formal persistent multi-generation `the private corpus vector-index manager` manager (on-disk generations/pointers/invalidation/GC/recovery).
- `providers.mjs` uses `labs/embedding/src/client.mjs` or a direct local transformer adapter; `labs/embedding` remains a separate experimental worker copy with different lifecycle/thread/batch options from the formal `src/capabilities/embedding/*` provider package.
- Synthetic chunking/context formatting (`run-synthetic-pipeline.mjs`) and lab data are self-authored CC0 fixtures, not formal corpus import/citation code.

Dependency closure (relative imports preserved, no private absolute paths):

- `src/bot/corpus/` (`query-analysis.js`, `search.js`, `admission.js`, `lexical-core.js`, `rank-fusion.js`, `hybrid-identifiers.js`, `access.js`, `citations.js`, `domain.js`, `metrics.js`, `read-model.js`, `schema.js`, `hybrid.js`, `evidence-assessment.js`, `proposal-schema.js`)
- `src/bot/context-scope/` (`core/errors.js`, `core/scope.js`, `application/derived.js`)
- `src/capabilities/rag/citation-label.js`
- `src/runtime/context-identity.js`
- `scripts/retrieval-eval/` (`metrics.mjs`, `dataset.mjs`, `desensitize.mjs`, `util.mjs`, `identifiers.mjs`)

## Synthetic dataset provenance

The original private-repository fixtures were inspected:

- `test/fixtures/retrieval/` legacy fixture: synthetic, self-authored.
- `test/fixtures/retrieval/phase03b/`: self-authored CC0-1.0 corpus, machine-assisted L3 labels.

This public lab authors a smaller synthetic set from scratch (CC0-1.0) with explicit `docId`/`paragraphId` provenance, graded relevance labels, stale/superseded distractors, identifier queries, a multi-evidence query, mixed-script Japanese, cross-lingual no-lexical-overlap query, and an unanswerable probe. It contains no private corpus, real user records, or external data.

## Canonical offline pipeline

From the repository root:

```powershell
# deterministic fixture vectors only (offline, no model required)
node labs/retrieval/run-synthetic-pipeline.mjs --provider deterministic --out <temp.json>

# optional local real model (not bundled/downloaded); set env first:
#   $env:AMADEUS_EMBEDDING_RUNTIME_DIR = "<local node-inference dir>"
node labs/retrieval/run-synthetic-pipeline.mjs --provider both --out <temp.json>

# tests
node --test test/retrieval-synthetic-pipeline.mjs
node test/retrieval-formal-consumption-unit.mjs
npm run test:labs
```

Stages and outputs in the JSON report:

1. **Load**: validates synthetic provenance (`synthetic:true`, license) from `data/synthetic-documents.json`.
2. **Segment**: deterministic sentence-boundary packing with hard split (`maxChunkChars=220`), exact `charStart`/`charEnd`, chunk IDs `docId#paragraphId#cN`, heading path; builds `retrieval-dataset-1` corpus items/chunks and validates with `validateCorpus`/`validateDataset`.
3. **Index**: `ExperimentContext` builds exact vector index (dimensions 32 deterministic fixture or 384 real model) and `LexicalIndex` BM25 over active, eligible items; superseded docs are excluded.
4. **Query / Top-K**: variants `H0-core`, `H0-formal`, `H1`, `H4`, `H5` (identifier protection), `H7` (deterministic rewrite + multi-query RRF), both item and chunk targets, `finalK=10`, `candidateK=50`.
5. **Source locator**: each Top-K chunk resolves to `{docId, paragraphId, heading, chunkId, charStart, charEnd}`.
6. **Context assembly**: primary `H5` chunk ranking produces a character-budgeted context (default 800 chars, up to 5 citations) with `[n] doc=... paragraph=... chunk=... chars=...` headers; `truncated` is explicit.
7. **Metrics**: existing `scripts/retrieval-eval/metrics.mjs` computes Hit@1/5, Recall@5/10, Precision@5/10, MRR, NDCG@10, abstention falseRecall/falseReject, multi-evidence complete recall and latency P50/P95; pipeline adds `candidateStats` (`noResultRate`, mean/max returned candidates), per-query counts, context citation stats and category breakdown.
8. **Generation**: explicitly `NOT_RUN`; admission is diagnostic-only and is not factual correctness probability.

## Reading the results

- Deterministic fixture vectors are hash-derived **test vectors** (`semanticQuality: NOT_SEMANTIC_DETERMINISTIC_TEST_VECTORS`). Dense/hybrid numbers in that run validate plumbing and ranking algorithms only.
- Real-model runs use a locally supplied ONNX model via the sibling embedding worker (`semanticQuality: real local model vectors...`). If model/runtime is absent, the run reports `status: NOT_RUN`/`BLOCKED`; it never substitutes deterministic vectors.
- Small synthetic dataset metrics are regression/functional checks, **not production accuracy**.
- `H0-core` (isolated lexical core) and `H0-formal` (production `CorpusSearch` adapter over in-memory snapshot) are separate calibers and never mixed.
- `run-experiment.mjs` / `run-dev-ablation.mjs` are preserved legacy harnesses. They expect explicit `--dataset`/`--corpus`/`--config` inputs and real-model paths; legacy phase fixtures are not bundled. Prefer `run-synthetic-pipeline.mjs` for the self-contained reproduction.

## Environment variables

- `AMADEUS_EMBEDDING_RUNTIME_DIR` (or legacy `TA01_NODE_INFERENCE_DIR`): node-inference runtime root; default `runtime/node-inference` (absent).
- `AMADEUS_EMBEDDING_MODEL_DIR`: explicit local model directory override.
- `AMADEUS_EMBEDDING_MODEL_CACHE_DIR`: model cache root override.
