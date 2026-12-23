"""CLI tests: argument validation, JSON output, exit codes, mock inference."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable

import pytest

from amadeus_lab import __version__
from amadeus_lab.cli import main
from amadeus_lab.config import ModelConfig
from amadeus_lab.inference import EmbeddingCore
from conftest import FakeBackend


def _fake_factory(backends: list[FakeBackend] | None = None) -> Callable[[ModelConfig], EmbeddingCore]:
    created: list[FakeBackend] = [] if backends is None else backends

    def factory(config: ModelConfig) -> EmbeddingCore:
        backend = FakeBackend(dim=8)
        created.append(backend)
        return EmbeddingCore.from_backend(config, backend)

    return factory


def _run(capsys: pytest.CaptureFixture[str], argv: list[str], **kwargs: Any) -> tuple[int, str, str]:
    code = main(argv, **kwargs)
    captured = capsys.readouterr()
    return code, captured.out, captured.err


# ---------------------------------------------------------------------------
# process-level parser checks
# ---------------------------------------------------------------------------
def test_module_help_and_version_subprocess():
    help_proc = subprocess.run(
        [sys.executable, "-m", "amadeus_lab", "--help"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    assert help_proc.returncode == 0
    for command in ("doctor", "embed", "similarity", "benchmark", "serve", "worker"):
        assert command in help_proc.stdout

    version_proc = subprocess.run(
        [sys.executable, "-m", "amadeus_lab", "--version"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    assert version_proc.returncode == 0
    assert __version__ in version_proc.stdout


def test_invalid_argument_exits_2_subprocess():
    proc = subprocess.run(
        [sys.executable, "-m", "amadeus_lab", "embed", "--batch-size", "not-a-number"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
    )
    assert proc.returncode == 2


def test_no_command_returns_2(capsys):
    code, out, err = _run(capsys, [])
    assert code == 2
    assert "usage:" in err
    assert out == ""


# ---------------------------------------------------------------------------
# doctor
# ---------------------------------------------------------------------------
def test_doctor_json_missing_model(tmp_path: Path, capsys):
    missing_dir = tmp_path / "does-not-exist"
    code, out, err = _run(capsys, ["doctor", "--json", "--model-dir", str(missing_dir)])
    assert code == 1
    payload = json.loads(out)
    assert payload["status"] == "model_missing"
    assert payload["protocol"] == "ta01-lab-protocol-1"
    assert payload["model"]["model_found"] is False
    assert payload["model"]["tokenizer_found"] is False
    assert len(payload["model"]["missing"]) == 2
    assert payload["capabilities"]["core_cli"] is True
    assert err == ""


def test_doctor_human_and_configured_dir(tmp_path: Path, capsys):
    model_dir = tmp_path / "multilingual-e5-small"
    (model_dir / "onnx").mkdir(parents=True)
    (model_dir / "onnx" / "model_quantized.onnx").write_bytes(b"dummy")
    (model_dir / "tokenizer.json").write_text("{}", encoding="utf-8")

    code, out, err = _run(capsys, ["doctor", "--model-dir", str(model_dir)])
    assert f"amadeus-lab {__version__} doctor" in out
    assert "model file:" in out
    assert err == ""

    # JSON form reports the resolved model metadata.
    code_json, out_json, _ = _run(capsys, ["doctor", "--json", "--model-dir", str(model_dir)])
    payload = json.loads(out_json)
    assert payload["model"]["model_found"] is True
    assert payload["model"]["tokenizer_found"] is True
    assert payload["model"]["metadata"]["precision"] == "q8"
    assert payload["model"]["metadata"]["max_length"] == 512
    if payload["capabilities"]["inference"]:
        assert payload["status"] == "ok"
        assert code_json == 0
    else:
        assert payload["status"] == "runtime_missing"
        assert code_json == 1
    assert code in (0, 1)


# ---------------------------------------------------------------------------
# embed
# ---------------------------------------------------------------------------
def test_embed_json_output_and_prefix(capsys):
    backends: list[FakeBackend] = []
    code, out, err = _run(
        capsys,
        ["embed", "--text", "hello", "--text", "世界", "--kind", "query", "--batch-size", "2"],
        core_factory=_fake_factory(backends),
    )
    assert code == 0
    assert err == ""
    payload = json.loads(out)
    assert payload["protocol"] == "ta01-lab-protocol-1"
    assert payload["count"] == 2
    assert payload["dim"] == 8
    assert payload["kind"] == "query"
    assert payload["model"]["query_prefix"] == "query: "
    assert len(payload["vectors"]) == 2
    assert all(len(row) == 8 for row in payload["vectors"])
    assert backends[0].calls == [["query: hello", "query: 世界"]]
    assert isinstance(payload["ms"], (int, float))


def test_embed_raw_has_no_prefix(capsys):
    backends: list[FakeBackend] = []
    code, out, _ = _run(capsys, ["embed", "--text", "hello"], core_factory=_fake_factory(backends))
    assert code == 0
    assert backends[0].calls == [["hello"]]
    assert json.loads(out)["kind"] == "raw"


def test_embed_input_file(capsys, tmp_path: Path):
    source = tmp_path / "texts.txt"
    source.write_text("第一条\n\n第二条\n", encoding="utf-8")
    code, out, _ = _run(capsys, ["embed", "--input", str(source)], core_factory=_fake_factory())
    assert code == 0
    payload = json.loads(out)
    assert payload["count"] == 2


def test_embed_validation_errors_exit_2_without_loading_model(capsys, tmp_path: Path):
    def boom(_config: ModelConfig) -> EmbeddingCore:  # pragma: no cover - must not run
        raise AssertionError("model must not be loaded for invalid input")

    code, out, err = _run(capsys, ["embed"], core_factory=boom)
    assert code == 2 and out == "" and "EMPTY_INPUT" in err

    code, _, err = _run(capsys, ["embed", "--text", ""], core_factory=boom)
    assert code == 2 and "EMPTY_INPUT" in err

    code, _, err = _run(capsys, ["embed", "--text", "ok", "--batch-size", "0"], core_factory=boom)
    assert code == 2 and "INVALID_INPUT" in err

    code, _, err = _run(capsys, ["embed", "--text", "a", "--input", "b.txt"], core_factory=boom)
    assert code == 2 and "INVALID_INPUT" in err

    code, _, err = _run(capsys, ["embed", "--input", str(tmp_path / "missing.txt")], core_factory=boom)
    assert code == 2 and "INVALID_INPUT" in err


def test_embed_missing_model_exit_1(capsys, tmp_path: Path):
    code, out, err = _run(capsys, ["embed", "--text", "hello", "--model-dir", str(tmp_path / "absent")])
    assert code == 1
    assert out == ""
    assert "error [MODEL_NOT_FOUND]" in err


# ---------------------------------------------------------------------------
# similarity
# ---------------------------------------------------------------------------
def test_similarity_text(capsys):
    backends: list[FakeBackend] = []
    code, out, err = _run(
        capsys,
        ["similarity", "--a", "same text", "--b", "same text", "--kind", "passage"],
        core_factory=_fake_factory(backends),
    )
    assert code == 0 and err == ""
    payload = json.loads(out)
    assert payload["mode"] == "text"
    assert payload["kind"] == "passage"
    assert payload["similarity"] == pytest.approx(1.0, abs=1e-6)
    assert backends[0].calls[-1] == ["passage: same text", "passage: same text"]


def test_similarity_vector_no_model_needed(capsys):
    code, out, err = _run(
        capsys,
        ["similarity", "--a-vector", "[1, 0]", "--b-vector", "0,1"],
    )
    assert code == 0 and err == ""
    payload = json.loads(out)
    assert payload["mode"] == "vector"
    assert payload["similarity"] == pytest.approx(0.0)
    assert payload["model"] is None


def test_similarity_errors_exit_2(capsys):
    code, _, err = _run(capsys, ["similarity", "--a-vector", "[1,0]", "--b-vector", "[1,0,0]"])
    assert code == 2 and "DIMENSION_MISMATCH" in err

    code, _, err = _run(capsys, ["similarity", "--a-vector", "[0,0]", "--b-vector", "[1,0]"])
    assert code == 2 and "ZERO_VECTOR" in err

    code, _, err = _run(capsys, ["similarity", "--a-vector", "[1,0]", "--b-vector", "[bad]"])
    assert code == 2 and "INVALID_INPUT" in err

    code, _, err = _run(capsys, ["similarity", "--a", "x", "--a-vector", "[1]"])
    assert code == 2 and "INVALID_INPUT" in err

    code, _, err = _run(capsys, ["similarity", "--a", "only"])
    assert code == 2 and "INVALID_INPUT" in err

    code, _, err = _run(capsys, ["similarity", "--a-vector", "[1,0]"])
    assert code == 2 and "INVALID_INPUT" in err


# ---------------------------------------------------------------------------
# benchmark
# ---------------------------------------------------------------------------
def test_benchmark_mock_json_and_output_file(capsys, tmp_path: Path):
    output = tmp_path / "out" / "bench.json"
    code, out, err = _run(
        capsys,
        [
            "benchmark",
            "--json",
            "--skip-worker",
            "--skip-http",
            "--iterations",
            "2",
            "--batch-runs",
            "1",
            "--warmup",
            "1",
            "--output",
            str(output),
        ],
        core_factory=_fake_factory(),
    )
    assert code == 0 and err == ""
    payload = json.loads(out)
    for key in ("protocol", "model", "meta", "timings", "memory", "transport"):
        assert key in payload
    assert payload["protocol"] == "ta01-lab-protocol-1"
    assert payload["model"]["dim"] == 8
    assert payload["meta"]["iterations"] == 2
    assert payload["timings"]["warmSingle"]["runs"] == 2
    assert payload["timings"]["warmBatch"]["count"] == 32
    assert payload["timings"]["warmBatch"]["runs"] == 1
    assert payload["timings"]["warmBatch"]["itemsPerSecond"] > 0
    assert payload["timings"]["coldLoadMs"] >= 0
    assert "afterLoad" in payload["memory"]
    assert payload["transport"]["worker"] == {"skipped": True}
    assert payload["transport"]["http"] == {"skipped": True}
    assert json.loads(output.read_text(encoding="utf-8")) == payload


def test_benchmark_human_output(capsys):
    code, out, _ = _run(
        capsys,
        ["benchmark", "--skip-worker", "--skip-http", "--iterations", "1", "--batch-runs", "1", "--warmup", "0"],
        core_factory=_fake_factory(),
    )
    assert code == 0
    assert "amadeus-lab benchmark" in out
    assert "transport [worker]: skipped" in out


def test_benchmark_transport_errors_recorded(capsys, monkeypatch):
    import amadeus_lab.benchmark as benchmark_module
    from amadeus_lab.errors import LabError

    def failing_worker(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        raise LabError("TRANSPORT_ERROR", "no worker")

    monkeypatch.setattr(benchmark_module, "benchmark_worker", failing_worker)
    code, out, _ = _run(
        capsys,
        ["benchmark", "--json", "--skip-http", "--iterations", "1", "--batch-runs", "1", "--warmup", "0"],
        core_factory=_fake_factory(),
    )
    assert code == 0
    payload = json.loads(out)
    assert payload["transport"]["worker"]["ok"] is False
    assert payload["transport"]["worker"]["error"]["code"] == "TRANSPORT_ERROR"
    assert payload["transport"]["http"] == {"skipped": True}


def test_benchmark_invalid_params_exit_2(capsys):
    code, _, err = _run(capsys, ["benchmark", "--iterations", "0"], core_factory=_fake_factory())
    assert code == 2 and "INVALID_INPUT" in err
    code, _, err = _run(capsys, ["benchmark", "--batch-runs", "0"], core_factory=_fake_factory())
    assert code == 2 and "INVALID_INPUT" in err


# ---------------------------------------------------------------------------
# serve / worker entry points
# ---------------------------------------------------------------------------
def test_serve_invalid_port_exit_2(capsys):
    code, _, err = _run(capsys, ["serve", "--port", "0"])
    assert code == 2 and "INVALID_INPUT" in err


def test_worker_missing_model_emits_error_event(capsys, tmp_path: Path):
    code, out, err = _run(capsys, ["worker", "--model-dir", str(tmp_path / "absent")])
    assert code == 1
    payload = json.loads(out.strip())
    assert payload["event"] == "error"
    assert payload["protocol"] == "ta01-lab-protocol-1"
    assert payload["ok"] is False
    assert payload["error"]["code"] == "MODEL_NOT_FOUND"
    assert "MODEL_NOT_FOUND" in err


def test_worker_cli_with_fake_core(capsys, monkeypatch):
    import io

    stdin = io.StringIO('{"id":"1","method":"embed","texts":["hi"]}\n{"id":"2","method":"shutdown"}\n')
    monkeypatch.setattr(sys, "stdin", stdin)
    code, out, err = _run(capsys, ["worker"], core_factory=_fake_factory())
    assert code == 0
    lines = [json.loads(line) for line in out.splitlines() if line.strip()]
    assert lines[0]["event"] == "ready"
    assert lines[1]["id"] == "1" and lines[1]["ok"] is True and lines[1]["count"] == 1
    assert lines[2]["id"] == "2" and lines[2]["shutting_down"] is True
    assert err == ""
