# Python Lab

Standalone Python embedding lab: one shared embedding core (`amadeus_lab.inference.EmbeddingCore`) exposed through a CLI, a stdio JSONL worker (protocol `ta01-lab-protocol-1`), an optional FastAPI adapter and a benchmark harness.

This is a local experiment/lab package. It is not wired into the Node.js runtime and no model weights are bundled or downloaded.

## Layout

```text
labs/python/
├── pyproject.toml
├── README.md
├── src/amadeus_lab/
│   ├── config.py       # model path/config resolution (CLI > env > relative lookup)
│   ├── errors.py       # structured LabError codes and exit/HTTP mapping
│   ├── inference.py    # embedding core + optional ONNX Runtime backend
│   ├── metrics.py      # latency percentiles and process memory helpers
│   ├── worker.py       # stdio JSONL worker (ta01-lab-protocol-1)
│   ├── api.py          # optional FastAPI adapter
│   ├── benchmark.py    # core/worker/HTTP benchmark helpers
│   └── cli.py          # doctor / embed / similarity / benchmark / serve / worker
└── tests/              # mock-based unit tests + auto-skipped real-model tests
```

## Install

Requires Python >= 3.11. Core dependencies are `pydantic` and `numpy`.

```powershell
python -m pip install -e ".\labs\python"
# optional, for real ONNX inference:
python -m pip install -e ".\labs\python[inference]"
# optional API/benchmark tooling:
python -m pip install -e ".\labs\python[api]"   # includes [inference]
python -m pip install -e ".\labs\python[dev]"   # includes api + httpx + pytest
```

If `tokenizers` or `onnxruntime` is absent, `doctor` reports `runtime_missing` and inference commands return structured `MODEL_RUNTIME_MISSING` errors instead of silently succeeding. If model files are absent, `doctor` reports `model_missing` and inference commands return `MODEL_NOT_FOUND`.

## Model configuration (optional real inference)

No model cache is included. The default path lookup is relative (`models/multilingual-e5-small`, `model-cache/Xenova/multilingual-e5-small`, or `<labs/python>/models/multilingual-e5-small`). Override with CLI flags or environment variables:

- `AMADEUS_LAB_MODEL_DIR` or `--model-dir`
- `AMADEUS_LAB_MODEL_PATH` + `AMADEUS_LAB_TOKENIZER_PATH` or `--model` / `--tokenizer`
- optional metadata overrides: `AMADEUS_LAB_MODEL_ID`, `AMADEUS_LAB_MODEL_REVISION`, `AMADEUS_LAB_PRECISION`, `AMADEUS_LAB_QUERY_PREFIX`, `AMADEUS_LAB_PASSAGE_PREFIX`, `AMADEUS_LAB_MAX_LENGTH`, `AMADEUS_LAB_PROVIDER`, `AMADEUS_LAB_DIM`

The optional backend expects a `tokenizer.json` and `onnx/model_quantized.onnx` (or `onnx/model.onnx`) and performs mean pooling over `attention_mask` followed by L2 normalization. The default public model metadata id is `Xenova/multilingual-e5-small`; override it for any other local checkpoint.

## CLI

Run from `labs/python` with `PYTHONPATH=src`, or install the package. Exit codes: `0` success, `1` runtime/model missing, `2` argument/input error.

```powershell
$env:PYTHONPATH = "src"
python -m amadeus_lab doctor --json
python -m amadeus_lab similarity --a-vector "[3,4]" --b-vector "6,8"
python -m amadeus_lab similarity --a "hello" --b "hello" --kind query   # needs real model runtime + files
python -m amadeus_lab embed --text "hello" --text "world" --kind passage # needs real model runtime + files
python -m amadeus_lab worker                                            # stdio JSONL, needs real model runtime + files
```

Vector similarity is pure numeric computation and needs no model. Structured JSON is printed to stdout; human/error messages go to stderr.

## Worker protocol (`ta01-lab-protocol-1`)

- UTF-8 JSONL on stdin/stdout; stdout carries protocol frames only, logs go to stderr.
- First frame on success: `{"event":"ready","protocol":"ta01-lab-protocol-1","model":{...},"dim":...,"providers":[...],"load_ms":...,"pid":...}`.
- On startup failure: one `{"event":"error","protocol":"ta01-lab-protocol-1","ok":false,"error":{...}}` frame and a non-zero exit code.
- Requests: `{"id":"...","method":"health|embed|similarity|shutdown", ...}`. Responses echo `id` and set `ok: true/false`.
- `embed`: `texts: string[]`, optional `kind` (`raw` default, `query`, `passage`), optional `batch_size` (1..128).
- `similarity`: either `a` + `b` (text mode) or `aVector` + `bVector` (numeric mode).
- Invalid JSON/params return structured errors (`INVALID_JSON`, `INVALID_INPUT`, `UNKNOWN_METHOD`, `EMPTY_INPUT`, `TEXT_TOO_LONG`, `DIMENSION_MISMATCH`, `ZERO_VECTOR`) and the worker keeps serving; `shutdown` or stdin EOF exits `0`.

The worker protocol tests inject a deterministic hash-based test backend into the worker loop; they validate protocol framing and arithmetic, not semantic model quality. Real-model tests are marked `real` and auto-skip unless a local model cache and inference runtime are configured.

## Tests

```powershell
$env:PYTHONPATH = "src"
python -m pytest -q
```

In the reference validation environment (`Python 3.13.5`, `pydantic 2.10.3`, `numpy 2.1.3`, no `tokenizers`/`onnxruntime`/`fastapi`), 79 tests pass and 7 are skipped (FastAPI tests require optional `fastapi`; real-model tests require the optional ONNX runtime and model files). Those skips are reported as `NOT_RUN`, not as passes.

## Truthfulness boundaries

- `EmbeddingCore` with a deterministic test backend emits synthetic vectors for unit/protocol checks only; never present those as model semantics.
- The optional ONNX backend is real inference code when the runtime and local model are supplied; no model weights are included in this repository.
- No network access or automatic model download occurs in the lab code.
