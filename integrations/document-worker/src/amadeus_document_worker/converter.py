"""Document conversion core: validation, MarkItDown/openpyxl backends and quality checks."""
from __future__ import annotations

import datetime as _dt
import math
import os
import re
import time
import unicodedata
import zipfile
from typing import Any

from . import capabilities
from .compat import install_magika_shim
from .constants import (
    MAX_INPUT_BYTES,
    MAX_RAW_CHARS,
    MAX_XLSX_CELLS,
    MAX_XLSX_ROWS,
    MAX_XLSX_SHEETS,
    MAX_ZIP_COMPRESSION_RATIO,
    MAX_ZIP_ENTRIES,
    MAX_ZIP_ENTRY_BYTES,
    MAX_ZIP_UNCOMPRESSED_BYTES,
)
from .errors import WorkerError
from .validation import ValidatedFile, validate_convert_params, validate_extract_params, validate_file

_MARKITDOWN: Any = None


def _short(value: Any, limit: int = 260) -> str:
    text = str(value).replace("\r", " ").replace("\n", " ").strip()
    if len(text) > limit:
        return text[: limit - 3] + "..."
    return text


def _check_dependencies(fmt: str) -> None:
    missing: list[str] = []
    for key in capabilities.FORMAT_REQUIREMENTS[fmt]:
        status = capabilities._dependency_status(key)
        if not status["installed"]:
            missing.append(key)
    if missing:
        raise WorkerError(
            "DEPENDENCY_MISSING",
            f"{fmt} conversion dependencies are missing: {', '.join(missing)}",
            details={"format": fmt, "missing": missing},
        )


def _iter_exception_chain(exc: BaseException) -> list[BaseException]:
    pending: list[BaseException] = [exc]
    seen: set[int] = set()
    result: list[BaseException] = []
    while pending:
        current = pending.pop(0)
        if id(current) in seen:
            continue
        seen.add(id(current))
        result.append(current)
        attempts = getattr(current, "attempts", None)
        if attempts:
            for attempt in attempts:
                info = getattr(attempt, "exc_info", None)
                if info and len(info) > 1 and info[1] is not None:
                    pending.append(info[1])
        for attr in ("__cause__", "__context__"):
            nested = getattr(current, attr, None)
            if isinstance(nested, BaseException):
                pending.append(nested)
    return result


def _raise_from_conversion_exception(exc: BaseException, fmt: str) -> None:
    chain = _iter_exception_chain(exc)
    names = [type(item).__name__ for item in chain]
    message = _short(exc)

    if "MissingDependencyException" in names or "ModuleNotFoundError" in names:
        detail_text = " | ".join(_short(item, 400) for item in chain)
        missing = ["unknown"]
        for key, (module_name, _dist, _expected) in capabilities.DEPENDENCY_SPECS.items():
            if f"'{module_name}'" in detail_text or f'"{module_name}"' in detail_text:
                missing = [key]
                break
        raise WorkerError(
            "DEPENDENCY_MISSING",
            f"missing dependency for {fmt} conversion: {message}",
            details={"format": fmt, "missing": missing},
        ) from exc

    if "ResourceLimitExceeded" in names or "ArchiveLimitExceeded" in names:
        limit_text = " | ".join(
            _short(item, 300)
            for item in chain
            if type(item).__name__ in ("ResourceLimitExceeded", "ArchiveLimitExceeded")
        ) or message
        lowered = limit_text.lower()
        if any(token in lowered for token in ("output", "character", "char limit", "text")):
            code = "OUTPUT_LIMIT"
        else:
            code = "TOO_LARGE"
        raise WorkerError(
            code,
            f"{fmt} conversion resource limit exceeded: {_short(limit_text)}",
            details={"format": fmt, "causes": names[:6]},
        ) from exc

    if "UnsupportedFormatException" in names:
        raise WorkerError(
            "UNSUPPORTED_FORMAT",
            f"{fmt} conversion is not supported: {message}",
            details={"format": fmt, "causes": names[:6]},
        ) from exc

    corrupt_names = {
        "FileConversionException",
        "BadZipFile",
        "LargeZipFile",
        "PDFSyntaxError",
        "PDFPasswordIncorrect",
        "XMLSyntaxError",
        "InvalidFileException",
        "ParseError",
        "KeyError",
        "ValueError",
        "IndexError",
        "UnicodeDecodeError",
        "OSError",
    }
    if any(name in corrupt_names for name in names):
        raise WorkerError(
            "FILE_CORRUPT",
            f"failed to parse {fmt} document: {message}",
            details={"format": fmt, "causes": names[:6]},
        ) from exc

    raise WorkerError(
        "INTERNAL_ERROR",
        f"unexpected {fmt} converter error: {message}",
        details={"format": fmt, "causes": names[:6]},
    ) from exc


def _get_markitdown() -> Any:
    global _MARKITDOWN
    if _MARKITDOWN is not None:
        return _MARKITDOWN
    install_magika_shim()
    try:
        from markitdown import MarkItDown  # type: ignore[import-not-found]
    except Exception as exc:  # pragma: no cover - exercised via monkeypatch/base env
        name = getattr(exc, "name", None)
        missing = ["markitdown"]
        if isinstance(name, str) and name and name.split(".")[0] != "markitdown":
            missing.append(name)
        raise WorkerError(
            "DEPENDENCY_MISSING",
            f"MarkItDown backend is not available: {_short(exc)}",
            details={"format": "markitdown", "missing": missing},
        ) from exc

    kwargs: dict[str, Any] = {"enable_plugins": False}
    try:
        from markitdown._archive import ArchiveLimits
        from markitdown._pdf_limits import PdfLimits

        kwargs["archive_limits"] = ArchiveLimits(
            max_member_bytes=MAX_ZIP_ENTRY_BYTES,
            max_total_bytes=MAX_ZIP_UNCOMPRESSED_BYTES,
            max_entries=MAX_ZIP_ENTRIES,
            max_depth=8,
            max_compression_ratio=MAX_ZIP_COMPRESSION_RATIO,
            ratio_grace_bytes=1024 * 1024,
        )
        kwargs["pdf_limits"] = PdfLimits(
            max_input_bytes=MAX_INPUT_BYTES,
            max_chars_per_page=MAX_RAW_CHARS,
            max_total_chars=MAX_RAW_CHARS,
            max_output_chars=MAX_RAW_CHARS,
        )
    except Exception:
        # Older/alternate MarkItDown internals: fall back to its defaults.
        pass

    try:
        _MARKITDOWN = MarkItDown(**kwargs)
    except Exception as exc:
        raise WorkerError(
            "INTERNAL_ERROR",
            f"failed to initialize MarkItDown backend: {_short(exc)}",
        ) from exc
    return _MARKITDOWN


def reset_markitdown_cache() -> None:
    """Testing helper: drop the cached MarkItDown instance."""
    global _MARKITDOWN
    _MARKITDOWN = None


def _convert_with_markitdown(info: ValidatedFile) -> tuple[str, dict[str, Any], list[str]]:
    backend = _get_markitdown()
    try:
        # inputPath may be a generic internal storage name (e.g. payload.bin);
        # format was already validated against fileName/magic/container.
        result = backend.convert_local(str(info.path), file_extension=f".{info.format}")
    except Exception as exc:
        _raise_from_conversion_exception(exc, info.format)

    markdown = getattr(result, "markdown", None)
    if markdown is None:
        raise WorkerError(
            "FILE_CORRUPT",
            f"{info.format} converter returned no content",
            details={"format": info.format},
        )
    if not isinstance(markdown, str):
        raise WorkerError(
            "FILE_CORRUPT",
            f"{info.format} converter returned non-text content",
            details={"format": info.format},
        )
    if info.format in ("docx", "pptx"):
        markdown = _postprocess_markdown_tables(markdown)
    return markdown, {"converter": "markitdown-0.1.10"}, []


def _is_blank_value(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, str) and value.strip() == "":
        return True
    return False


def _format_cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, float):
        if math.isnan(value):
            return "NaN"
        if math.isinf(value):
            return "Infinity" if value > 0 else "-Infinity"
        if value.is_integer():
            return str(int(value))
        return format(value, ".15g")
    if isinstance(value, int):
        return str(value)
    if isinstance(value, (_dt.datetime, _dt.date, _dt.time)):
        return value.isoformat()
    text = str(value)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace("|", "\\|")
    text = text.replace("\n", "<br>")
    return text


def _render_xlsx_table(rows: list[list[str]]) -> str:
    width = max(len(row) for row in rows)
    padded = [row + [""] * (width - len(row)) for row in rows]

    def fmt_row(row: list[str]) -> str:
        return "| " + " | ".join(row) + " |"

    lines = [fmt_row(padded[0]), fmt_row(["---"] * width)]
    lines.extend(fmt_row(row) for row in padded[1:])
    return "\n".join(lines)


def _render_xlsx_block(rows: list[list[str]]) -> str:
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    padded = [row + [""] * (width - len(row)) for row in rows]
    nonempty_columns = [col for col in range(width) if any(row[col] != "" for row in padded)]
    if not nonempty_columns:
        return ""
    first_col = nonempty_columns[0]
    last_col = nonempty_columns[-1]
    trimmed = [row[first_col : last_col + 1] for row in padded]

    if len(trimmed) == 1:
        cells = [cell for cell in trimmed[0] if cell != ""]
        return " | ".join(cells)

    # A common spreadsheet layout puts a merged/single title row directly above
    # the header row. Treat it as a title line instead of a table header.
    if len(trimmed) >= 2:
        first_nonempty = sum(1 for cell in trimmed[0] if cell != "")
        second_nonempty = sum(1 for cell in trimmed[1] if cell != "")
        if first_nonempty == 1 and second_nonempty > 1:
            title = next(cell for cell in trimmed[0] if cell != "")
            return title + "\n\n" + _render_xlsx_table(trimmed[1:])

    return _render_xlsx_table(trimmed)


def _convert_xlsx(info: ValidatedFile) -> tuple[str, dict[str, Any], list[str]]:
    try:
        import openpyxl  # type: ignore[import-not-found]
    except Exception as exc:  # pragma: no cover - dependency check normally catches it
        raise WorkerError(
            "DEPENDENCY_MISSING",
            f"openpyxl is required for xlsx conversion: {_short(exc)}",
            details={"format": "xlsx", "missing": ["openpyxl"]},
        ) from exc

    workbook_stream = None
    try:
        # Pass a stream so openpyxl does not reject generic internal storage names
        # such as payload.bin based on their suffix.
        workbook_stream = open(info.path, "rb")
        workbook = openpyxl.load_workbook(
            filename=workbook_stream,
            read_only=True,
            data_only=True,
            keep_links=False,
        )
    except Exception as exc:
        if workbook_stream is not None:
            try:
                workbook_stream.close()
            except OSError:
                pass
        raise WorkerError(
            "FILE_CORRUPT",
            f"failed to parse XLSX workbook: {_short(exc)}",
            details={"format": "xlsx", "causes": [type(exc).__name__]},
        ) from exc

    warnings: list[str] = []
    parts: list[str] = []
    used_sheets: list[str] = []
    total_rows = 0
    total_cells = 0
    try:
        worksheets = list(workbook.worksheets)
        if len(worksheets) > MAX_XLSX_SHEETS:
            raise WorkerError(
                "TOO_LARGE",
                f"workbook has too many sheets ({len(worksheets)} > {MAX_XLSX_SHEETS})",
                details={"format": "xlsx", "sheets": len(worksheets), "limit": MAX_XLSX_SHEETS},
            )
        for worksheet in worksheets:
            title = str(worksheet.title or "").replace("\r", " ").replace("\n", " ")
            blocks: list[str] = []
            block_rows: list[list[str]] = []

            def flush_block() -> None:
                nonlocal block_rows
                if not block_rows:
                    return
                rendered = _render_xlsx_block(block_rows)
                if rendered:
                    blocks.append(rendered)
                block_rows = []

            try:
                for row in worksheet.iter_rows(values_only=True):
                    total_rows += 1
                    if total_rows > MAX_XLSX_ROWS:
                        raise WorkerError(
                            "TOO_LARGE",
                            f"workbook exceeds row limit ({MAX_XLSX_ROWS})",
                            details={"format": "xlsx", "limit": MAX_XLSX_ROWS},
                        )
                    end = len(row)
                    while end > 0 and _is_blank_value(row[end - 1]):
                        end -= 1
                    if end == 0:
                        flush_block()
                        continue
                    total_cells += end
                    if total_cells > MAX_XLSX_CELLS:
                        raise WorkerError(
                            "TOO_LARGE",
                            f"workbook exceeds cell limit ({MAX_XLSX_CELLS})",
                            details={"format": "xlsx", "limit": MAX_XLSX_CELLS},
                        )
                    block_rows.append([_format_cell(value) for value in row[:end]])
                flush_block()
            except WorkerError:
                raise
            except Exception as exc:
                raise WorkerError(
                    "FILE_CORRUPT",
                    f"failed to read worksheet '{title}': {_short(exc)}",
                    details={"format": "xlsx", "sheet": title, "causes": [type(exc).__name__]},
                ) from exc

            if blocks:
                used_sheets.append(title)
                parts.append(f"## {title}\n\n" + "\n\n".join(blocks))
            else:
                warnings.append(f"SKIPPED_EMPTY_SHEET:{title}")
            if sum(len(part) for part in parts) > MAX_RAW_CHARS:
                raise WorkerError(
                    "OUTPUT_LIMIT",
                    f"spreadsheet text exceeds internal limit ({MAX_RAW_CHARS} chars)",
                    details={"format": "xlsx", "limit": MAX_RAW_CHARS},
                )
    finally:
        try:
            workbook.close()
        except Exception:
            pass
        if workbook_stream is not None:
            try:
                workbook_stream.close()
            except OSError:
                pass

    text = "\n\n".join(parts)
    if len(text) > MAX_RAW_CHARS:
        raise WorkerError(
            "OUTPUT_LIMIT",
            f"spreadsheet text exceeds internal limit ({MAX_RAW_CHARS} chars)",
            details={"format": "xlsx", "limit": MAX_RAW_CHARS},
        )
    meta = {"converter": "openpyxl", "sheets": used_sheets}
    return text, meta, warnings


_TABLE_ROW_RE = re.compile(r"^\s*\|.*\|\s*$")
_TABLE_SEP_CELL_RE = re.compile(r"^:?-{3,}:?$")


def _split_markdown_row(line: str) -> list[str]:
    text = line.strip()
    if text.startswith("|"):
        text = text[1:]
    if text.endswith("|") and not text.endswith("\\|"):
        text = text[:-1]
    cells = re.split(r"(?<!\\)\|", text)
    return [cell.strip() for cell in cells]


def _escape_table_cell(cell: str) -> str:
    return re.sub(r"(?<!\\)\|", r"\\|", cell).replace("\n", "<br>")


def _render_markdown_table(cells_rows: list[list[str]]) -> list[str]:
    if not cells_rows:
        return []
    width = max(len(row) for row in cells_rows)
    rows = [row + [""] * (width - len(row)) for row in cells_rows]
    lines = ["| " + " | ".join(row) + " |" for row in rows]
    lines.insert(1, "| " + " | ".join(["---"] * width) + " |")
    return lines


def _postprocess_markdown_tables(markdown: str) -> str:
    """Normalize MarkItDown markdown tables for DOCX/PPTX readability.

    - Drop the empty header row markdownify emits for HTML tables without <th>.
    - Promote the first data row to header and rebuild the separator.
    - Re-escape literal pipes and align ragged rows to the header column count.
    """
    lines = markdown.split("\n")
    output: list[str] = []
    index = 0
    while index < len(lines):
        if not _TABLE_ROW_RE.match(lines[index]):
            output.append(lines[index])
            index += 1
            continue
        group: list[str] = []
        while index < len(lines) and _TABLE_ROW_RE.match(lines[index]):
            group.append(lines[index])
            index += 1
        parsed = [_split_markdown_row(row) for row in group]
        if len(parsed) >= 2 and all(_TABLE_SEP_CELL_RE.match(cell) for cell in parsed[1]):
            header = parsed[0]
            sep_width = len(parsed[1])
            data_rows = parsed[2:]
            if header and all(cell == "" for cell in header):
                if data_rows:
                    header = data_rows[0]
                    data_rows = data_rows[1:]
                else:
                    header = []
            width = max(len(header), sep_width)
            if width <= 0:
                width = max((len(row) for row in data_rows), default=0)
            if width <= 0:
                continue
            if len(header) < width:
                header = header + [""] * (width - len(header))
            fixed_rows: list[list[str]] = []
            for row in data_rows:
                if len(row) > width:
                    # Extra cells come from unescaped literal pipes inside a
                    # cell; fold the overflow back into the last cell.
                    merged = row[: width - 1]
                    merged.append(" | ".join(row[width - 1 :]))
                    row = merged
                elif len(row) < width:
                    row = row + [""] * (width - len(row))
                fixed_rows.append([_escape_table_cell(cell) for cell in row])
            header = [_escape_table_cell(cell) for cell in header]
            output.extend(_render_markdown_table([header, *fixed_rows]))
        else:
            output.extend(group)
    return "\n".join(output)


def _normalize_text(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    # PDF extractors (pdfminer) separate pages with a form feed; use blank lines.
    text = text.replace("\f", "\n\n")
    if text.startswith("\ufeff"):
        text = text[1:]
    lines = [line.rstrip() for line in text.split("\n")]
    start = 0
    while start < len(lines) and not lines[start].strip():
        start += 1
    end = len(lines)
    while end > start and not lines[end - 1].strip():
        end -= 1
    lines = lines[start:end]

    output: list[str] = []
    blank_run = 0
    for line in lines:
        if not line.strip():
            blank_run += 1
            if blank_run <= 1:
                output.append("")
        else:
            blank_run = 0
            output.append(line)
    return "\n".join(output).strip()


def _assert_text_quality(text: str, fmt: str) -> None:
    if "\x00" in text:
        raise WorkerError(
            "FILE_CORRUPT",
            f"{fmt} extraction produced binary/NUL characters",
            details={"format": fmt},
        )
    bad_controls = sum(
        1
        for ch in text
        if unicodedata.category(ch) == "Cc" and ch not in ("\n", "\r", "\t", "\f")
    )
    if bad_controls:
        raise WorkerError(
            "FILE_CORRUPT",
            f"{fmt} extraction produced control characters ({bad_controls})",
            details={"format": fmt, "count": bad_controls},
        )
    replacement = text.count("\ufffd")
    non_space = sum(1 for ch in text if not ch.isspace())
    if replacement and (replacement >= 3 or (non_space and replacement / non_space > 0.01)):
        raise WorkerError(
            "FILE_CORRUPT",
            f"{fmt} extraction produced replacement/garbled characters ({replacement})",
            details={"format": fmt, "count": replacement},
        )
    suspicious = sum(
        1 for ch in text if unicodedata.category(ch) in ("Co", "Cn", "Cs")
    )
    if non_space and suspicious / non_space > 0.05:
        raise WorkerError(
            "FILE_CORRUPT",
            f"{fmt} extraction appears garbled (unsupported/private-use characters)",
            details={"format": fmt, "count": suspicious},
        )


def _raise_empty_content(info: ValidatedFile) -> None:
    if info.format == "pdf":
        try:
            import pdfplumber  # type: ignore[import-not-found]

            with pdfplumber.open(info.path) as pdf:
                pages = list(pdf.pages)
                if not pages:
                    raise WorkerError(
                        "EMPTY_CONTENT",
                        "PDF contains no pages",
                        details={"format": "pdf"},
                    )
                has_drawings = False
                try:
                    for page in pages:
                        try:
                            if page.images:
                                raise WorkerError(
                                    "NO_TEXT_LAYER",
                                    "PDF has no extractable text layer (image-only/scanned); OCR is not supported",
                                    details={"format": "pdf"},
                                )
                            if page.rects or page.lines or page.curves:
                                has_drawings = True
                        finally:
                            try:
                                page.close()
                            except Exception:
                                pass
                finally:
                    for page in pages:
                        try:
                            page.close()
                        except Exception:
                            pass
                if has_drawings:
                    raise WorkerError(
                        "NO_TEXT_LAYER",
                        "PDF has no extractable text layer; OCR is not supported",
                        details={"format": "pdf"},
                    )
                raise WorkerError(
                    "EMPTY_CONTENT",
                    "PDF contains no text content",
                    details={"format": "pdf"},
                )
        except WorkerError:
            raise
        except Exception as exc:
            raise WorkerError(
                "FILE_CORRUPT",
                f"failed to inspect empty PDF content: {_short(exc)}",
                details={"format": "pdf"},
            ) from exc

    if info.format in ("docx", "pptx"):
        media_prefix = "word/media/" if info.format == "docx" else "ppt/media/"
        try:
            with zipfile.ZipFile(info.path) as archive:
                names = archive.namelist()
            if any(name.startswith(media_prefix) for name in names):
                raise WorkerError(
                    "NO_TEXT_LAYER",
                    f"{info.format.upper()} contains no extractable text (image-only); OCR is not supported",
                    details={"format": info.format},
                )
        except WorkerError:
            raise
        except Exception:
            pass

    raise WorkerError(
        "EMPTY_CONTENT",
        f"{info.format.upper()} document contains no text content",
        details={"format": info.format},
    )


def convert_request(params: Any) -> dict[str, Any]:
    """Validate and convert one convert request params object."""
    request = validate_convert_params(params)
    info = validate_file(request)
    _check_dependencies(request.format)

    warnings: list[str] = []
    started = time.perf_counter()
    if request.format == "xlsx":
        text, meta, extra_warnings = _convert_xlsx(info)
        warnings.extend(extra_warnings)
    else:
        text, meta, extra_warnings = _convert_with_markitdown(info)
        warnings.extend(extra_warnings)

    normalized = _normalize_text(text)
    if not normalized.strip():
        _raise_empty_content(info)
    _assert_text_quality(normalized, request.format)
    if len(normalized) > MAX_RAW_CHARS:
        raise WorkerError(
            "OUTPUT_LIMIT",
            f"{request.format} extracted text exceeds internal limit ({MAX_RAW_CHARS} chars)",
            details={"format": request.format, "chars": len(normalized), "limit": MAX_RAW_CHARS},
        )

    original_chars = len(normalized)
    truncated = original_chars > request.max_chars
    if truncated:
        normalized = normalized[: request.max_chars]
        warnings.append("OUTPUT_TRUNCATED")

    elapsed_ms = (time.perf_counter() - started) * 1000.0
    metadata: dict[str, Any] = {
        "fileName": request.file_name or os.path.basename(info.path),
        "inputBytes": info.size,
        "maxChars": request.max_chars,
        "originalChars": original_chars,
        "returnedChars": len(normalized),
        "durationMs": round(elapsed_ms, 3),
    }
    metadata.update(meta)

    return {
        "format": request.format,
        "text": normalized,
        "truncated": truncated,
        "warnings": warnings,
        "metadata": metadata,
        "chars": len(normalized),
    }


def extract_request(params: Any) -> dict[str, Any]:
    """Validate and run one structured `extract` request params object."""
    request = validate_extract_params(params)
    info = validate_file(request)
    _check_dependencies(request.format)
    # Imported lazily: segments reuses convert helpers without changing the
    # existing convert import graph.
    from . import segments

    try:
        return segments.extract_document(info, file_name=request.file_name)
    except WorkerError:
        raise
    except Exception as exc:
        raise WorkerError(
            "INTERNAL_ERROR",
            f"unexpected {request.format} extractor error: {_short(exc)}",
            details={"format": request.format, "causes": [type(exc).__name__]},
        ) from exc
