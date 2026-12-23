"""Structured, locator-preserving document extraction (protocol method `extract`).

The module keeps the same safety envelope as `convert` (validated local file,
format/container preflight, dependency and resource guards, text quality
checks) but returns addressable segments instead of one markdown blob:

- PDF: one `page` segment per page with text, locator `{page: N}` (1-based).
- DOCX: `paragraph` and `table` segments with `headingPath` and locators
  `{paragraph: N}` / `{table: N}` plus table-local paragraph metadata.
- XLSX: one non-empty `row` segment with locator `{sheet, row}` and cell
  values keyed by spreadsheet column letters.
- PPTX: one `slide` segment per slide with locator `{slide: N}`, tables, and
  speaker notes (also exposed via `meta.notes`).

Pages/rows/slides are never fabricated: numbers come from the parser itself.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import math
import time
import zipfile
from typing import Any
from xml.etree import ElementTree as ET

from . import capabilities
from .errors import WorkerError

PARSER_VERSION = "document-segments-1"

_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _w(tag: str) -> str:
    return f"{{{_W_NS}}}{tag}"


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as handle:
            while True:
                chunk = handle.read(1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
    except OSError as exc:
        raise WorkerError(
            "UNAVAILABLE",
            f"cannot read input file for hashing: {exc.strerror or type(exc).__name__}",
        ) from exc
    return digest.hexdigest()


def _col_letter(index: int) -> str:
    if index < 1:
        return ""
    letters: list[str] = []
    value = index
    while value > 0:
        value, remainder = divmod(value - 1, 26)
        letters.append(chr(ord("A") + remainder))
    return "".join(reversed(letters))


def _segment(
    index: int,
    kind: str,
    locator: dict[str, Any],
    text: str,
    *,
    heading_path: list[str] | None = None,
    cells: list[dict[str, str]] | None = None,
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    item: dict[str, Any] = {
        "index": index,
        "kind": kind,
        "locator": locator,
        "text": text,
        "chars": len(text),
        "headingPath": list(heading_path or []),
    }
    if cells is not None:
        item["cells"] = cells
    if meta:
        item["meta"] = meta
    return item


def _check_output_budget(total_chars: int, fmt: str) -> None:
    from . import converter

    if total_chars > converter.MAX_RAW_CHARS:
        raise WorkerError(
            "OUTPUT_LIMIT",
            f"{fmt} extracted text exceeds internal limit ({converter.MAX_RAW_CHARS} chars)",
            details={"format": fmt, "chars": total_chars, "limit": converter.MAX_RAW_CHARS},
        )


# ---------------------------------------------------------------------------
# PDF
# ---------------------------------------------------------------------------

def _extract_pdf(info: Any) -> tuple[list[dict[str, Any]], dict[str, Any], list[str], dict[str, Any]]:
    from . import converter

    try:
        import pdfplumber  # type: ignore[import-not-found]
    except Exception as exc:  # pragma: no cover - dependency check normally catches it
        raise WorkerError(
            "DEPENDENCY_MISSING",
            f"pdfplumber is required for PDF extraction: {exc}",
            details={"format": "pdf", "missing": ["pdfplumber"]},
        ) from exc

    segments: list[dict[str, Any]] = []
    warnings: list[str] = []
    total_chars = 0
    total_pages = 0
    try:
        with pdfplumber.open(info.path) as pdf:
            pages = list(pdf.pages)
            total_pages = len(pages)
            for page in pages:
                try:
                    page_number = int(page.page_number)
                    raw = page.extract_text() or ""
                finally:
                    try:
                        page.close()
                    except Exception:
                        pass
                text = converter._normalize_text(raw)
                if not text.strip():
                    continue
                total_chars += len(text)
                _check_output_budget(total_chars, "pdf")
                segments.append(
                    _segment(
                        len(segments),
                        "page",
                        {"page": page_number},
                        text,
                        heading_path=[],
                    )
                )
    except WorkerError:
        raise
    except Exception as exc:
        raise WorkerError(
            "FILE_CORRUPT",
            f"failed to parse PDF document: {converter._short(exc)}",
            details={"format": "pdf", "causes": [type(exc).__name__]},
        ) from exc

    if not segments:
        converter._raise_empty_content(info)
    structure = {"pages": total_pages}
    meta = {"converter": "pdfplumber"}
    return segments, structure, warnings, meta


# ---------------------------------------------------------------------------
# DOCX
# ---------------------------------------------------------------------------

def _load_docx_styles(archive: zipfile.ZipFile) -> dict[str, dict[str, Any]]:
    styles: dict[str, dict[str, Any]] = {}
    try:
        raw = archive.read("word/styles.xml")
    except KeyError:
        return styles
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return styles
    for style in root.findall(_w("style")):
        style_id = style.attrib.get(_w("styleId"))
        if not style_id:
            continue
        name_el = style.find(_w("name"))
        name = name_el.attrib.get(_w("val"), "") if name_el is not None else ""
        outline_lvl: int | None = None
        ppr = style.find(_w("pPr"))
        if ppr is not None:
            outline = ppr.find(_w("outlineLvl"))
            if outline is not None:
                try:
                    outline_lvl = int(outline.attrib.get(_w("val"), ""))
                except (TypeError, ValueError):
                    outline_lvl = None
        styles[style_id] = {"name": name, "outlineLvl": outline_lvl}
    return styles


def _docx_paragraph_text(paragraph: ET.Element) -> str:
    parts: list[str] = []
    for node in paragraph.iter():
        tag = node.tag
        if tag == _w("t"):
            parts.append(node.text or "")
        elif tag == _w("tab"):
            parts.append("\t")
        elif tag in (_w("br"), _w("cr")):
            parts.append("\n")
    text = "".join(parts)
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _docx_heading_level(paragraph: ET.Element, styles: dict[str, dict[str, Any]]) -> int | None:
    ppr = paragraph.find(_w("pPr"))
    if ppr is None:
        return None
    pstyle = ppr.find(_w("pStyle"))
    if pstyle is None:
        return None
    style_id = pstyle.attrib.get(_w("val"), "")
    if not style_id:
        return None
    lowered = style_id.lower().replace(" ", "")
    info = styles.get(style_id, {})
    name = str(info.get("name", "") or "").strip().lower()
    if lowered.startswith("heading"):
        digits = "".join(ch for ch in lowered if ch.isdigit())
        if digits:
            return max(1, min(int(digits), 9))
        return 1
    if name.startswith("heading"):
        digits = "".join(ch for ch in name if ch.isdigit())
        if digits:
            return max(1, min(int(digits), 9))
        return 1
    outline = info.get("outlineLvl")
    if isinstance(outline, int) and 0 <= outline < 9:
        return outline + 1
    if lowered in ("title", "subtitle"):
        return 1 if lowered == "title" else 2
    return None


def _extract_docx(info: Any) -> tuple[list[dict[str, Any]], dict[str, Any], list[str], dict[str, Any]]:
    try:
        with zipfile.ZipFile(info.path) as archive:
            document_raw = archive.read("word/document.xml")
            styles = _load_docx_styles(archive)
    except Exception as exc:
        raise WorkerError(
            "FILE_CORRUPT",
            f"failed to read DOCX package: {type(exc).__name__}",
            details={"format": "docx", "causes": [type(exc).__name__]},
        ) from exc

    try:
        root = ET.fromstring(document_raw)
    except ET.ParseError as exc:
        raise WorkerError(
            "FILE_CORRUPT",
            f"malformed DOCX document XML: {exc}",
            details={"format": "docx", "causes": ["ParseError"]},
        ) from exc

    body = root.find(_w("body"))
    if body is None:
        raise WorkerError(
            "FILE_CORRUPT",
            "DOCX document has no body element",
            details={"format": "docx"},
        )

    segments: list[dict[str, Any]] = []
    warnings: list[str] = []
    heading_path: list[str] = []
    paragraph_count = 0
    table_count = 0
    total_chars = 0

    def append_segment(seg: dict[str, Any]) -> None:
        nonlocal total_chars
        total_chars += seg["chars"]
        _check_output_budget(total_chars, "docx")
        segments.append(seg)

    def handle_paragraph(paragraph: ET.Element) -> None:
        nonlocal paragraph_count, heading_path
        text = _docx_paragraph_text(paragraph).strip()
        if not text:
            return
        level = _docx_heading_level(paragraph, styles)
        if level is not None:
            heading_path = heading_path[: level - 1] + [text]
        paragraph_count += 1
        append_segment(
            _segment(
                len(segments),
                "paragraph",
                {"paragraph": paragraph_count},
                text,
                heading_path=heading_path,
            )
        )

    def handle_table(table: ET.Element) -> None:
        nonlocal table_count
        table_count += 1
        rows: list[list[str]] = []
        table_paragraphs: list[dict[str, Any]] = []
        local_paragraph = 0
        row_elements = table.findall(_w("tr"))
        for row_el in row_elements:
            row_cells: list[str] = []
            for cell in row_el.findall(_w("tc")):
                cell_paragraphs: list[str] = []
                for p in cell.findall(_w("p")):
                    ptext = _docx_paragraph_text(p).strip()
                    if not ptext:
                        continue
                    cell_paragraphs.append(ptext)
                    local_paragraph += 1
                    table_paragraphs.append({"paragraph": local_paragraph, "text": ptext})
                row_cells.append(" ".join(cell_paragraphs).replace("\n", " "))
            rows.append(row_cells)
        row_lines: list[str] = []
        for row in rows:
            non_empty = [cell for cell in row if cell.strip()]
            if non_empty:
                row_lines.append(" | ".join(cell.replace("\n", " ") for cell in row))
        table_text = "\n".join(row_lines)
        if not table_text.strip():
            return
        max_columns = max((len(row) for row in rows), default=0)
        meta: dict[str, Any] = {"rows": len(rows), "columns": max_columns}
        if table_paragraphs:
            meta["paragraphs"] = table_paragraphs
        append_segment(
            _segment(
                len(segments),
                "table",
                {"table": table_count},
                table_text,
                heading_path=heading_path,
                meta=meta,
            )
        )

    def walk_blocks(container: ET.Element) -> None:
        for child in list(container):
            tag = _local_name(child.tag)
            if tag == "p":
                handle_paragraph(child)
            elif tag == "tbl":
                handle_table(child)
            elif tag == "sdt":
                content = child.find(_w("sdtContent"))
                if content is not None:
                    walk_blocks(content)

    walk_blocks(body)

    if not segments:
        from . import converter

        converter._raise_empty_content(info)

    structure = {"paragraphs": paragraph_count, "tables": table_count}
    meta = {"converter": "ooxml-xml"}
    return segments, structure, warnings, meta


# ---------------------------------------------------------------------------
# XLSX
# ---------------------------------------------------------------------------

def _cell_text(value: Any) -> str:
    from . import converter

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
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _extract_xlsx(info: Any) -> tuple[list[dict[str, Any]], dict[str, Any], list[str], dict[str, Any]]:
    from . import converter
    from .constants import MAX_XLSX_CELLS, MAX_XLSX_ROWS, MAX_XLSX_SHEETS

    try:
        import openpyxl  # type: ignore[import-not-found]
    except Exception as exc:  # pragma: no cover
        raise WorkerError(
            "DEPENDENCY_MISSING",
            f"openpyxl is required for xlsx extraction: {converter._short(exc)}",
            details={"format": "xlsx", "missing": ["openpyxl"]},
        ) from exc

    workbook_stream = None
    try:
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
            f"failed to parse XLSX workbook: {converter._short(exc)}",
            details={"format": "xlsx", "causes": [type(exc).__name__]},
        ) from exc

    segments: list[dict[str, Any]] = []
    warnings: list[str] = []
    sheet_structure: list[dict[str, Any]] = []
    total_rows = 0
    total_cells = 0
    total_chars = 0
    used_sheets: list[str] = []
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
            sheet_rows = 0
            sheet_columns = 0
            row_number = 0
            try:
                for row in worksheet.iter_rows(values_only=True):
                    row_number += 1
                    total_rows += 1
                    if total_rows > MAX_XLSX_ROWS:
                        raise WorkerError(
                            "TOO_LARGE",
                            f"workbook exceeds row limit ({MAX_XLSX_ROWS})",
                            details={"format": "xlsx", "limit": MAX_XLSX_ROWS},
                        )
                    end = len(row)
                    while end > 0 and converter._is_blank_value(row[end - 1]):
                        end -= 1
                    if end == 0:
                        continue
                    total_cells += end
                    if total_cells > MAX_XLSX_CELLS:
                        raise WorkerError(
                            "TOO_LARGE",
                            f"workbook exceeds cell limit ({MAX_XLSX_CELLS})",
                            details={"format": "xlsx", "limit": MAX_XLSX_CELLS},
                        )
                    cells: list[dict[str, str]] = []
                    values: list[str] = []
                    for col_index in range(1, end + 1):
                        value = row[col_index - 1]
                        if converter._is_blank_value(value):
                            continue
                        text_value = _cell_text(value)
                        if not text_value.strip():
                            continue
                        col = _col_letter(col_index)
                        cells.append({"col": col, "value": text_value})
                        values.append(text_value)
                        sheet_columns = max(sheet_columns, col_index)
                    if not values:
                        continue
                    row_text = " | ".join(values)
                    total_chars += len(row_text)
                    _check_output_budget(total_chars, "xlsx")
                    segments.append(
                        _segment(
                            len(segments),
                            "row",
                            {"sheet": title, "row": row_number},
                            row_text,
                            heading_path=[title],
                            cells=cells,
                            meta={"columns": sheet_columns},
                        )
                    )
                    sheet_rows += 1
            except WorkerError:
                raise
            except Exception as exc:
                raise WorkerError(
                    "FILE_CORRUPT",
                    f"failed to read worksheet '{title}': {converter._short(exc)}",
                    details={"format": "xlsx", "sheet": title, "causes": [type(exc).__name__]},
                ) from exc
            sheet_structure.append({"name": title, "rows": sheet_rows, "columns": sheet_columns})
            if sheet_rows:
                used_sheets.append(title)
            else:
                warnings.append(f"SKIPPED_EMPTY_SHEET:{title}")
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

    if not segments:
        converter._raise_empty_content(info)

    structure = {"sheets": sheet_structure, "rows": len(segments)}
    meta = {"converter": "openpyxl", "sheets": used_sheets}
    return segments, structure, warnings, meta


# ---------------------------------------------------------------------------
# PPTX
# ---------------------------------------------------------------------------

def _iter_pptx_shapes(shapes: Any) -> list[Any]:
    result: list[Any] = []
    for shape in shapes:
        result.append(shape)
        try:
            nested = getattr(shape, "shapes", None)
            if nested is not None and not getattr(shape, "has_text_frame", False) and not getattr(shape, "has_table", False):
                result.extend(_iter_pptx_shapes(nested))
        except Exception:
            continue
    return result


def _extract_pptx(info: Any) -> tuple[list[dict[str, Any]], dict[str, Any], list[str], dict[str, Any]]:
    from . import converter

    try:
        from pptx import Presentation  # type: ignore[import-not-found]
    except Exception as exc:  # pragma: no cover
        raise WorkerError(
            "DEPENDENCY_MISSING",
            f"python-pptx is required for PPTX extraction: {converter._short(exc)}",
            details={"format": "pptx", "missing": ["python-pptx"]},
        ) from exc

    stream = None
    try:
        stream = open(info.path, "rb")
        presentation = Presentation(stream)
    except Exception as exc:
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass
        raise WorkerError(
            "FILE_CORRUPT",
            f"failed to parse PPTX presentation: {converter._short(exc)}",
            details={"format": "pptx", "causes": [type(exc).__name__]},
        ) from exc

    segments: list[dict[str, Any]] = []
    warnings: list[str] = []
    total_chars = 0
    total_slides = 0
    try:
        slides = list(presentation.slides)
        total_slides = len(slides)
        for slide_index, slide in enumerate(slides, start=1):
            parts: list[str] = []
            for shape in _iter_pptx_shapes(slide.shapes):
                try:
                    if getattr(shape, "has_text_frame", False):
                        frame_text = (shape.text_frame.text or "").strip()
                        if frame_text:
                            parts.append(frame_text)
                    elif getattr(shape, "has_table", False):
                        table = shape.table
                        for row in table.rows:
                            cell_values = []
                            for cell in row.cells:
                                value = (cell.text or "").strip().replace("\r", " ").replace("\n", " ")
                                if value:
                                    cell_values.append(value)
                            if cell_values:
                                parts.append(" | ".join(cell_values))
                except Exception as exc:
                    raise WorkerError(
                        "FILE_CORRUPT",
                        f"failed to read slide {slide_index} shape: {converter._short(exc)}",
                        details={"format": "pptx", "slide": slide_index},
                    ) from exc
            notes = ""
            try:
                if slide.has_notes_slide and slide.notes_slide is not None:
                    notes_frame = slide.notes_slide.notes_text_frame
                    if notes_frame is not None:
                        notes = (notes_frame.text or "").strip()
            except Exception:
                notes = ""
            if notes:
                parts.append(notes)
            text = converter._normalize_text("\n".join(parts))
            if not text.strip():
                continue
            meta: dict[str, Any] = {}
            if notes:
                meta["notes"] = notes
            total_chars += len(text)
            _check_output_budget(total_chars, "pptx")
            segments.append(
                _segment(
                    len(segments),
                    "slide",
                    {"slide": slide_index},
                    text,
                    heading_path=[],
                    meta=meta or None,
                )
            )
    except WorkerError:
        raise
    except Exception as exc:
        raise WorkerError(
            "FILE_CORRUPT",
            f"failed to read PPTX slides: {converter._short(exc)}",
            details={"format": "pptx", "causes": [type(exc).__name__]},
        ) from exc
    finally:
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass

    if not segments:
        converter._raise_empty_content(info)

    structure = {"slides": total_slides}
    meta = {"converter": "python-pptx"}
    return segments, structure, warnings, meta


_EXTRACTORS = {
    "pdf": _extract_pdf,
    "docx": _extract_docx,
    "xlsx": _extract_xlsx,
    "pptx": _extract_pptx,
}


def extract_document(info: Any, *, file_name: str | None = None) -> dict[str, Any]:
    """Extract addressable segments from an already validated document."""
    from . import converter

    started = time.perf_counter()
    content_sha256 = _sha256_file(info.path)
    extractor = _EXTRACTORS.get(info.format)
    if extractor is None:  # pragma: no cover - validation rejects unknown formats
        raise WorkerError(
            "UNSUPPORTED_FORMAT",
            f"unsupported format: {info.format}",
            details={"format": info.format},
        )
    segments, structure, warnings, meta = extractor(info)

    if not segments:
        converter._raise_empty_content(info)
    combined = "\n\n".join(segment["text"] for segment in segments)
    if not combined.strip():
        converter._raise_empty_content(info)
    converter._assert_text_quality(combined, info.format)
    chars = sum(segment["chars"] for segment in segments)
    _check_output_budget(chars, info.format)

    elapsed_ms = (time.perf_counter() - started) * 1000.0
    metadata: dict[str, Any] = {
        "fileName": file_name or _safe_basename(info.path),
        "inputBytes": info.size,
        "durationMs": round(elapsed_ms, 3),
        "parserVersion": PARSER_VERSION,
        "contentSha256": content_sha256,
    }
    metadata.update(meta)

    return {
        "format": info.format,
        "parserVersion": PARSER_VERSION,
        "contentSha256": content_sha256,
        "segments": segments,
        "structure": structure,
        "warnings": warnings,
        "metadata": metadata,
        "chars": chars,
        "complete": True,
    }


def _safe_basename(path: str) -> str:
    import os

    return os.path.basename(path)
