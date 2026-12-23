from __future__ import annotations

import pytest

from amadeus_document_worker.converter import convert_request
from amadeus_document_worker.errors import WorkerError


def _convert(path, fmt, **extra):
    params = {"inputPath": str(path), "format": fmt}
    params.update(extra)
    return convert_request(params)


def _error(path, fmt, **extra) -> WorkerError:
    with pytest.raises(WorkerError) as excinfo:
        _convert(path, fmt, **extra)
    return excinfo.value


def test_pdf_real_conversion_quality(fixtures):
    result = _convert(fixtures["sample.pdf"], "pdf")
    assert result["format"] == "pdf"
    assert result["truncated"] is False
    assert result["warnings"] == []
    assert result["chars"] == len(result["text"])
    text = result["text"]
    assert "Quarterly Report 2026 季度报告" in text
    assert "中文段落与日本語の文章を含みます。" in text
    assert "增长 Growth" in text
    assert "日本語メモ" in text
    assert "Special: <tag> & \"quote\" 'apostrophe' | pipe \\ slash" in text
    assert "\x0c" not in text
    assert "\ufffd" not in text
    metadata = result["metadata"]
    assert metadata["converter"] == "markitdown-0.1.10"
    assert metadata["fileName"] == "sample.pdf"
    assert metadata["originalChars"] == result["chars"]
    assert metadata["returnedChars"] == result["chars"]
    assert metadata["inputBytes"] == fixtures["sample.pdf"].stat().st_size
    assert "inputPath" not in metadata


def test_docx_real_conversion_headings_tables_special_chars(fixtures):
    result = _convert(fixtures["sample.docx"], "docx")
    text = result["text"]
    assert "# 项目报告 Project Report" in text
    assert "## 数据表格 Data Table" in text
    assert "这是中文段落，包含 English text 和 日本語の文章。" in text
    assert "特殊字符：<tag> & \"quote\" 'apostrophe' | pipe \\ slash" in text
    assert "| 地区 Region | 销售额 Sales | 备注 Note |" in text
    assert "| --- | --- | --- |" in text
    assert "| 华东 East | 1200 | 增长 Growth \\| 稳定 |" in text
    assert "| 日本 Japan | 760 | 日本語メモ |" in text
    assert "## 第二张表 Second Table" in text
    assert "| 项目 Item | 数值 Value |" in text
    assert "| Alpha | 10 |" in text
    assert "|  |  |  |" not in text
    assert result["truncated"] is False
    assert result["metadata"]["converter"] == "markitdown-0.1.10"


def test_xlsx_real_conversion_quality_and_noise_fixed(fixtures):
    result = _convert(fixtures["sample.xlsx"], "xlsx")
    text = result["text"]
    assert "## 销售 Sales" in text
    assert "销售报告 Sales Report" in text
    assert "| 地区 | 销售额 | 备注 | 缓存合计 |" in text
    assert "| --- | --- | --- | --- |" in text
    # Cached formula value is read; formula text is never evaluated/output.
    assert "| 华东 | 1200 | 增长 Growth \\| 稳定 | 2180 |" in text
    # Literal real "Unnamed" / "NaN" strings are preserved, generated noise is not.
    assert "| 华南 | 980 | Unnamed |  |" in text
    assert "| 日本 | 760 | NaN |  |" in text
    assert "Unnamed:" not in text
    assert text.count("Unnamed") == 1
    assert text.count("NaN") == 1
    # Title row directly above header becomes a title line, not a table header.
    assert "第二块 Second Block\n\n| 项目 Item | 数值 Value |" in text
    assert "特殊 <&> \"' 日本語 | 42" in text
    assert "换行 line1<br>line2 | 3.5" in text
    assert "## Notes" in text
    assert "plain note \\| メモ" in text
    assert "SKIPPED_EMPTY_SHEET:Blank" in result["warnings"]
    assert result["metadata"]["converter"] == "openpyxl"
    assert result["metadata"]["sheets"] == ["销售 Sales", "Notes"]
    assert result["truncated"] is False


def test_pptx_real_conversion_quality(fixtures):
    result = _convert(fixtures["sample.pptx"], "pptx")
    text = result["text"]
    assert "<!-- Slide number: 1 -->" in text
    assert "# 演示标题 Presentation" in text
    assert "第一点：本地文档转换 Local only" in text
    assert "Second bullet: CJK 日本語の箇条書き" in text
    assert "特殊字符 <&> \"' | pipe \\ slash" in text
    assert "### Notes:" in text
    assert "演讲者备注 Speaker note 中文" in text
    assert "<!-- Slide number: 2 -->" in text
    assert "# 数据表 Data Table" in text
    assert "| 地区 Region | 销售额 Sales |" in text
    assert "| --- | --- |" in text
    assert "| 华东 East | 1200 |" in text
    assert "| 日本 Japan | 日本語 760 |" in text
    assert result["metadata"]["converter"] == "markitdown-0.1.10"


def test_truncation_contract(fixtures):
    result = _convert(fixtures["large.docx"], "docx", maxChars=137)
    assert result["truncated"] is True
    assert result["chars"] == 137
    assert len(result["text"]) == 137
    assert result["metadata"]["maxChars"] == 137
    assert result["metadata"]["originalChars"] > 137
    assert result["metadata"]["returnedChars"] == 137
    assert "OUTPUT_TRUNCATED" in result["warnings"]

    one_char = _convert(fixtures["large.docx"], "docx", maxChars=1)
    assert one_char["chars"] == 1
    assert one_char["truncated"] is True

    not_truncated = _convert(fixtures["sample.pdf"], "pdf", maxChars=200000)
    assert not_truncated["truncated"] is False
    assert not_truncated["chars"] == len(not_truncated["text"])


def test_consecutive_conversions_are_stable(fixtures):
    first_pdf = _convert(fixtures["sample.pdf"], "pdf", maxChars=200000)
    first_docx = _convert(fixtures["sample.docx"], "docx", maxChars=200000)
    first_xlsx = _convert(fixtures["sample.xlsx"], "xlsx", maxChars=200000)
    second_pdf = _convert(fixtures["sample.pdf"], "pdf", maxChars=200000)
    second_docx = _convert(fixtures["sample.docx"], "docx", maxChars=200000)
    second_xlsx = _convert(fixtures["sample.xlsx"], "xlsx", maxChars=200000)
    assert first_pdf["text"] == second_pdf["text"]
    assert first_docx["text"] == second_docx["text"]
    assert first_xlsx["text"] == second_xlsx["text"]


def test_blank_and_no_text_layer_errors(fixtures):
    blank_pdf = _error(fixtures["blank.pdf"], "pdf")
    assert blank_pdf.code == "EMPTY_CONTENT"

    scanned = _error(fixtures["scanned.pdf"], "pdf")
    assert scanned.code == "NO_TEXT_LAYER"
    assert "OCR" in scanned.message

    blank_docx = _error(fixtures["blank.docx"], "docx")
    assert blank_docx.code == "EMPTY_CONTENT"

    blank_pptx = _error(fixtures["blank.pptx"], "pptx")
    assert blank_pptx.code == "EMPTY_CONTENT"

    empty_pdf = _error(fixtures["empty.pdf"], "pdf")
    assert empty_pdf.code == "EMPTY_CONTENT"


def test_corrupt_documents_are_not_silent_success(fixtures):
    for name, fmt in (
        ("corrupt.pdf", "pdf"),
        ("corrupt.docx", "docx"),
        ("corrupt.xlsx", "xlsx"),
        ("corrupt.pptx", "pptx"),
        ("bad_xml.docx", "docx"),
        ("bad_xml.xlsx", "xlsx"),
        ("bad_xml.pptx", "pptx"),
    ):
        error = _error(fixtures[name], fmt)
        assert error.code == "FILE_CORRUPT", (name, error.code, error.message)
        assert error.details["format"] == fmt


def test_extension_and_content_mismatch(fixtures):
    for name, fmt in (
        ("pdf_as_docx.docx", "docx"),
        ("docx_as_pdf.pdf", "pdf"),
        ("xlsx_as_docx.docx", "docx"),
        ("text_as_pdf.pdf", "pdf"),
        ("text_as_xlsx.xlsx", "xlsx"),
    ):
        error = _error(fixtures[name], fmt)
        assert error.code == "EXTENSION_MISMATCH", (name, error.code, error.message)

    # Same extension but random binary garbage without a valid signature.
    random_pdf = fixtures["plain.bin"].parent / "random.pdf"
    random_pdf.write_bytes(fixtures["plain.bin"].read_bytes())
    error = _error(random_pdf, "pdf")
    assert error.code == "FILE_CORRUPT"
    random_docx = fixtures["plain.bin"].parent / "random.docx"
    random_docx.write_bytes(fixtures["plain.bin"].read_bytes())
    error = _error(random_docx, "docx")
    assert error.code == "FILE_CORRUPT"


def test_encrypted_and_legacy_documents(fixtures):
    encrypted_pdf = _error(fixtures["encrypted.pdf"], "pdf")
    assert encrypted_pdf.code == "UNSUPPORTED_FORMAT"
    assert encrypted_pdf.details["reason"] == "encrypted"

    encrypted_docx = _error(fixtures["encrypted.docx"], "docx")
    assert encrypted_docx.code == "UNSUPPORTED_FORMAT"

    legacy = _error(fixtures["legacy.docx"], "docx")
    assert legacy.code == "EXTENSION_MISMATCH"


def test_output_limit_safety_ceiling(fixtures, monkeypatch):
    import amadeus_document_worker.converter as converter

    monkeypatch.setattr(converter, "MAX_RAW_CHARS", 20)
    error = _error(fixtures["sample.pdf"], "pdf")
    assert error.code == "OUTPUT_LIMIT"


def test_internal_payload_bin_uses_fileName_extension(fixtures, tmp_path):
    # Node passes the original safe metadata filename; generic storage name is allowed
    # for every format, and conversion dispatches by format (not inputPath suffix).
    for fmt, expected_text in (
        ("pdf", "Quarterly Report 2026 季度报告"),
        ("docx", "项目报告 Project Report"),
        ("xlsx", "销售报告 Sales Report"),
        ("pptx", "演示标题 Presentation"),
    ):
        payload = tmp_path / f"payload-{fmt}.bin"
        payload.write_bytes(fixtures[f"sample.{fmt}"].read_bytes())
        result = _convert(payload, fmt, fileName=f"sample.{fmt}")
        assert result["format"] == fmt
        assert expected_text in result["text"]
        assert result["truncated"] is False
        assert result["metadata"]["fileName"] == f"sample.{fmt}"

    payload_pdf = tmp_path / "payload.pdf.bin"
    payload_pdf.write_bytes(fixtures["sample.pdf"].read_bytes())
    result_pdf = _convert(payload_pdf, "pdf", fileName="sample.pdf")
    assert "季度报告" in result_pdf["text"]

    # Without fileName the legacy inputPath extension rule still applies.
    missing_name = _error(payload_pdf, "pdf")
    assert missing_name.code == "EXTENSION_MISMATCH"
    assert missing_name.details["extensionSource"] == "inputPath"

    # A supplied fileName whose extension disagrees with format is still rejected.
    wrong_name = _error(payload_pdf, "pdf", fileName="sample.docx")
    assert wrong_name.code == "EXTENSION_MISMATCH"
    assert wrong_name.details["extensionSource"] == "fileName"

    no_extension = _error(payload_pdf, "pdf", fileName="sample")
    assert no_extension.code == "EXTENSION_MISMATCH"


def test_payload_bin_still_enforces_content_signature_and_container(fixtures, tmp_path):
    # fileName matches pdf, but stored content is actually DOCX/ZIP -> magic check rejects it.
    pdf_request_docx_content = tmp_path / "docx-payload.bin"
    pdf_request_docx_content.write_bytes(fixtures["sample.docx"].read_bytes())
    error = _error(pdf_request_docx_content, "pdf", fileName="sample.pdf")
    assert error.code == "EXTENSION_MISMATCH"
    assert "not PDF" in error.message

    # PDF bytes stored as payload.bin with DOCX fileName requested as docx -> OOXML header check rejects it.
    docx_request_pdf_content = tmp_path / "pdf-payload.bin"
    docx_request_pdf_content.write_bytes(fixtures["sample.pdf"].read_bytes())
    error = _error(docx_request_pdf_content, "docx", fileName="sample.docx")
    assert error.code == "EXTENSION_MISMATCH"

    # OOXML subtype mismatch is still caught even with matching fileName/format.
    xlsx_payload = tmp_path / "xlsx-payload.bin"
    xlsx_payload.write_bytes(fixtures["sample.xlsx"].read_bytes())
    error = _error(xlsx_payload, "docx", fileName="sample.docx")
    assert error.code == "EXTENSION_MISMATCH"
    assert error.details["detected"] == "xlsx"

    # Corrupt PDF content with valid fileName/format remains FILE_CORRUPT.
    corrupt_payload = tmp_path / "corrupt-payload.bin"
    corrupt_payload.write_bytes(fixtures["corrupt.pdf"].read_bytes())
    error = _error(corrupt_payload, "pdf", fileName="sample.pdf")
    assert error.code == "FILE_CORRUPT"

    # Path/URL/symlink restrictions remain enforced with a valid fileName.
    with pytest.raises(WorkerError) as excinfo:
        convert_request({"inputPath": "payload.bin", "format": "pdf", "fileName": "sample.pdf"})
    assert excinfo.value.code == "INVALID_INPUT"
