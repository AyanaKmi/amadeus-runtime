from __future__ import annotations

import builtins
import os
import subprocess
import sys
from pathlib import Path

import pytest

import amadeus_document_worker.capabilities as capabilities
import amadeus_document_worker.converter as converter
import amadeus_document_worker.validation as validation
from amadeus_document_worker.constants import MAX_INPUT_BYTES, PROTOCOL
from amadeus_document_worker.converter import convert_request
from amadeus_document_worker.errors import WorkerError
from amadeus_document_worker.validation import validate_convert_params


def _params(path: Path | str, fmt: str = "pdf", **extra):
    payload = {"inputPath": str(path), "format": fmt}
    payload.update(extra)
    return payload


def test_capabilities_shape_and_dependencies():
    caps = capabilities.get_capabilities()
    assert caps["protocol"] == PROTOCOL
    assert set(caps["formats"]) == {"pdf", "docx", "xlsx", "pptx"}
    for fmt in ("pdf", "docx", "xlsx", "pptx"):
        entry = caps["formats"][fmt]
        assert entry["available"] is True
        assert entry["missing"] == []
        assert entry["dependencies"]
        for status in entry["dependencies"].values():
            assert status["installed"] is True
            assert isinstance(status["version"], str)
    assert caps["formats"]["pdf"]["dependencies"]["markitdown"]["version"] == "0.1.10"
    assert caps["formats"]["xlsx"]["dependencies"].keys() == {"openpyxl"}
    assert caps["limits"]["maxInputBytes"] == MAX_INPUT_BYTES
    assert caps["limits"]["defaultMaxChars"] == 20000
    assert caps["limits"]["maxMaxChars"] == 200000
    assert caps["features"] == {
        "ocr": False,
        "network": False,
        "macroExecution": False,
        "formulaEvaluation": False,
        "followSymbolicLinks": False,
    }


def test_health_and_capabilities_do_not_import_markitdown():
    script = """
import io, json, sys
from amadeus_document_worker.worker import run_worker
inp = io.BytesIO(b'{"id":"h","method":"health"}\\n{"id":"c","method":"capabilities"}\\n{"id":"s","method":"shutdown"}\\n')
out = io.BytesIO()
err = io.BytesIO()
code = run_worker(inp, out, err)
assert code == 0, code
assert 'markitdown' not in sys.modules, 'markitdown imported by ready/health/capabilities'
lines = [json.loads(line) for line in out.getvalue().decode('utf-8').splitlines()]
assert [line.get('event') or line.get('id') for line in lines] == ['ready', 'h', 'c', 's']
assert lines[1]['ok'] and lines[1]['result']['status'] == 'ready'
assert lines[1]['result']['formats'] == {'pdf': True, 'docx': True, 'xlsx': True, 'pptx': True}
assert lines[2]['ok'] and lines[2]['result']['protocol'] == 'amadeus-document-worker-1'
assert lines[3]['ok'] and lines[3]['result']['shuttingDown'] is True
print('OK')
"""
    proc = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
    )
    assert proc.returncode == 0, (proc.stdout, proc.stderr)
    assert "OK" in proc.stdout


@pytest.mark.parametrize(
    "payload, code",
    [
        ("not-a-dict", "INVALID_INPUT"),
        ({"format": "pdf"}, "INVALID_INPUT"),
        ({"inputPath": "", "format": "pdf"}, "INVALID_INPUT"),
        ({"inputPath": "relative/path.pdf", "format": "pdf"}, "INVALID_INPUT"),
        ({"inputPath": "http://example.invalid/a.pdf", "format": "pdf"}, "INVALID_INPUT"),
        ({"inputPath": "file:///tmp/a.pdf", "format": "pdf"}, "INVALID_INPUT"),
        ({"inputPath": "data:text/plain;base64,LocalChannel==", "format": "pdf"}, "INVALID_INPUT"),
        ({"inputPath": "C:\\tmp\\a\x00.pdf", "format": "pdf"}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": None}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": ""}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "txt"}, "UNSUPPORTED_FORMAT"),
        ({"inputPath": "/tmp/a.pdf", "format": "PDF"}, "UNSUPPORTED_FORMAT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "maxChars": 0}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "maxChars": 200001}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "maxChars": True}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "maxChars": "100"}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "maxChars": 1.5}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "fileName": ""}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "fileName": 3}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "fileName": "a\x00.pdf"}, "INVALID_INPUT"),
        ({"inputPath": "/tmp/a.pdf", "format": "pdf", "unknown": 1}, "INVALID_INPUT"),
    ],
)
def test_convert_parameter_validation(payload, code):
    with pytest.raises(WorkerError) as excinfo:
        validate_convert_params(payload)
    assert excinfo.value.code == code


def test_convert_parameter_defaults_and_filename_metadata():
    absolute = os.path.abspath("report.pdf")
    request = validate_convert_params({"inputPath": absolute, "format": "pdf"})
    assert request.max_chars == 20000
    assert request.file_name is None

    boundary_low = validate_convert_params(
        {"inputPath": absolute, "format": "pdf", "maxChars": 1, "fileName": "C:\\tmp\\report.pdf"}
    )
    assert boundary_low.max_chars == 1
    assert boundary_low.file_name == "report.pdf"

    boundary_high = validate_convert_params(
        {"inputPath": absolute, "format": "pdf", "maxChars": 200000}
    )
    assert boundary_high.max_chars == 200000


@pytest.mark.skipif(os.name != "nt", reason="UNC path rule is Windows-specific")
def test_unc_network_path_rejected():
    with pytest.raises(WorkerError) as excinfo:
        validate_convert_params({"inputPath": r"\\server\share\a.pdf", "format": "pdf"})
    assert excinfo.value.code == "INVALID_INPUT"


def test_path_errors(fixtures_dir, tmp_path):
    missing = fixtures_dir / "does-not-exist.pdf"
    with pytest.raises(WorkerError) as excinfo:
        convert_request(_params(missing, "pdf"))
    assert excinfo.value.code == "INVALID_INPUT"

    directory = tmp_path / "directory.pdf"
    directory.mkdir()
    with pytest.raises(WorkerError) as excinfo:
        convert_request(_params(directory, "pdf"))
    assert excinfo.value.code == "INVALID_INPUT"

    with pytest.raises(WorkerError) as excinfo:
        convert_request(_params(fixtures_dir / "sample.pdf", "docx"))
    assert excinfo.value.code == "EXTENSION_MISMATCH"


def test_permission_error_maps_to_unavailable(fixtures, monkeypatch):
    def deny_open(*args, **kwargs):
        raise PermissionError(13, "access denied")

    monkeypatch.setattr(validation.os, "open", deny_open)
    with pytest.raises(WorkerError) as excinfo:
        convert_request(_params(fixtures["sample.pdf"], "pdf"))
    assert excinfo.value.code == "UNAVAILABLE"


def test_symlink_is_rejected(fixtures_dir, tmp_path):
    link = tmp_path / "link.pdf"
    try:
        os.symlink(fixtures_dir / "sample.pdf", link)
    except (OSError, NotImplementedError) as exc:
        pytest.skip(f"symlink creation is not permitted in this environment: {exc}")
    with pytest.raises(WorkerError) as excinfo:
        convert_request(_params(link, "pdf"))
    assert excinfo.value.code in ("INVALID_INPUT", "UNAVAILABLE")
    assert "symbolic link" in excinfo.value.message.lower() or "reparse" in excinfo.value.message.lower()


def test_file_too_large_rejected(tmp_path):
    oversized = tmp_path / "oversized.pdf"
    with open(oversized, "wb") as handle:
        handle.write(b"%PDF-1.4\n")
    os.truncate(oversized, MAX_INPUT_BYTES + 1)
    with pytest.raises(WorkerError) as excinfo:
        convert_request(_params(oversized, "pdf"))
    assert excinfo.value.code == "TOO_LARGE"
    assert excinfo.value.details["limit"] == MAX_INPUT_BYTES


def test_missing_dependencies_reported_by_capabilities_and_convert(fixtures, monkeypatch):
    original = capabilities.module_available

    def fake_available(module_name: str) -> bool:
        if module_name == "markitdown":
            return False
        return original(module_name)

    monkeypatch.setattr(capabilities, "module_available", fake_available)
    caps = capabilities.get_capabilities()
    assert caps["formats"]["pdf"]["available"] is False
    assert "markitdown" in caps["formats"]["pdf"]["missing"]
    assert caps["formats"]["docx"]["available"] is False
    assert caps["formats"]["pptx"]["available"] is False
    assert caps["formats"]["xlsx"]["available"] is True

    for fmt in ("pdf", "docx", "pptx"):
        with pytest.raises(WorkerError) as excinfo:
            convert_request(_params(fixtures[f"sample.{fmt}"], fmt))
        assert excinfo.value.code == "DEPENDENCY_MISSING"
        assert excinfo.value.details["format"] == fmt
        assert "markitdown" in excinfo.value.details["missing"]

    monkeypatch.setattr(capabilities, "module_available", lambda name: name != "openpyxl")
    caps_xlsx = capabilities.get_capabilities()
    assert caps_xlsx["formats"]["xlsx"]["available"] is False
    assert caps_xlsx["formats"]["xlsx"]["missing"] == ["openpyxl"]
    with pytest.raises(WorkerError) as excinfo:
        convert_request(_params(fixtures["sample.xlsx"], "xlsx"))
    assert excinfo.value.code == "DEPENDENCY_MISSING"
    assert excinfo.value.details["missing"] == ["openpyxl"]


def test_markitdown_import_failure_maps_to_dependency_missing(monkeypatch):
    original_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "markitdown":
            raise ModuleNotFoundError("No module named 'markitdown'", name="markitdown")
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(converter, "_MARKITDOWN", None)
    monkeypatch.setattr(builtins, "__import__", fake_import)
    with pytest.raises(WorkerError) as excinfo:
        converter._get_markitdown()
    assert excinfo.value.code == "DEPENDENCY_MISSING"
    assert "markitdown" in excinfo.value.details["missing"]


@pytest.mark.parametrize(
    "attribute, value",
    [
        ("MAX_ZIP_ENTRIES", 1),
        ("MAX_ZIP_ENTRY_BYTES", 10),
        ("MAX_ZIP_UNCOMPRESSED_BYTES", 10),
    ],
)
def test_ooxml_archive_limits(fixtures, monkeypatch, attribute, value):
    monkeypatch.setattr(validation, attribute, value)
    with pytest.raises(WorkerError) as excinfo:
        convert_request(_params(fixtures["sample.docx"], "docx"))
    assert excinfo.value.code == "TOO_LARGE"


def test_text_quality_guard_rejects_garbled_extraction():
    converter._assert_text_quality("正常文本 English 日本語 😀", "pdf")
    for bad in ("text\x00more", "text\x01more", "a\ufffd\ufffd\ufffd", "\ue000\ue001\ue002\ue003"):
        with pytest.raises(WorkerError) as excinfo:
            converter._assert_text_quality(bad, "pdf")
        assert excinfo.value.code == "FILE_CORRUPT"


def test_markdown_table_postprocess_fixes_empty_header_and_pipes():
    raw = "\n".join(
        [
            "before",
            "|  |  |",
            "| --- | --- |",
            "| A | B |",
            "| 1 | x | y |",
            "after",
        ]
    )
    fixed = converter._postprocess_markdown_tables(raw)
    assert "| A | B |" in fixed
    assert "| --- | --- |" in fixed
    assert "| 1 | x \\| y |" in fixed
    assert "|  |  |" not in fixed
    assert fixed.startswith("before") and fixed.endswith("after")
