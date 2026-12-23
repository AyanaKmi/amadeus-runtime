from __future__ import annotations

import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from amadeus_document_worker.errors import WorkerError
from amadeus_document_worker.worker import run_worker

PROJECT_ROOT = Path(__file__).resolve().parents[1]


class WorkerProcess:
    def __init__(self) -> None:
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "amadeus_document_worker", "worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=str(PROJECT_ROOT),
            env={**os.environ, "PYTHONUTF8": "1"},
        )

    def send_raw(self, data: bytes) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def send(self, payload: dict) -> None:
        self.send_raw((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))

    def read_json(self) -> dict:
        assert self.proc.stdout is not None
        line = self.proc.stdout.readline()
        if not line:
            stderr = self.proc.stderr.read().decode("utf-8", errors="replace") if self.proc.stderr else ""
            raise AssertionError(f"worker closed stdout unexpectedly; stderr={stderr!r}")
        return json.loads(line.decode("utf-8"))

    def request(self, req_id, method: str, params: dict | None = None) -> dict:
        payload = {"id": req_id, "method": method}
        if params is not None:
            payload["params"] = params
        self.send(payload)
        return self.read_json()

    def close_stdin(self) -> None:
        assert self.proc.stdin is not None
        try:
            self.proc.stdin.close()
        except OSError:
            pass

    def finish(self, timeout: float = 20.0) -> tuple[int, bytes, bytes]:
        stdout_rest = b""
        stderr_data = b""
        if self.proc.stdout is not None:
            stdout_rest = self.proc.stdout.read()
        if self.proc.stderr is not None:
            stderr_data = self.proc.stderr.read()
        code = self.proc.wait(timeout=timeout)
        return code, stdout_rest, stderr_data

    def __enter__(self) -> "WorkerProcess":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if self.proc.poll() is None:
            try:
                self.proc.kill()
            except OSError:
                pass
            try:
                self.proc.wait(timeout=5)
            except Exception:
                pass
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass


def test_worker_ready_health_capabilities_shutdown():
    with WorkerProcess() as worker:
        ready = worker.read_json()
        assert ready["event"] == "ready"
        assert ready["protocol"] == "amadeus-document-worker-1"
        assert isinstance(ready["pid"], int) and ready["pid"] > 0
        worker_pid = ready["pid"]
        caps = ready["capabilities"]
        assert set(caps["formats"]) == {"pdf", "docx", "xlsx", "pptx"}
        for fmt in caps["formats"]:
            assert caps["formats"][fmt]["available"] is True

        health = worker.request("h-1", "health")
        assert health["id"] == "h-1"
        assert health["ok"] is True
        assert health["result"]["status"] == "ready"
        assert health["result"]["protocol"] == "amadeus-document-worker-1"
        assert health["result"]["pid"] == worker_pid
        assert health["result"]["formats"] == {"pdf": True, "docx": True, "xlsx": True, "pptx": True}
        assert isinstance(health["result"]["uptimeMs"], (int, float))

        capabilities = worker.request(2, "capabilities")
        assert capabilities["id"] == 2
        assert capabilities["ok"] is True
        assert capabilities["result"] == caps

        shutdown = worker.request("bye", "shutdown")
        assert shutdown == {"id": "bye", "ok": True, "result": {"shuttingDown": True}}
        code, stdout_rest, stderr = worker.finish()
        assert code == 0
        assert stdout_rest == b""
        assert b"amadeus-document-worker" in stderr


def test_worker_sequential_conversions_and_errors_recover(fixtures):
    with WorkerProcess() as worker:
        worker.read_json()

        pdf = worker.request(
            "pdf",
            "convert",
            {"inputPath": str(fixtures["sample.pdf"]), "format": "pdf", "maxChars": 5000},
        )
        assert pdf["id"] == "pdf" and pdf["ok"] is True
        assert pdf["result"]["format"] == "pdf"
        assert "季度报告" in pdf["result"]["text"]
        assert pdf["result"]["truncated"] is False

        xlsx = worker.request(
            "xlsx",
            "convert",
            {"inputPath": str(fixtures["sample.xlsx"]), "format": "xlsx", "maxChars": 5000},
        )
        assert xlsx["ok"] is True
        assert "Unnamed" in xlsx["result"]["text"] and "NaN" in xlsx["result"]["text"]
        assert "Unnamed:" not in xlsx["result"]["text"]

        # Malformed JSON line -> INVALID_JSON with id null; worker keeps serving.
        worker.send_raw(b"{this is not json\n")
        bad_json = worker.read_json()
        assert bad_json["id"] is None
        assert bad_json["ok"] is False
        assert bad_json["error"]["code"] == "INVALID_JSON"

        # Invalid UTF-8 line -> INVALID_JSON with id null; worker keeps serving.
        worker.send_raw(b"\xff\xfe\n")
        bad_utf8 = worker.read_json()
        assert bad_utf8["id"] is None
        assert bad_utf8["error"]["code"] == "INVALID_JSON"

        worker.send_raw(b"[1,2,3]\n")
        non_object = worker.read_json()
        assert non_object["id"] is None
        assert non_object["error"]["code"] == "INVALID_REQUEST"

        worker.send({"method": "health"})
        no_id = worker.read_json()
        assert no_id["id"] is None
        assert no_id["error"]["code"] == "INVALID_REQUEST"

        worker.send({"id": True, "method": "health"})
        bad_id = worker.read_json()
        assert bad_id["error"]["code"] == "INVALID_REQUEST"

        unknown = worker.request("u-1", "not_a_method")
        assert unknown["id"] == "u-1"
        assert unknown["ok"] is False
        assert unknown["error"]["code"] == "UNKNOWN_METHOD"

        bad_params = worker.request("bad-params", "convert", ["not", "an", "object"])  # type: ignore[arg-type]
        assert bad_params["error"]["code"] == "INVALID_REQUEST"

        bad_input = worker.request("bad-input", "convert", {"inputPath": "relative.pdf", "format": "pdf"})
        assert bad_input["error"]["code"] == "INVALID_INPUT"

        bad_max = worker.request(
            "bad-max",
            "convert",
            {"inputPath": str(fixtures["sample.pdf"]), "format": "pdf", "maxChars": 0},
        )
        assert bad_max["error"]["code"] == "INVALID_INPUT"

        corrupt = worker.request(
            "corrupt",
            "convert",
            {"inputPath": str(fixtures["corrupt.pdf"]), "format": "pdf"},
        )
        assert corrupt["ok"] is False
        assert corrupt["error"]["code"] == "FILE_CORRUPT"

        # Streaming stdout stayed pure JSON; worker still converts after errors.
        pptx = worker.request(
            "pptx",
            "convert",
            {
                "inputPath": str(fixtures["sample.pptx"]),
                "format": "pptx",
                "maxChars": 100,
                "fileName": "deck.pptx",
            },
        )
        assert pptx["ok"] is True
        assert pptx["result"]["truncated"] is True
        assert pptx["result"]["chars"] == 100
        assert pptx["result"]["metadata"]["fileName"] == "deck.pptx"
        assert "OUTPUT_TRUNCATED" in pptx["result"]["warnings"]

        shutdown = worker.request("end", "shutdown")
        assert shutdown["ok"] is True
        code, stdout_rest, stderr = worker.finish()
        assert code == 0
        assert stdout_rest == b""
        assert b"request error" in stderr


def test_worker_accepts_payload_bin_with_fileName(fixtures, tmp_path):
    payload = tmp_path / "payload.bin"
    payload.write_bytes(fixtures["sample.pdf"].read_bytes())
    with WorkerProcess() as worker:
        worker.read_json()
        converted = worker.request(
            "payload-ok",
            "convert",
            {
                "inputPath": str(payload),
                "format": "pdf",
                "fileName": "sample.pdf",
                "maxChars": 5000,
            },
        )
        assert converted["ok"] is True
        assert "Quarterly Report 2026 季度报告" in converted["result"]["text"]
        assert converted["result"]["metadata"]["fileName"] == "sample.pdf"

        rejected = worker.request(
            "payload-no-name",
            "convert",
            {"inputPath": str(payload), "format": "pdf", "maxChars": 5000},
        )
        assert rejected["ok"] is False
        assert rejected["error"]["code"] == "EXTENSION_MISMATCH"

        worker.request("bye", "shutdown")
        code, stdout_rest, _stderr = worker.finish()
        assert code == 0
        assert stdout_rest == b""


def test_worker_eof_exits_cleanly():
    with WorkerProcess() as worker:
        ready = worker.read_json()
        assert ready["event"] == "ready"
        health = worker.request(1, "health")
        assert health["ok"] is True
        worker.close_stdin()
        code, stdout_rest, _stderr = worker.finish()
        assert code == 0
        assert stdout_rest == b""


def test_startup_failure_event_in_process():
    def explode():
        raise RuntimeError("capability probe exploded")

    output = io.BytesIO()
    errors = io.BytesIO()
    code = run_worker(io.BytesIO(b""), output, errors, capabilities_provider=explode)
    assert code == 1
    lines = [json.loads(line) for line in output.getvalue().decode("utf-8").splitlines()]
    assert len(lines) == 1
    event = lines[0]
    assert event["event"] == "error"
    assert event["protocol"] == "amadeus-document-worker-1"
    assert event["ok"] is False
    assert event["error"]["code"] == "INTERNAL_ERROR"
    assert "exploded" in event["error"]["message"]
    assert b"startup" in errors.getvalue().lower()


def test_startup_failure_preserves_worker_error_code_in_process():
    def unavailable():
        raise WorkerError("UNAVAILABLE", "probe unavailable")

    output = io.BytesIO()
    errors = io.BytesIO()
    code = run_worker(io.BytesIO(b""), output, errors, capabilities_provider=unavailable)
    assert code == 1
    event = json.loads(output.getvalue().decode("utf-8").splitlines()[0])
    assert event["event"] == "error"
    assert event["protocol"] == "amadeus-document-worker-1"
    assert event["ok"] is False
    assert event["error"]["code"] == "UNAVAILABLE"
    assert event["error"]["message"] == "probe unavailable"
    assert b"probe unavailable" in errors.getvalue()


def test_cli_rejects_unexpected_worker_arguments_with_error_event():
    proc = subprocess.run(
        [sys.executable, "-m", "amadeus_document_worker", "worker", "--bad-arg"],
        input=b"",
        capture_output=True,
        timeout=30,
        cwd=str(PROJECT_ROOT),
    )
    assert proc.returncode != 0
    event = json.loads(proc.stdout.decode("utf-8").splitlines()[0])
    assert event["event"] == "error"
    assert event["protocol"] == "amadeus-document-worker-1"
    assert event["ok"] is False
    assert "unexpected worker arguments" in event["error"]["message"]


def test_cli_version_and_doctor():
    version = subprocess.run(
        [sys.executable, "-m", "amadeus_document_worker", "--version"],
        capture_output=True,
        text=True,
        timeout=30,
        cwd=str(PROJECT_ROOT),
    )
    assert version.returncode == 0
    assert "amadeus-document-worker-1" in version.stdout

    doctor = subprocess.run(
        [sys.executable, "-m", "amadeus_document_worker", "doctor"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        cwd=str(PROJECT_ROOT),
    )
    assert doctor.returncode == 0
    caps = json.loads(doctor.stdout)
    assert caps["protocol"] == "amadeus-document-worker-1"
    assert caps["formats"]["pdf"]["available"] is True
