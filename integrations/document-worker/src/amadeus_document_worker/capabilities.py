"""Dependency probing and capability reporting.

Probing uses importlib.util.find_spec / importlib.metadata only: it never
imports MarkItDown or any format parser, so the ready/health path stays light.
"""
from __future__ import annotations

import importlib.metadata
import importlib.util
import platform
from typing import Any

from .constants import (
    DEFAULT_MAX_CHARS,
    MAX_INPUT_BYTES,
    MAX_MAX_CHARS,
    MAX_RAW_CHARS,
    MAX_XLSX_CELLS,
    MAX_XLSX_ROWS,
    MAX_XLSX_SHEETS,
    MAX_ZIP_COMPRESSION_RATIO,
    MAX_ZIP_ENTRIES,
    MAX_ZIP_ENTRY_BYTES,
    MAX_ZIP_UNCOMPRESSED_BYTES,
    MIN_MAX_CHARS,
    PROTOCOL,
    SUPPORTED_FORMATS,
)

# key -> (import module, distribution name, expected version or None)
DEPENDENCY_SPECS: dict[str, tuple[str, str, str | None]] = {
    "markitdown": ("markitdown", "markitdown", "0.1.10"),
    "beautifulsoup4": ("bs4", "beautifulsoup4", None),
    "charset-normalizer": ("charset_normalizer", "charset-normalizer", None),
    "defusedxml": ("defusedxml", "defusedxml", None),
    "markdownify": ("markdownify", "markdownify", None),
    "requests": ("requests", "requests", None),
    "pdfminer.six": ("pdfminer", "pdfminer.six", None),
    "pdfplumber": ("pdfplumber", "pdfplumber", None),
    "lxml": ("lxml", "lxml", None),
    "mammoth": ("mammoth", "mammoth", None),
    "openpyxl": ("openpyxl", "openpyxl", None),
    "python-pptx": ("pptx", "python-pptx", None),
}

_MARKITDOWN_CORE = [
    "markitdown",
    "beautifulsoup4",
    "charset-normalizer",
    "defusedxml",
    "markdownify",
    "requests",
]

FORMAT_REQUIREMENTS: dict[str, list[str]] = {
    "pdf": [*_MARKITDOWN_CORE, "pdfminer.six", "pdfplumber"],
    "docx": [*_MARKITDOWN_CORE, "lxml", "mammoth"],
    "xlsx": ["openpyxl"],
    "pptx": [*_MARKITDOWN_CORE, "lxml", "python-pptx"],
}

FORMAT_CONVERTERS = {
    "pdf": "markitdown==0.1.10 (pdfminer.six + pdfplumber)",
    "docx": "markitdown==0.1.10 (mammoth + lxml)",
    "xlsx": "openpyxl quality path (no pandas / no Unnamed or NaN noise)",
    "pptx": "markitdown==0.1.10 (python-pptx)",
}

FORMAT_NOTES = {
    "pdf": "Text-layer PDFs only; image-only/scanned PDFs return NO_TEXT_LAYER (no OCR).",
    "docx": "OOXML .docx only; macros, embedded objects and legacy .doc are not executed or supported.",
    "xlsx": "Reads cached values only via openpyxl data_only/read_only; formulas are never evaluated.",
    "pptx": "OOXML .pptx text, tables, notes and alt text; image-only slides return NO_TEXT_LAYER (no OCR).",
}


def module_available(module_name: str) -> bool:
    """Return True when the module spec can be resolved without importing it."""
    try:
        return importlib.util.find_spec(module_name) is not None
    except (ImportError, ValueError, AttributeError):
        return False


def distribution_version(dist_name: str) -> str | None:
    try:
        return importlib.metadata.version(dist_name)
    except importlib.metadata.PackageNotFoundError:
        return None
    except Exception:
        return None


def _dependency_status(key: str) -> dict[str, Any]:
    module_name, dist_name, expected = DEPENDENCY_SPECS[key]
    installed = module_available(module_name)
    version = distribution_version(dist_name)
    status: dict[str, Any] = {
        "module": module_name,
        "distribution": dist_name,
        "installed": installed,
        "version": version,
    }
    if expected is not None:
        status["expectedVersion"] = expected
        status["versionMatches"] = bool(installed and (version is None or version == expected))
    return status


def get_capabilities() -> dict[str, Any]:
    """Build the capabilities object reported by ready and capabilities calls."""
    formats: dict[str, Any] = {}
    for fmt in SUPPORTED_FORMATS:
        dependencies: dict[str, Any] = {}
        missing: list[str] = []
        for key in FORMAT_REQUIREMENTS[fmt]:
            status = _dependency_status(key)
            dependencies[key] = status
            if not status["installed"]:
                missing.append(key)
        formats[fmt] = {
            "available": not missing,
            "extensions": [f".{fmt}"],
            "converter": FORMAT_CONVERTERS[fmt],
            "dependencies": dependencies,
            "missing": missing,
            "notes": FORMAT_NOTES[fmt],
        }

    return {
        "protocol": PROTOCOL,
        "formats": formats,
        "limits": {
            "maxInputBytes": MAX_INPUT_BYTES,
            "defaultMaxChars": DEFAULT_MAX_CHARS,
            "minMaxChars": MIN_MAX_CHARS,
            "maxMaxChars": MAX_MAX_CHARS,
            "maxRawChars": MAX_RAW_CHARS,
            "maxZipEntries": MAX_ZIP_ENTRIES,
            "maxZipUncompressedBytes": MAX_ZIP_UNCOMPRESSED_BYTES,
            "maxZipEntryBytes": MAX_ZIP_ENTRY_BYTES,
            "maxZipCompressionRatio": MAX_ZIP_COMPRESSION_RATIO,
            "maxXlsxSheets": MAX_XLSX_SHEETS,
            "maxXlsxRows": MAX_XLSX_ROWS,
            "maxXlsxCells": MAX_XLSX_CELLS,
        },
        "features": {
            "ocr": False,
            "network": False,
            "macroExecution": False,
            "formulaEvaluation": False,
            "followSymbolicLinks": False,
        },
        "backend": {
            "markitdown": "0.1.10",
            "xlsx": "openpyxl",
            "magika": "builtin pure-python shim (no onnxruntime)",
        },
        "runtime": {
            "python": platform.python_version(),
            "platform": platform.system(),
        },
    }
