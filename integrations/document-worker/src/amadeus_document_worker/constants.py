"""Protocol constants and resource limits for the document worker."""
from __future__ import annotations

PROTOCOL = "amadeus-document-worker-1"

SUPPORTED_FORMATS = ("pdf", "docx", "xlsx", "pptx")

DEFAULT_MAX_CHARS = 20_000
MIN_MAX_CHARS = 1
MAX_MAX_CHARS = 200_000

# Matches the Node attachment intake ceiling (25 MB). Kept <= 50 MB on purpose.
MAX_INPUT_BYTES = 25 * 1024 * 1024

# ZIP / OOXML container preflight limits (before any parser touches the file).
MAX_ZIP_ENTRIES = 4096
MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024
MAX_ZIP_COMPRESSION_RATIO = 200.0

# Hard ceiling on raw extracted text before request-level truncation applies.
MAX_RAW_CHARS = 10_000_000

# Spreadsheet quality path resource ceilings.
MAX_XLSX_SHEETS = 200
MAX_XLSX_ROWS = 50_000
MAX_XLSX_CELLS = 500_000
