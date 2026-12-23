"""Benchmark unit tests (mock core; transport helpers tested for error paths)."""
from __future__ import annotations

import json
from typing import Any, Callable

import pytest

from amadeus_lab.benchmark import (
    benchmark_http,
    benchmark_worker,
    dumps_result,
    format_summary,
    run_benchmark,
)
from amadeus_lab.config import ModelConfig
from amadeus_lab.errors import LabError
from amadeus_lab.inference import EmbeddingCore
from amadeus_lab.metrics import percentile, process_memory_mb, summarize_latencies
from conftest import FakeBackend


def _factory(backends: list[FakeBackend] | None = None) -> Callable[[ModelConfig], EmbeddingCore]:
    created: list[FakeBackend] = [] if backends is None else backends

    def factory(config: ModelConfig) -> EmbeddingCore:
        backend = FakeBackend(dim=8)
        created.append(backend)
        return EmbeddingCore.from_backend(config, backend)

    return factory


def test_percentile_and_summary():
    assert percentile([], 50) is None
    values = [10.0, 20.0, 30.0, 40.0, 50.0]
    assert percentile(values, 50) == 30.0
    assert percentile(values, 95) == 50.0
    assert percentile(values, 0) == 10.0

    summary = summarize_latencies(values)
    assert summary["runs"] == 5
    assert summary["minMs"] == 10.0
    assert summary["p50Ms"] == 30.0
    assert summary["p95Ms"] == 50.0
    assert summary["maxMs"] == 50.0
    assert summary["meanMs"] == 30.0
    assert summary["perSecond"] == pytest.approx(5 / 0.15, abs=1e-2)

    empty = summarize_latencies([])
    assert empty["runs"] == 0 and empty["p50Ms"] is None and empty["perSecond"] is None


def test_process_memory_mb_returns_numbers():
    memory = process_memory_mb()
    assert set(memory.keys()) == {"rssMB", "peakRssMB"}
    if memory["rssMB"] is not None:
        assert memory["rssMB"] > 0
        assert memory["peakRssMB"] >= memory["rssMB"]


def test_run_benchmark_core_only_schema(make_config: Callable[..., ModelConfig]):
    config = make_config()
    backends: list[FakeBackend] = []
    result = run_benchmark(
        config,
        iterations=3,
        batch_size=4,
        batch_runs=2,
        warmup=1,
        include_worker=False,
        include_http=False,
        core_factory=_factory(backends),
    )
    for key in (
        "protocol",
        "schemaVersion",
        "generatedBy",
        "timestamp",
        "environment",
        "model",
        "meta",
        "timings",
        "memory",
        "transport",
    ):
        assert key in result
    assert result["protocol"] == "ta01-lab-protocol-1"
    assert result["model"]["id"] == "Xenova/multilingual-e5-small"
    assert result["model"]["dim"] == 8
    assert result["model"]["sampleNorm"] == pytest.approx(1.0, abs=1e-5)
    assert result["meta"]["iterations"] == 3
    assert result["meta"]["batchSize"] == 4
    assert result["meta"]["transports"] == {"worker": False, "http": False}

    timings = result["timings"]
    assert timings["coldLoadMs"] >= 0
    assert timings["firstInferenceMs"] >= 0
    assert timings["warmSingle"]["runs"] == 3
    assert timings["warmSingle"]["p50Ms"] is not None
    assert timings["warmSingle"]["p95Ms"] is not None
    assert timings["warmBatch"]["runs"] == 2
    assert timings["warmBatch"]["count"] == 32
    assert timings["warmBatch"]["itemsPerSecond"] > 0

    for key in ("afterLoad", "afterFirstInference", "afterWarmup", "afterBatch", "final"):
        assert key in result["memory"]
    assert result["transport"] == {"worker": {"skipped": True}, "http": {"skipped": True}}
    assert backends and backends[0].closed is True

    # Serialisation and human summary.
    parsed = json.loads(dumps_result(result))
    assert parsed == result
    summary = format_summary(result)
    assert "amadeus-lab benchmark" in summary
    assert "warm batch" in summary
    assert "transport [worker]: skipped" in summary


def test_run_benchmark_records_transport_failures(make_config: Callable[..., ModelConfig]):
    def broken_worker(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        raise LabError("TRANSPORT_ERROR", "boom")

    def ok_http(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return {
            "ok": True,
            "spawnToReadyMs": 12.3,
            "requests": {"embedSingle": {"p50Ms": 4.5, "p95Ms": 6.7}},
        }

    result = run_benchmark(
        make_config(),
        iterations=1,
        batch_runs=1,
        warmup=0,
        core_factory=_factory(),
        worker_fn=broken_worker,
        http_fn=ok_http,
    )
    assert result["transport"]["worker"]["ok"] is False
    assert result["transport"]["worker"]["error"]["code"] == "TRANSPORT_ERROR"
    assert result["transport"]["http"]["ok"] is True
    summary = format_summary(result)
    assert "transport [worker]: failed TRANSPORT_ERROR" in summary
    assert "transport [http]: spawnToReady=12.3" in summary


def test_run_benchmark_invalid_parameters(make_config: Callable[..., ModelConfig]):
    with pytest.raises(LabError) as excinfo:
        run_benchmark(make_config(), iterations=0, core_factory=_factory())
    assert excinfo.value.code == "INVALID_INPUT"
    with pytest.raises(LabError) as excinfo:
        run_benchmark(make_config(), batch_size=0, core_factory=_factory())
    assert excinfo.value.code == "INVALID_INPUT"


def test_benchmark_worker_missing_model_reports_transport_error(make_config: Callable[..., ModelConfig]):
    config = make_config()  # missing files -> worker startup error event
    with pytest.raises(LabError) as excinfo:
        benchmark_worker(config, iterations=1, timeout=30)
    assert excinfo.value.code == "TRANSPORT_ERROR"


def test_benchmark_http_missing_model_reports_error(make_config: Callable[..., ModelConfig]):
    pytest.importorskip("fastapi")
    pytest.importorskip("uvicorn")
    config = make_config()
    with pytest.raises(LabError) as excinfo:
        benchmark_http(config, iterations=1, timeout=60)
    assert excinfo.value.code == "MODEL_NOT_FOUND"
