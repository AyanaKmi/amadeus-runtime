# Embedding Worker Lab

Experimental Node.js embedding worker + client with a stdio JSONL protocol. No model weights, `node_modules`, or virtual environments are bundled, and nothing is downloaded automatically.

## Source layout

```text
labs/embedding/
├── src/
│   ├── client.mjs          # createEmbeddingWorker(): initialize, embedQuery, embedDocuments, status, dispose
│   ├── worker.mjs          # child-process worker: stdio JSONL, queue/cancel/timeout/idle unload/shutdown
│   ├── model-runtime.mjs   # local transformers.js check/load, mean pooling + L2 normalization
│   ├── paths.mjs           # model/runtime path resolver (env/options, no machine absolute paths)
│   └── errors.mjs          # EmbeddingError codes and payload conversion
├── fixtures/
│   ├── fake-worker.mjs            # deterministic fake worker for lifecycle/protocol tests
│   └── model-thread-worker.mjs    # Worker Threads comparison helper (real-model experiments)
└── scripts/
    ├── verify-model.mjs           # model identity/correctness verification (real local model only)
    ├── bench-worker.mjs           # worker benchmark (real local model only)
    ├── optimize-experiments.mjs   # batch/thread experiment matrix (real local model only)
    └── compare-worker-threads.mjs # worker_threads vs child_process comparison (real local model only)
```

Tests live at `test/embedding-lab-worker-lifecycle.mjs` and `test/embedding-lab-real-model.mjs` in the repository root.

## Protocol summary

- Parent sends `{type:'config', config:{...}}` once after spawn.
- Requests: `{type:'request', id, method:'initialize'|'embedQuery'|'embedDocuments'|'status'|'unload'|'shutdown', params}`; control messages: `{type:'cancel', id}`.
- Worker replies: `{type:'response', id, ok:true, result}` or `{type:'response', id, ok:false, error:{code,message,details?}}`; emits `{type:'event', event:'modelUnloaded'|'idleExit', data}`.
- Client enforces input validation, bounded queue (`maxQueue`), request timeout, cancellation, lazy start, crash recovery/restart, idle unload (`dispose` or `exit`), and graceful shutdown with child reaping.
- Error codes include `INVALID_INPUT`, `EMPTY_INPUT`, `INPUT_TOO_LONG`, `MODEL_NOT_FOUND`, `MODEL_RUNTIME_MISSING`, `MODEL_LOAD_FAILED`, `MODEL_OUTPUT_INVALID`, `WORKER_START_FAILED`, `WORKER_CRASHED`, `WORKER_UNAVAILABLE`, `WORKER_PROTOCOL_ERROR`, `QUEUE_FULL`, `TIMEOUT`, `CANCELLED`, `DISPOSED`, `UNKNOWN_METHOD`, `INVALID_JSON`, `INTERNAL`.

## Real vs deterministic boundaries

- **Lifecycle tests** (`test/embedding-lab-worker-lifecycle.mjs`) use `fixtures/fake-worker.mjs`, a deterministic fake child process. They validate process lifecycle, framing, validation, cancellation, timeouts, bounded queue, crash recovery and idle unload — **not semantic embeddings**.
- **Real-model tests** (`test/embedding-lab-real-model.mjs`) use the real worker with a locally supplied ONNX model/runtime. If either is missing, tests print `EMBEDDING_REAL_MODEL_TESTS=NOT_RUN ...` and skip; they never substitute fake vectors.
- `scripts/*` also require a real local model/runtime; they write experiment outputs under `output/embedding-lab/` (relative to the repository root) and are not run by default.

## Optional real model / runtime installation (manual, offline)

No download is performed by this lab. To run real embeddings, provide a local runtime directory with:

```text
<node-inference>/
├── node_modules/
│   ├── @huggingface/transformers/   # provides dist/transformers.node.mjs
│   └── onnxruntime-node/            # package.json + native bindings
└── model-cache/
    └── Xenova/multilingual-e5-small/
        ├── config.json
        ├── tokenizer_config.json
        ├── tokenizer.json
        └── onnx/model_quantized.onnx
```

Set `AMADEUS_EMBEDDING_RUNTIME_DIR=<node-inference>` (or legacy `TA01_NODE_INFERENCE_DIR`), or pass `runtimeDir`/`modelDir`/`modelCacheDir` to `createEmbeddingWorker`. Default lookup is `<repository-root>/runtime/node-inference`, which is absent by default. `model-runtime.mjs` sets `allowRemoteModels=false` and refuses non-q8 dtype rather than downloading a different file. The default public model metadata id is `Xenova/multilingual-e5-small`; use `modelId`/`modelDir` overrides for another compatible local checkpoint.

Optional Node dependencies are intentionally not declared in the root `package.json` (public root dependency-free policy). Install them only in a separate local runtime directory when you want real inference.

## Commands

```powershell
# from repository root
node --test --test-reporter=spec test/embedding-lab-worker-lifecycle.mjs
node --test --test-reporter=spec test/embedding-lab-real-model.mjs   # NOT_RUN if runtime/model absent

# with a local runtime:
$env:AMADEUS_EMBEDDING_RUNTIME_DIR = "<node-inference dir>"
node --test --test-concurrency=1 --test-reporter=spec test/embedding-lab-real-model.mjs
```

`embedQuery` applies `queryPrefix` (`query: `) and `embedDocuments` applies `passagePrefix` (`passage: `), then returns L2-normalized Float32 vectors. Real-model validation confirmed 384-d vectors, unit norm, deterministic repeat calls, batch-size stability, 512-token truncation, manual mean-pooling equivalence, and idle unload/reload using an externally supplied local runtime/model; see [docs/labs/embedding.md](../../docs/labs/embedding.md) for boundaries and commands.
