"""Worker stdio JSONL protocol tests (ta01-lab-protocol-1)."""
from __future__ import annotations

import io
import json
import subprocess
import sys
from typing import Any

import pytest

from amadeus_lab.config import ModelConfig
from amadeus_lab.inference import EmbeddingCore
from amadeus_lab.worker import build_ready_event, serve
from conftest import FakeBackend


def _serve_lines(core: EmbeddingCore, lines: list[str]) -> tuple[int, list[dict[str, Any]], str, str]:
    stdin = io.StringIO("\n".join(lines) + ("\n" if lines else ""))
    stdout = io.StringIO()
    stderr = io.StringIO()
    exit_code = serve(core, stdin=stdin, stdout=stdout, stderr=stderr)
    raw_out = stdout.getvalue()
    events = [json.loads(line) for line in raw_out.splitlines() if line.strip()]
    return exit_code, events, raw_out, stderr.getvalue()


def _request(core: EmbeddingCore, payload: dict[str, Any]) -> tuple[int, list[dict[str, Any]], str, str]:
    return _serve_lines(core, [json.dumps(payload, ensure_ascii=False)])


def test_ready_event_protocol_shape(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    exit_code, events, raw_out, stderr = _serve_lines(core, [])
    assert exit_code == 0
    assert stderr == ""
    assert len(events) == 1
    ready = events[0]
    assert ready["event"] == "ready"
    assert ready["protocol"] == "ta01-lab-protocol-1"
    assert ready["dim"] == 8
    assert ready["providers"] == ["CPUExecutionProvider"]
    assert ready["load_ms"] == pytest.approx(1.5)
    assert isinstance(ready["pid"], int)
    assert ready["model"]["id"] == "Xenova/multilingual-e5-small"
    assert ready["model"]["max_length"] == 512
    assert raw_out.endswith("\n")
    assert build_ready_event(core)["protocol"] == "ta01-lab-protocol-1"


def test_health_request(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    exit_code, events, _, stderr = _request(core, {"id": "h1", "method": "health"})
    assert exit_code == 0 and stderr == ""
    assert events[0]["event"] == "ready"
    response = events[1]
    assert response["id"] == "h1"
    assert response["ok"] is True
    assert response["status"] == "ready"
    assert response["protocol"] == "ta01-lab-protocol-1"
    assert response["dim"] == 8
    assert response["providers"] == ["CPUExecutionProvider"]
    assert response["model"]["id"] == "Xenova/multilingual-e5-small"
    assert "rssMB" in response["memory"]


def test_embed_request_and_order(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    texts = ["alpha", "beta", "gamma", "delta"]
    exit_code, events, _, _ = _request(
        core,
        {"id": "e1", "method": "embed", "texts": texts, "kind": "query", "batch_size": 2},
    )
    assert exit_code == 0
    response = events[1]
    assert response["id"] == "e1"
    assert response["ok"] is True
    assert response["dim"] == 8
    assert response["count"] == 4
    assert response["kind"] == "query"
    assert response["model"]["query_prefix"] == "query: "
    assert isinstance(response["ms"], (int, float))
    assert len(response["vectors"]) == 4
    # 6-decimal rounding
    for vector in response["vectors"]:
        assert len(vector) == 8
        for value in vector:
            assert round(value, 6) == value

    # Ordering matches single requests.
    for index, text in enumerate(texts):
        _, single_events, _, _ = _request(core, {"id": "s", "method": "embed", "texts": [text], "kind": "query"})
        assert single_events[1]["vectors"][0] == response["vectors"][index]

    # Default kind is raw (no prefix), so its vector differs from the query-prefixed one.
    _, raw_events, _, _ = _request(core, {"id": "r", "method": "embed", "texts": ["alpha"]})
    assert raw_events[1]["kind"] == "raw"
    expected_raw = [round(float(x), 6) for x in core.embed(["alpha"], kind="raw")[0]]
    assert raw_events[1]["vectors"][0] == expected_raw
    assert raw_events[1]["vectors"][0] != response["vectors"][0]
    assert core.backend.calls[-1] == ["alpha"]


def test_similarity_text_and_vector(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    _, events, _, _ = _serve_lines(
        core,
        [
            json.dumps({"id": "s1", "method": "similarity", "a": "same", "b": "same", "kind": "raw"}),
            json.dumps({"id": "s2", "method": "similarity", "aVector": [1, 0], "bVector": [0, 1]}),
            json.dumps({"id": "s3", "method": "similarity", "a": "x", "b": "x", "kind": "passage"}),
        ],
    )
    text_resp, vector_resp, passage_resp = events[1], events[2], events[3]
    assert text_resp["id"] == "s1" and text_resp["ok"] is True
    assert text_resp["similarity"] == pytest.approx(1.0, abs=1e-6)
    assert text_resp["mode"] == "text"
    assert vector_resp["id"] == "s2" and vector_resp["mode"] == "vector"
    assert vector_resp["similarity"] == pytest.approx(0.0)
    assert passage_resp["similarity"] == pytest.approx(1.0, abs=1e-6)
    assert core.backend.calls[-1] == ["passage: x", "passage: x"]


def test_request_id_correlation(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    lines = [
        json.dumps({"id": "req-a", "method": "health"}),
        json.dumps({"id": 42, "method": "embed", "texts": ["hello"]}),
        json.dumps({"id": "req-c", "method": "similarity", "a": "a", "b": "b"}),
    ]
    _, events, _, _ = _serve_lines(core, lines)
    ids = [event["id"] for event in events[1:]]
    assert ids == ["req-a", 42, "req-c"]
    assert all(event["ok"] for event in events[1:])


def test_invalid_json_and_non_object_keep_serving(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    lines = [
        "{not valid json",
        "[1, 2, 3]",
        "",
        json.dumps({"id": "ok-1", "method": "health"}),
    ]
    exit_code, events, raw_out, stderr = _serve_lines(core, lines)
    assert exit_code == 0
    assert [e.get("id") for e in events] == [None, None, None, "ok-1"]
    ready, bad_json, non_object, health = events[0], events[1], events[2], events[3]
    assert ready["event"] == "ready"
    assert bad_json == {
        "id": None,
        "ok": False,
        "error": {"code": "INVALID_JSON", "message": bad_json["error"]["message"]},
    }
    assert non_object["id"] is None and non_object["ok"] is False
    assert non_object["error"]["code"] == "INVALID_INPUT"
    assert health["id"] == "ok-1" and health["ok"] is True
    assert "request error" in stderr
    # stdout contains only JSON protocol lines.
    for line in raw_out.splitlines():
        json.loads(line)


def test_unknown_method_and_missing_method(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    _, events, _, _ = _serve_lines(
        core,
        [
            json.dumps({"id": "u1", "method": "do-magic"}),
            json.dumps({"id": "u2"}),
            json.dumps({"id": "u3", "method": "health"}),
        ],
    )
    unknown, missing_method, health = events[1], events[2], events[3]
    assert unknown["id"] == "u1" and unknown["ok"] is False
    assert unknown["error"]["code"] == "UNKNOWN_METHOD"
    assert missing_method["id"] == "u2" and missing_method["error"]["code"] == "INVALID_INPUT"
    assert health["id"] == "u3" and health["ok"] is True


@pytest.mark.parametrize(
    ("payload", "expected_code"),
    [
        ({"id": "x", "method": "embed"}, "INVALID_INPUT"),
        ({"id": "x", "method": "embed", "texts": "hi"}, "INVALID_INPUT"),
        ({"id": "x", "method": "embed", "texts": []}, "EMPTY_INPUT"),
        ({"id": "x", "method": "embed", "texts": [""]}, "EMPTY_INPUT"),
        ({"id": "x", "method": "embed", "texts": ["ok", 5]}, "INVALID_INPUT"),
        ({"id": "x", "method": "embed", "texts": ["x" * 20001]}, "TEXT_TOO_LONG"),
        ({"id": "x", "method": "embed", "texts": ["ok"], "kind": "bogus"}, "INVALID_INPUT"),
        ({"id": "x", "method": "embed", "texts": ["ok"], "batch_size": 0}, "INVALID_INPUT"),
        ({"id": "x", "method": "embed", "texts": ["ok"], "batch_size": "many"}, "INVALID_INPUT"),
        ({"id": "x", "method": "similarity"}, "INVALID_INPUT"),
        ({"id": "x", "method": "similarity", "a": "only"}, "INVALID_INPUT"),
        ({"id": "x", "method": "similarity", "a": "x", "b": "y", "aVector": [1], "bVector": [1]}, "INVALID_INPUT"),
        ({"id": "x", "method": "similarity", "aVector": [1, 0], "bVector": [1, 0, 0]}, "DIMENSION_MISMATCH"),
        ({"id": "x", "method": "similarity", "aVector": [0, 0], "bVector": [1, 0]}, "ZERO_VECTOR"),
        ({"id": "x", "method": "similarity", "a": "", "b": "y"}, "EMPTY_INPUT"),
    ],
)
def test_invalid_params_errors_and_recovery(
    fake_core: tuple[EmbeddingCore, ModelConfig], payload: dict[str, Any], expected_code: str
):
    core, _ = fake_core
    lines = [json.dumps(payload), json.dumps({"id": "after", "method": "health"})]
    exit_code, events, _, _ = _serve_lines(core, lines)
    assert exit_code == 0
    error_response = events[1]
    assert error_response["id"] == "x"
    assert error_response["ok"] is False
    assert error_response["error"]["code"] == expected_code
    assert isinstance(error_response["error"]["message"], str) and error_response["error"]["message"]
    # Worker kept serving.
    assert events[2]["id"] == "after" and events[2]["ok"] is True


def test_shutdown_response_then_exit(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    lines = [
        json.dumps({"id": "s0", "method": "health"}),
        json.dumps({"id": "s1", "method": "shutdown"}),
        json.dumps({"id": "s2", "method": "health"}),
    ]
    exit_code, events, _, _ = _serve_lines(core, lines)
    assert exit_code == 0
    assert len(events) == 3  # ready + health + shutdown; nothing after shutdown
    assert events[2] == {"id": "s1", "ok": True, "shutting_down": True}
    assert all(e.get("id") != "s2" for e in events)


def test_eof_returns_zero(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    exit_code, events, _, _ = _serve_lines(core, [])
    assert exit_code == 0
    assert len(events) == 1 and events[0]["event"] == "ready"


_SUBPROCESS_SCRIPT = r"""
import sys
import numpy as np
from amadeus_lab.config import resolve_model_config
from amadeus_lab.inference import EmbeddingCore
from amadeus_lab.worker import serve

class Backend:
    dim = 4
    providers = ["CPUExecutionProvider"]
    load_ms = 2.0
    def encode(self, texts):
        return np.ones((len(texts), 4), dtype=np.float32)

config = resolve_model_config(model_path="m.onnx", tokenizer_path="t.json", env={})
core = EmbeddingCore.from_backend(config, Backend())
raise SystemExit(serve(core))
"""


def test_worker_subprocess_utf8_stdout_only_protocol():
    requests = [
        json.dumps({"id": "1", "method": "embed", "texts": ["你好，世界"], "kind": "raw"}, ensure_ascii=False),
        "{broken json",
        json.dumps({"id": "2", "method": "health"}),
        json.dumps({"id": "3", "method": "shutdown"}),
    ]
    proc = subprocess.run(
        [sys.executable, "-c", _SUBPROCESS_SCRIPT],
        input="\n".join(requests) + "\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    assert proc.returncode == 0
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    parsed = [json.loads(line) for line in lines]
    assert parsed[0]["event"] == "ready"
    assert parsed[0]["protocol"] == "ta01-lab-protocol-1"
    assert parsed[1]["id"] == "1" and parsed[1]["ok"] is True and parsed[1]["count"] == 1
    assert parsed[2]["id"] is None and parsed[2]["error"]["code"] == "INVALID_JSON"
    assert parsed[3]["id"] == "2" and parsed[3]["ok"] is True
    assert parsed[4]["id"] == "3" and parsed[4]["shutting_down"] is True
    assert "request error" in proc.stderr
    # No log output leaked to stdout.
    assert len(lines) == 5


def test_worker_subprocess_missing_model_exit_1(tmp_path):
    proc = subprocess.run(
        [sys.executable, "-m", "amadeus_lab", "worker", "--model-dir", str(tmp_path / "absent")],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    assert proc.returncode == 1
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    assert len(lines) == 1
    event = json.loads(lines[0])
    assert event["event"] == "error"
    assert event["protocol"] == "ta01-lab-protocol-1"
    assert event["error"]["code"] == "MODEL_NOT_FOUND"
    assert "MODEL_NOT_FOUND" in proc.stderr
