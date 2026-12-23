"""Tests for structured `extract` segments.

Self-authored fixtures only (fixture_factory plus small local builders).
"""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path

import pytest

import fixture_factory as ff
from amadeus_document_worker.converter import convert_request, extract_request
from amadeus_document_worker.errors import WorkerError
from amadeus_document_worker.worker import run_worker

PARSER_VERSION = "document-segments-1"


def _extract(path, fmt, **extra):
    params = {"inputPath": str(path), "format": fmt}
    params.update(extra)
    return extract_request(params)


def _error(path, fmt, **extra) -> WorkerError:
    with pytest.raises(WorkerError) as excinfo:
        _extract(path, fmt, **extra)
    return excinfo.value


def _write_docx_paragraphs(path: Path, paragraphs: list[tuple[str, str | None]]) -> None:
    body = "".join(ff._docx_paragraph(text, style) for text, style in paragraphs)
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body}<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/></w:sectPr></w:body></w:document>"
    )
    ff._write_ooxml_zip(path, ff._docx_package(document))


def _assert_common_shape(result: dict, fmt: str) -> None:
    assert result["format"] == fmt
    assert result["parserVersion"] == PARSER_VERSION
    assert result["complete"] is True
    assert len(result["contentSha256"]) == 64
    assert all(ch in "0123456789abcdef" for ch in result["contentSha256"])
    assert isinstance(result["segments"], list) and result["segments"]
    assert isinstance(result["structure"], dict)
    assert isinstance(result["warnings"], list)
    assert isinstance(result["metadata"], dict)
    assert "inputPath" not in result["metadata"]
    assert result["chars"] == sum(segment["chars"] for segment in result["segments"])
    for index, segment in enumerate(result["segments"]):
        assert segment["index"] == index
        assert segment["chars"] == len(segment["text"])
        assert isinstance(segment["locator"], dict)
    json.dumps(result, ensure_ascii=False)


def test_pdf_pages_locators_and_content_sha(fixtures):
    path = fixtures["sample.pdf"]
    result = _extract(path, "pdf")
    _assert_common_shape(result, "pdf")
    assert result["contentSha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    assert result["structure"]["pages"] == 2
    assert [s["kind"] for s in result["segments"]] == ["page", "page"]
    assert [s["locator"] for s in result["segments"]] == [{"page": 1}, {"page": 2}]
    assert "Quarterly Report 2026 季度报告" in result["segments"][0]["text"]
    assert "中文段落与日本語の文章を含みます。" in result["segments"][0]["text"]
    assert "日本 Japan | 760 | 日本語メモ" in result["segments"][1]["text"]
    assert "Page 2 of 2" in result["segments"][1]["text"]
    assert result["warnings"] == []


def test_pdf_blank_page_is_skipped_without_fabricating_page_numbers(tmp_path):
    path = tmp_path / "pages.pdf"
    ff.make_text_pdf(
        path,
        [
            ["First page 第一页"],
            [],
            ["Answer on the real third page 第三页答案"],
        ],
    )
    result = _extract(path, "pdf")
    assert result["structure"]["pages"] == 3
    assert [s["locator"] for s in result["segments"]] == [{"page": 1}, {"page": 3}]
    assert "第三页答案" in result["segments"][1]["text"]


def test_docx_heading_path_paragraphs_and_tables(fixtures):
    result = _extract(fixtures["sample.docx"], "docx")
    _assert_common_shape(result, "docx")
    segments = result["segments"]
    paragraphs = [s for s in segments if s["kind"] == "paragraph"]
    tables = [s for s in segments if s["kind"] == "table"]
    assert [s["locator"] for s in paragraphs] == [{"paragraph": i} for i in range(1, 7)]
    assert paragraphs[0]["headingPath"] == ["项目报告 Project Report"]
    assert paragraphs[1]["headingPath"] == ["项目报告 Project Report"]
    assert "这是中文段落，包含 English text 和 日本語の文章。" in paragraphs[1]["text"]
    assert paragraphs[3]["headingPath"] == ["项目报告 Project Report", "数据表格 Data Table"]
    assert len(tables) == 2
    assert tables[0]["locator"] == {"table": 1}
    assert tables[0]["headingPath"] == ["项目报告 Project Report", "数据表格 Data Table"]
    assert "华东 East | 1200 | 增长 Growth | 稳定" in tables[0]["text"]
    assert "日本 Japan | 760 | 日本語メモ" in tables[0]["text"]
    assert tables[0]["meta"]["paragraphs"][0] == {"paragraph": 1, "text": "地区 Region"}
    assert any(item["text"] == "日本 Japan" for item in tables[0]["meta"]["paragraphs"])
    assert tables[1]["locator"] == {"table": 2}
    assert result["structure"] == {"paragraphs": 6, "tables": 2}


def test_docx_long_single_paragraph_and_mixed_languages(tmp_path):
    long_text = ("长段落 Long paragraph 日本語テキスト 0123456789 " * 260).strip()
    assert len(long_text) > 9000
    path = tmp_path / "long_paragraph.docx"
    _write_docx_paragraphs(
        path,
        [
            ("标题 Heading", "Heading1"),
            (long_text, None),
            ("最后一句 Final answer 終わり", None),
        ],
    )
    result = _extract(path, "docx")
    _assert_common_shape(result, "docx")
    segments = result["segments"]
    assert len(segments) == 3
    assert segments[1]["chars"] == len(long_text)
    assert segments[1]["text"] == long_text
    assert segments[1]["headingPath"] == ["标题 Heading"]
    assert segments[2]["text"] == "最后一句 Final answer 終わり"


def test_xlsx_rows_cells_sheets_and_empty_sheet(fixtures):
    result = _extract(fixtures["sample.xlsx"], "xlsx")
    _assert_common_shape(result, "xlsx")
    assert "SKIPPED_EMPTY_SHEET:Blank" in result["warnings"]
    segments = result["segments"]
    assert all(s["kind"] == "row" for s in segments)
    sales_rows = [s for s in segments if s["locator"]["sheet"] == "销售 Sales"]
    assert [s["locator"]["row"] for s in sales_rows] == [1, 3, 4, 5, 6, 8, 9, 10, 11]
    sales_title = sales_rows[0]
    assert sales_title["cells"] == [{"col": "A", "value": "销售报告 Sales Report"}]
    row4 = next(s for s in sales_rows if s["locator"]["row"] == 4)
    assert row4["cells"] == [
        {"col": "A", "value": "华东"},
        {"col": "B", "value": "1200"},
        {"col": "C", "value": "增长 Growth | 稳定"},
        {"col": "D", "value": "2180"},
    ]
    row5 = next(s for s in sales_rows if s["locator"]["row"] == 5)
    assert {"col": "C", "value": "Unnamed"} in row5["cells"]
    notes_rows = [s for s in segments if s["locator"]["sheet"] == "Notes"]
    assert [s["locator"]["row"] for s in notes_rows] == [2, 3]
    assert "第二页 Second sheet 日本語" in notes_rows[0]["text"]
    sheets = {item["name"]: item for item in result["structure"]["sheets"]}
    assert sheets["销售 Sales"]["rows"] == 9
    assert sheets["销售 Sales"]["columns"] == 4
    assert sheets["Blank"]["rows"] == 0
    assert sheets["Notes"]["rows"] == 2


def test_xlsx_long_cell_and_target_last_sheet_row(tmp_path):
    from openpyxl import Workbook

    path = tmp_path / "long_cell.xlsx"
    workbook = Workbook()
    first = workbook.active
    first.title = "First"
    first["A1"] = "first sheet"
    second = workbook.create_sheet("Target 目标")
    long_value = "长单元格 CellValue 日本語 " * 500
    assert len(long_value) > 8000
    second["C5"] = long_value
    second["D5"] = "最后单元格 Last"
    workbook.save(path)
    result = _extract(path, "xlsx")
    _assert_common_shape(result, "xlsx")
    target = [s for s in result["segments"] if s["locator"]["sheet"] == "Target 目标"]
    assert len(target) == 1
    assert target[0]["locator"]["row"] == 5
    assert target[0]["cells"][0] == {"col": "C", "value": long_value}
    assert target[0]["cells"][1] == {"col": "D", "value": "最后单元格 Last"}


def test_pptx_slides_tables_notes(fixtures):
    result = _extract(fixtures["sample.pptx"], "pptx")
    _assert_common_shape(result, "pptx")
    segments = result["segments"]
    assert [s["kind"] for s in segments] == ["slide", "slide"]
    assert [s["locator"] for s in segments] == [{"slide": 1}, {"slide": 2}]
    slide1 = segments[0]
    assert "演示标题 Presentation" in slide1["text"]
    assert "第一点：本地文档转换 Local only" in slide1["text"]
    assert "Second bullet: CJK 日本語の箇条書き" in slide1["text"]
    assert slide1["meta"]["notes"] == "演讲者备注 Speaker note 中文"
    assert "演讲者备注 Speaker note 中文" in slide1["text"]
    slide2 = segments[1]
    assert "数据表 Data Table" in slide2["text"]
    assert "华东 East | 1200" in slide2["text"]
    assert "日本 Japan | 日本語 760" in slide2["text"]
    assert result["structure"] == {"slides": 2}


def test_empty_no_text_layer_and_corrupt_errors(fixtures):
    cases = [
        ("blank.pdf", "pdf", "EMPTY_CONTENT"),
        ("empty.pdf", "pdf", "EMPTY_CONTENT"),
        ("scanned.pdf", "pdf", "NO_TEXT_LAYER"),
        ("blank.docx", "docx", "EMPTY_CONTENT"),
        ("blank.pptx", "pptx", "EMPTY_CONTENT"),
        ("corrupt.pdf", "pdf", "FILE_CORRUPT"),
        ("corrupt.docx", "docx", "FILE_CORRUPT"),
        ("corrupt.xlsx", "xlsx", "FILE_CORRUPT"),
        ("corrupt.pptx", "pptx", "FILE_CORRUPT"),
        ("bad_xml.docx", "docx", "FILE_CORRUPT"),
        ("bad_xml.xlsx", "xlsx", "FILE_CORRUPT"),
        ("bad_xml.pptx", "pptx", "FILE_CORRUPT"),
        ("encrypted.pdf", "pdf", "UNSUPPORTED_FORMAT"),
        ("text_as_pdf.pdf", "pdf", "EXTENSION_MISMATCH"),
    ]
    for name, fmt, expected in cases:
        error = _error(fixtures[name], fmt)
        assert error.code == expected, (name, error.code, error.message)


def test_extract_parameter_validation_and_missing_dependencies(fixtures, monkeypatch):
    with pytest.raises(WorkerError) as excinfo:
        extract_request({"inputPath": str(fixtures["sample.pdf"]), "format": "pdf", "maxChars": 100})
    assert excinfo.value.code == "INVALID_INPUT"
    with pytest.raises(WorkerError) as excinfo:
        extract_request({"inputPath": "relative.pdf", "format": "pdf"})
    assert excinfo.value.code == "INVALID_INPUT"
    with pytest.raises(WorkerError) as excinfo:
        extract_request({"inputPath": "https://example.invalid/a.pdf", "format": "pdf"})
    assert excinfo.value.code == "INVALID_INPUT"
    with pytest.raises(WorkerError) as excinfo:
        extract_request({"inputPath": str(fixtures["sample.pdf"]), "format": "txt"})
    assert excinfo.value.code == "UNSUPPORTED_FORMAT"

    import amadeus_document_worker.capabilities as capabilities

    original = capabilities.module_available
    monkeypatch.setattr(
        capabilities,
        "module_available",
        lambda name: False if name in ("markitdown", "openpyxl") else original(name),
    )
    for fmt in ("pdf", "docx", "pptx"):
        error = _error(fixtures[f"sample.{fmt}"], fmt)
        assert error.code == "DEPENDENCY_MISSING"
        assert "markitdown" in error.details["missing"]
    xlsx_error = _error(fixtures["sample.xlsx"], "xlsx")
    assert xlsx_error.code == "DEPENDENCY_MISSING"
    assert xlsx_error.details["missing"] == ["openpyxl"]


def test_payload_bin_with_filename_and_content_guards(fixtures, tmp_path):
    for fmt, expected in (
        ("pdf", "Quarterly Report 2026 季度报告"),
        ("docx", "项目报告 Project Report"),
        ("xlsx", "销售报告 Sales Report"),
        ("pptx", "演示标题 Presentation"),
    ):
        payload = tmp_path / f"payload-{fmt}.bin"
        payload.write_bytes(fixtures[f"sample.{fmt}"].read_bytes())
        result = _extract(payload, fmt, fileName=f"sample.{fmt}")
        _assert_common_shape(result, fmt)
        assert expected in "\n".join(segment["text"] for segment in result["segments"])
        assert result["metadata"]["fileName"] == f"sample.{fmt}"

    payload = tmp_path / "payload.bin"
    payload.write_bytes(fixtures["sample.pdf"].read_bytes())
    assert _error(payload, "pdf").code == "EXTENSION_MISMATCH"
    assert _error(payload, "pdf", fileName="sample.docx").code == "EXTENSION_MISMATCH"
    assert _extract(payload, "pdf", fileName="sample.pdf")["format"] == "pdf"

    # Disguised/corrupt content still fails before extraction.
    disguised = tmp_path / "disguised.bin"
    disguised.write_bytes(fixtures["sample.docx"].read_bytes())
    assert _error(disguised, "pdf", fileName="sample.pdf").code == "EXTENSION_MISMATCH"
    corrupt = tmp_path / "corrupt.bin"
    corrupt.write_bytes(fixtures["corrupt.pdf"].read_bytes())
    assert _error(corrupt, "pdf", fileName="sample.pdf").code == "FILE_CORRUPT"


def test_output_limit_and_convert_behavior_unchanged(fixtures, monkeypatch):
    import amadeus_document_worker.converter as converter

    monkeypatch.setattr(converter, "MAX_RAW_CHARS", 20)
    error = _error(fixtures["sample.pdf"], "pdf")
    assert error.code == "OUTPUT_LIMIT"
    monkeypatch.undo()

    converted = convert_request({"inputPath": str(fixtures["sample.pdf"]), "format": "pdf"})
    assert "text" in converted and "segments" not in converted
    assert converted["truncated"] is False
    assert "Quarterly Report 2026 季度报告" in converted["text"]


def test_worker_protocol_extract_and_convert_compatibility(fixtures):
    requests = [
        {"id": "x1", "method": "extract", "params": {"inputPath": str(fixtures["sample.pdf"]), "format": "pdf"}},
        {"id": "c1", "method": "convert", "params": {"inputPath": str(fixtures["sample.pdf"]), "format": "pdf", "maxChars": 200}},
        {"id": "x2", "method": "extract", "params": {"inputPath": str(fixtures["corrupt.pdf"]), "format": "pdf"}},
        {"id": "x3", "method": "extract", "params": {"inputPath": str(fixtures["sample.docx"]), "format": "docx"}},
        {"id": "bye", "method": "shutdown"},
    ]
    input_bytes = b"".join((json.dumps(item, ensure_ascii=False) + "\n").encode("utf-8") for item in requests)
    out = io.BytesIO()
    errors = io.BytesIO()
    code = run_worker(io.BytesIO(input_bytes), out, errors)
    assert code == 0
    frames = [json.loads(line) for line in out.getvalue().decode("utf-8").splitlines()]
    assert frames[0]["event"] == "ready"
    assert frames[0]["protocol"] == "amadeus-document-worker-1"
    assert frames[1]["id"] == "x1" and frames[1]["ok"] is True
    assert frames[1]["result"]["parserVersion"] == PARSER_VERSION
    assert [s["locator"] for s in frames[1]["result"]["segments"]] == [{"page": 1}, {"page": 2}]
    assert frames[2]["id"] == "c1" and frames[2]["ok"] is True
    assert "segments" not in frames[2]["result"]
    assert "季度报告" in frames[2]["result"]["text"]
    assert frames[3]["id"] == "x2" and frames[3]["ok"] is False
    assert frames[3]["error"]["code"] == "FILE_CORRUPT"
    # Worker keeps serving after a structured extraction error.
    assert frames[4]["id"] == "x3" and frames[4]["ok"] is True
    assert frames[4]["result"]["format"] == "docx"
    assert frames[5]["id"] == "bye" and frames[5]["ok"] is True
