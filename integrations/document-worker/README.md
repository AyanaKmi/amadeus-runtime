# Document Worker

Standalone local document conversion/extraction worker speaking stdio JSONL protocol `amadeus-document-worker-1`. It is intentionally isolated from the main runtime and does not require model weights.

## Layout

```text
integrations/document-worker/
├── pyproject.toml
├── README.md
├── src/amadeus_document_worker/
│   ├── capabilities.py   # dependency probing + capability report (no heavy imports)
│   ├── constants.py      # protocol/format/limit constants
│   ├── converter.py      # validation, XLSX openpyxl path, MarkItDown PDF/DOCX/PPTX path, quality checks
│   ├── segments.py       # structured `extract`: page/paragraph/table/row/slide segments + locators
│   ├── validation.py     # param/path/extension/magic/OOXML container safety validation
│   ├── worker.py         # JSONL worker loop
│   ├── setup_doctor.py   # optional setup/doctor/verify helpers with redacted diagnostics
│   ├── compat.py         # pure-Python magika shim (no onnxruntime)
│   ├── cli.py / __main__.py
│   └── errors.py
└── tests/                # fixture_factory + protocol/conversion/segment/validation/doctor tests
```

Related files outside this directory:

- `src/capabilities/files/document-worker-client.js`: controlled Node client (fixed args `-m amadeus_document_worker worker`, `shell:false`, bounded queue, lazy spawn, protocol validation, graceful shutdown).
- `scripts/document-worker.mjs`: Node wrapper for `setup|doctor|verify` (uses `AMADEUS_DOCUMENT_WORKER_PYTHON` override).
- `examples/document-worker-cross-language.mjs`: executable Node → Python → Node validation example.
- `test/document-worker-client-unit.mjs` and `test/fixtures/document-worker-mock.mjs`: client unit tests with a mock worker child.

## Install (manual; no automatic install/download)

Requires Python >= 3.11. Base install is standard-library only (run from the repository root):

```powershell
python -m pip install -e ".\integrations\document-worker"
```

Optional format dependencies:

- `xlsx`: `openpyxl` only (cached values via `data_only=True`, formulas are never evaluated).
- `pdf`, `docx`, `pptx`: MarkItDown 0.1.10 plus format extras. Avoid MarkItDown's transitive `magika -> onnxruntime` pull by using the documented two-step install (the worker also includes a pure-Python magika shim):

```powershell
python -m pip install --no-deps markitdown==0.1.10
python -m pip install -e ".\integrations\document-worker[formats-lite,dev]"
```

Without optional dependencies the base worker still starts and reports capabilities honestly:
`xlsx.available: true` when `openpyxl` exists; missing formats list exact `missing` dependencies and `convert`/`extract` return `DEPENDENCY_MISSING` (never a silent success). No OCR, network access, macro execution, formula evaluation, or symlink following.

## Protocol

- stdin/stdout UTF-8 JSONL; stdout carries protocol frames only; logs go to stderr.
- Ready frame: `{"event":"ready","protocol":"amadeus-document-worker-1","capabilities":{...},"pid":...}`.
- Startup failure frame: `{"event":"error","protocol":"amadeus-document-worker-1","ok":false,"error":{...}}` and non-zero exit.
- Requests: `{"id":"...","method":"health|capabilities|convert|extract|shutdown","params":{...}}` (`id` string or finite number).
- Responses: `{"id":...,"ok":true,"result":{...}}` or `{"id":...,"ok":false,"error":{"code","message","details"?}}`.
- `convert` params: `{inputPath (absolute local regular file), format: pdf|docx|xlsx|pptx, maxChars?: 1..200000 (default 20000), fileName?}`; returns `{format,text,truncated,warnings,metadata,chars}`; truncation adds warning `OUTPUT_TRUNCATED`.
- `extract` params: `{inputPath, format, fileName?}`; returns `{format,parserVersion,contentSha256,segments,structure,warnings,metadata,chars,complete}` with 1-based locators:
  - PDF: `page` → `{page:N}`; DOCX: `paragraph`/`table` → `{paragraph:N}`/`{table:N}` with `headingPath`; XLSX: `row` → `{sheet,row}` with `cells:[{col,value}]`; PPTX: `slide` → `{slide:N}` with notes.
- Errors include `INVALID_JSON`, `INVALID_REQUEST`, `INVALID_INPUT`, `UNKNOWN_METHOD`, `UNSUPPORTED_FORMAT`, `DEPENDENCY_MISSING`, `EXTENSION_MISMATCH`, `FILE_CORRUPT`, `EMPTY_CONTENT`, `NO_TEXT_LAYER`, `TOO_LARGE`, `OUTPUT_LIMIT`, `UNAVAILABLE`, `TIMEOUT`, `INTERNAL_ERROR`. Malformed requests/errors keep the worker serving; `shutdown` or stdin EOF exits 0.

## CLI

From `integrations/document-worker` with `PYTHONPATH=src`:

```powershell
$env:PYTHONPATH = "src"
python -m amadeus_document_worker --version
python -m amadeus_document_worker worker
python -m amadeus_document_worker doctor --json
python -m amadeus_document_worker verify --json
```

`setup` creates/repairs a local venv and may install packages; the public tree does not bundle or auto-create `.venv` and validation avoids network installs.

## Tests and validation

```powershell
$env:PYTHONPATH = "src"
# full format/protocol acceptance suite (requires optional format extras; no cache provider):
python -B -m pytest -q -p no:cacheprovider

# from repository root:
node --test test/document-worker-client-unit.mjs
node examples/document-worker-cross-language.mjs
```

- With an existing full-dependency runner (not bundled in the public tree), the suite was previously verified as **85 passed, 3 skipped** (skips: no project `.venv`/`.venv-base`, and a Windows-specific fake `.cmd` interpreter test).
- Validation with the base system Python confirmed `xlsx` capability + real conversion/extraction, all expected error codes, and live worker lifecycle; `pdf/docx/pptx` reported unavailable with exact missing dependencies. An external optional-deps runner then validated real PDF/DOCX/XLSX/PPTX conversions/extractions and error cases; that run's evidence file is not bundled in the public tree.
- Tests adapt to the public source layout: no project `.venv` is bundled; Node wrapper tests default `AMADEUS_DOCUMENT_WORKER_PYTHON` to the test interpreter; the fresh-venv probe strips inherited `PYTHONPATH`.
