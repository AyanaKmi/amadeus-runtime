"""Real ONNX model tests (auto-skipped when no local model cache is configured).

Configure with:
  AMADEUS_LAB_MODEL_DIR=<dir containing onnx/model_quantized.onnx + tokenizer.json>
or place the model under labs/python/models/multilingual-e5-small.
"""
from __future__ import annotations

import json
import math
import subprocess
import sys

import numpy as np
import pytest

from amadeus_lab.benchmark import benchmark_http, benchmark_worker
from amadeus_lab.config import ModelConfig
from amadeus_lab.inference import load_embedding_core

pytestmark = pytest.mark.real


def _model_args(config: ModelConfig) -> list[str]:
    return ["--model", str(config.model_path), "--tokenizer", str(config.tokenizer_path)]


def test_real_load_embed_and_similarity(real_config: ModelConfig):
    core = load_embedding_core(real_config)
    try:
        assert core.dim == 384
        assert core.metadata.dim == 384
        assert core.metadata.max_length == 512
        assert core.metadata.precision == "q8"
        assert core.metadata.query_prefix == "query: "
        assert core.metadata.passage_prefix == "passage: "
        assert "CPUExecutionProvider" in core.providers
        assert core.load_ms > 0

        single = core.embed(["hello world"], kind="raw")
        assert single.shape == (1, 384)
        assert single.dtype == np.float32
        assert abs(float(np.linalg.norm(single[0])) - 1.0) < 1e-4

        texts = ["量子纠缠", "router password reset", "PostgreSQL index tuning", "docker healthcheck", "FastAPI"]
        batch = core.embed(texts, kind="passage", batch_size=2)
        assert batch.shape == (5, 384)
        for index, text in enumerate(texts):
            single_vec = core.embed([text], kind="passage")[0]
            cosine = float(np.dot(batch[index], single_vec))
            # Batch padding slightly perturbs ONNX outputs (~0.997 observed); order must still align.
            assert cosine > 0.99, f"batch order mismatch at {index}: {cosine}"

        raw_vec = core.embed(["hello world"], kind="raw")[0]
        query_vec = core.embed(["hello world"], kind="query")[0]
        assert not np.allclose(raw_vec, query_vec, atol=1e-4)

        assert core.similarity(a="hello world", b="hello world") == pytest.approx(1.0, abs=1e-4)
        related = core.similarity(a="how to reset router password", b="reset the router password", kind="query")
        unrelated = core.similarity(a="how to reset router password", b="量子纠缠物理实验", kind="query")
        assert -1.0 <= related <= 1.0 and -1.0 <= unrelated <= 1.0
        assert related > unrelated

        # Long input is truncated at max_length=512 rather than failing.
        long_vec = core.embed(["跨语言混合检索与证据有效期。" * 200], kind="raw")[0]
        assert long_vec.shape == (384,)
        assert abs(float(np.linalg.norm(long_vec)) - 1.0) < 1e-4
    finally:
        core.close()


def test_real_cli_doctor_embed_similarity(real_config: ModelConfig):
    args = _model_args(real_config)

    doctor = subprocess.run(
        [sys.executable, "-m", "amadeus_lab", "doctor", "--json", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    assert doctor.returncode == 0, doctor.stderr
    doctor_payload = json.loads(doctor.stdout)
    assert doctor_payload["status"] == "ok"
    assert doctor_payload["model"]["model_found"] is True
    assert doctor_payload["capabilities"]["inference"] is True

    embed = subprocess.run(
        [sys.executable, "-m", "amadeus_lab", "embed", "--kind", "query", "--text", "你好，世界", "--text", "second", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=180,
    )
    assert embed.returncode == 0, embed.stderr
    embed_payload = json.loads(embed.stdout)
    assert embed_payload["count"] == 2
    assert embed_payload["dim"] == 384
    assert embed_payload["kind"] == "query"
    assert len(embed_payload["vectors"]) == 2
    for vector in embed_payload["vectors"]:
        assert len(vector) == 384
        assert abs(math.sqrt(sum(v * v for v in vector)) - 1.0) < 1e-3

    similarity = subprocess.run(
        [
            sys.executable,
            "-m",
            "amadeus_lab",
            "similarity",
            "--a",
            "router password reset",
            "--b",
            "how to reset a router password",
            "--kind",
            "query",
            *args,
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=180,
    )
    assert similarity.returncode == 0, similarity.stderr
    sim_payload = json.loads(similarity.stdout)
    assert sim_payload["mode"] == "text"
    assert 0.5 < sim_payload["similarity"] <= 1.0


def test_real_worker_protocol(real_config: ModelConfig):
    requests = [
        json.dumps({"id": "w1", "method": "health"}),
        json.dumps({"id": "w2", "method": "embed", "texts": ["hello", "世界"], "kind": "raw", "batch_size": 2}),
        json.dumps(
            {"id": "w3", "method": "similarity", "a": "hello world", "b": "hello world", "kind": "raw"}
        ),
        "{broken json",
        json.dumps({"id": "w4", "method": "similarity", "aVector": [1, 0], "bVector": [0, 1]}),
        json.dumps({"id": "w5", "method": "shutdown"}),
    ]
    proc = subprocess.run(
        [sys.executable, "-m", "amadeus_lab", "worker", *_model_args(real_config)],
        input="\n".join(requests) + "\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=240,
    )
    assert proc.returncode == 0, proc.stderr
    events = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    assert events[0]["event"] == "ready"
    assert events[0]["protocol"] == "ta01-lab-protocol-1"
    assert events[0]["dim"] == 384
    assert events[0]["model"]["id"] == "Xenova/multilingual-e5-small"
    by_id = {e.get("id"): e for e in events[1:]}
    assert by_id["w1"]["ok"] is True and by_id["w1"]["status"] == "ready"
    assert by_id["w2"]["count"] == 2 and by_id["w2"]["dim"] == 384
    assert len(by_id["w2"]["vectors"][0]) == 384
    assert by_id["w3"]["similarity"] == pytest.approx(1.0, abs=1e-4)
    assert by_id["w3"]["mode"] == "text"
    assert by_id[None]["error"]["code"] == "INVALID_JSON"
    assert by_id["w4"]["similarity"] == pytest.approx(0.0)
    assert by_id["w5"]["shutting_down"] is True
    assert "request error" in proc.stderr


def test_real_fastapi_lazy_load(real_config: ModelConfig):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from amadeus_lab.api import create_app

    app = create_app(real_config, preload=False)
    with TestClient(app) as client:
        health = client.get("/health").json()
        assert health["status"] == "loading"
        assert health["model_loaded"] is False
        embed = client.post("/embed", json={"texts": ["hello", "世界"], "kind": "passage"})
        assert embed.status_code == 200, embed.text
        body = embed.json()
        assert body["count"] == 2 and body["dim"] == 384
        assert len(body["vectors"][0]) == 384
        health_ready = client.get("/health").json()
        assert health_ready["status"] == "ready"
        assert health_ready["model_loaded"] is True
        sim = client.post("/similarity", json={"a": "hello world", "b": "hello world"})
        assert sim.status_code == 200
        assert sim.json()["similarity"] == pytest.approx(1.0, abs=1e-4)
        models = client.get("/models").json()
        assert models["loaded"] is True


def test_real_benchmark_transports(real_config: ModelConfig):
    pytest.importorskip("fastapi")
    pytest.importorskip("uvicorn")
    worker_result = benchmark_worker(real_config, iterations=2, batch_size=4, timeout=240)
    assert worker_result["ok"] is True
    assert worker_result["protocol"] == "ta01-lab-protocol-1"
    assert worker_result["workerDim"] == 384
    assert worker_result["requests"]["health"]["runs"] == 2
    assert worker_result["requests"]["embedSingle"]["runs"] == 2
    assert worker_result["requests"]["embedBatch"]["count"] == 32
    assert worker_result["requests"]["shutdown"]["exitCode"] == 0

    http_result = benchmark_http(real_config, iterations=2, batch_size=4, timeout=240)
    assert http_result["ok"] is True
    assert http_result["httpLoadMs"] is not None
    assert http_result["requests"]["health"]["runs"] == 2
    assert http_result["requests"]["embedSingle"]["runs"] == 2
    assert http_result["requests"]["embedBatch"]["count"] == 32
    assert 0.0 <= http_result["requests"]["similarity"]["similarity"] <= 1.0
