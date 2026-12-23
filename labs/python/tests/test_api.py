"""FastAPI tests using TestClient (mock backend; no real model needed)."""
from __future__ import annotations

import json
from typing import Any, Callable

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from amadeus_lab.api import create_app  # noqa: E402
from amadeus_lab.config import ModelConfig  # noqa: E402
from amadeus_lab.inference import EmbeddingCore, InferenceService  # noqa: E402
from conftest import FakeBackend  # noqa: E402


def _make_app(
    config: ModelConfig,
    *,
    preload: bool = False,
    backends: list[FakeBackend] | None = None,
    factory: Callable[[ModelConfig], EmbeddingCore] | None = None,
):
    created: list[FakeBackend] = [] if backends is None else backends

    def default_factory(cfg: ModelConfig) -> EmbeddingCore:
        backend = FakeBackend(dim=8)
        created.append(backend)
        return EmbeddingCore.from_backend(cfg, backend)

    service = InferenceService(config, core_factory=factory or default_factory)
    app = create_app(config, preload=preload, service=service)
    return app, service, created


def _assert_error(response: Any, status: int, code: str) -> dict[str, Any]:
    assert response.status_code == status, response.text
    payload = response.json()
    assert set(payload.keys()) == {"error"}
    assert payload["error"]["code"] == code
    assert isinstance(payload["error"]["message"], str) and payload["error"]["message"]
    return payload["error"]


# ---------------------------------------------------------------------------
# health / models / lazy loading
# ---------------------------------------------------------------------------
def test_health_lazy_then_ready_after_first_embed(model_files: ModelConfig):
    app, service, created = _make_app(model_files)
    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        body = health.json()
        assert body["status"] == "loading"
        assert body["model_loaded"] is False
        assert body["service_ready"] is True
        assert body["protocol"] == "ta01-lab-protocol-1"
        assert body["error"] is None
        assert body["dim"] is None
        assert body["model"]["id"] == "Xenova/multilingual-e5-small"
        assert body["model"]["dim"] == 384
        assert created == []  # health never triggers model loading

        models = client.get("/models").json()
        assert models["count"] == 1
        assert models["loaded"] is False
        assert models["default"] == "Xenova/multilingual-e5-small"
        assert models["models"][0]["id"] == "Xenova/multilingual-e5-small"

        embed = client.post("/embed", json={"texts": ["hello"]})
        assert embed.status_code == 200, embed.text
        payload = embed.json()
        assert payload["count"] == 1
        assert payload["dim"] == 8
        assert len(created) == 1

        ready = client.get("/health").json()
        assert ready["status"] == "ready"
        assert ready["model_loaded"] is True
        assert ready["dim"] == 8
        assert ready["model"]["dim"] == 8
        assert ready["load_ms"] == 1.5
        assert "rssMB" in ready["memory"]
        assert client.get("/models").json()["loaded"] is True

    # Lifespan shutdown releases the model.
    assert service.model_loaded is False


def test_preload_loads_during_startup(model_files: ModelConfig):
    app, service, created = _make_app(model_files, preload=True)
    with TestClient(app) as client:
        assert len(created) == 1
        body = client.get("/health").json()
        assert body["status"] == "ready"
        assert body["model_loaded"] is True
        assert body["dim"] == 8
    assert service.model_loaded is False


def test_preload_failure_keeps_service_up(make_config: Callable[..., ModelConfig]):
    config = make_config()  # files do not exist
    app, service, _ = _make_app(config, preload=True)
    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        body = health.json()
        assert body["status"] == "model_missing"
        assert body["model_loaded"] is False
        assert body["error"]["code"] == "MODEL_NOT_FOUND"
        _assert_error(client.post("/embed", json={"texts": ["hello"]}), 503, "MODEL_NOT_FOUND")


def test_missing_model_health_and_errors(make_config: Callable[..., ModelConfig]):
    config = make_config()
    app, service, created = _make_app(config)
    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        body = health.json()
        assert body["status"] == "model_missing"
        assert body["model_loaded"] is False
        assert body["service_ready"] is True
        assert body["error"]["code"] == "MODEL_NOT_FOUND"
        assert "missing" in body["error"]["details"]

        _assert_error(client.post("/embed", json={"texts": ["hello"]}), 503, "MODEL_NOT_FOUND")
        _assert_error(client.post("/similarity", json={"a": "x", "b": "y"}), 503, "MODEL_NOT_FOUND")
        assert created == []  # missing files detected before model factory

        # Vector similarity does not need the model.
        sim = client.post("/similarity", json={"aVector": [1, 0], "bVector": [1, 0]})
        assert sim.status_code == 200
        assert sim.json()["similarity"] == pytest.approx(1.0)
        assert client.get("/health").json()["status"] == "model_missing"


# ---------------------------------------------------------------------------
# models endpoints
# ---------------------------------------------------------------------------
def test_models_and_model_id_errors(model_files: ModelConfig):
    app, _, _ = _make_app(model_files)
    with TestClient(app) as client:
        single = client.get("/models/Xenova/multilingual-e5-small")
        assert single.status_code == 200
        assert single.json()["model"]["id"] == "Xenova/multilingual-e5-small"
        assert single.json()["loaded"] is False

        _assert_error(client.get("/models/unknown/model"), 404, "MODEL_NOT_FOUND")
        _assert_error(client.post("/embed", json={"texts": ["x"], "model": "other"}), 404, "MODEL_NOT_FOUND")
        _assert_error(client.post("/similarity", json={"a": "x", "b": "y", "model": "other"}), 404, "MODEL_NOT_FOUND")

        ok = client.post("/embed", json={"texts": ["x"], "model": "Xenova/multilingual-e5-small"})
        assert ok.status_code == 200


# ---------------------------------------------------------------------------
# embed
# ---------------------------------------------------------------------------
def test_embed_response_and_order(model_files: ModelConfig):
    backends: list[FakeBackend] = []
    app, _, _ = _make_app(model_files, backends=backends)
    texts = ["one", "two", "three", "four", "five"]
    with TestClient(app) as client:
        response = client.post("/embed", json={"texts": texts, "kind": "query", "batch_size": 2})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["protocol"] == "ta01-lab-protocol-1"
        assert body["count"] == 5
        assert body["dim"] == 8
        assert body["kind"] == "query"
        assert body["model"]["query_prefix"] == "query: "
        assert isinstance(body["ms"], (int, float))
        assert len(body["vectors"]) == 5
        for vector in body["vectors"]:
            assert len(vector) == 8
            for value in vector:
                assert round(value, 6) == value
        assert backends[0].calls == [
            ["query: one", "query: two"],
            ["query: three", "query: four"],
            ["query: five"],
        ]

        singles = [
            client.post("/embed", json={"texts": [text], "kind": "query"}).json()["vectors"][0]
            for text in texts
        ]
        assert singles == body["vectors"]

        raw = client.post("/embed", json={"texts": ["one"]}).json()
        assert raw["kind"] == "raw"
        assert raw["vectors"][0] != body["vectors"][0]


@pytest.mark.parametrize(
    ("payload", "expected_code"),
    [
        ({"texts": []}, "EMPTY_INPUT"),
        ({"texts": [""]}, "EMPTY_INPUT"),
        ({"texts": ["ok", "   "]}, "EMPTY_INPUT"),
        ({"texts": ["x" * 20001]}, "TEXT_TOO_LONG"),
        ({"texts": ["ok"], "kind": "bogus"}, "INVALID_INPUT"),
        ({"texts": ["ok"], "batch_size": 0}, "INVALID_INPUT"),
        ({"texts": ["ok"], "batch_size": 129}, "INVALID_INPUT"),
        ({"texts": ["ok"], "unknown_field": 1}, "INVALID_INPUT"),
        ({"kind": "raw"}, "INVALID_INPUT"),
        ({"texts": "not-a-list"}, "INVALID_INPUT"),
        ({"texts": [123]}, "INVALID_INPUT"),
    ],
)
def test_embed_validation_errors(model_files: ModelConfig, payload: dict[str, Any], expected_code: str):
    app, _, _ = _make_app(model_files)
    with TestClient(app) as client:
        _assert_error(client.post("/embed", json=payload), 400, expected_code)


def test_invalid_json_body_and_unknown_route(model_files: ModelConfig):
    app, _, _ = _make_app(model_files)
    with TestClient(app) as client:
        bad = client.post("/embed", content="{not json", headers={"Content-Type": "application/json"})
        _assert_error(bad, 400, "INVALID_INPUT")
        _assert_error(client.get("/no-such-route"), 404, "NOT_FOUND")
        _assert_error(client.get("/embed"), 405, "METHOD_NOT_ALLOWED")


# ---------------------------------------------------------------------------
# similarity / rerank
# ---------------------------------------------------------------------------
def test_similarity_text_and_vector(model_files: ModelConfig):
    backends: list[FakeBackend] = []
    app, _, _ = _make_app(model_files, backends=backends)
    with TestClient(app) as client:
        text_resp = client.post("/similarity", json={"a": "same", "b": "same", "kind": "passage"})
        assert text_resp.status_code == 200, text_resp.text
        body = text_resp.json()
        assert body["mode"] == "text"
        assert body["kind"] == "passage"
        assert body["similarity"] == pytest.approx(1.0, abs=1e-6)
        assert body["model"]["id"] == "Xenova/multilingual-e5-small"
        assert backends[0].calls[-1] == ["passage: same", "passage: same"]

        vector_resp = client.post("/similarity", json={"aVector": [1, 0], "bVector": [0, 1]})
        assert vector_resp.status_code == 200
        vec_body = vector_resp.json()
        assert vec_body["mode"] == "vector"
        assert vec_body["similarity"] == pytest.approx(0.0)
        assert vec_body["model"] is None
        assert vec_body["kind"] is None


@pytest.mark.parametrize(
    ("payload", "expected_code"),
    [
        ({}, "INVALID_INPUT"),
        ({"a": "only"}, "INVALID_INPUT"),
        ({"b": "only"}, "INVALID_INPUT"),
        ({"aVector": [1, 0]}, "INVALID_INPUT"),
        ({"a": "x", "b": "y", "aVector": [1, 0], "bVector": [1, 0]}, "INVALID_INPUT"),
        ({"a": "", "b": "y"}, "EMPTY_INPUT"),
        ({"aVector": [1, 0], "bVector": [1, 0, 0]}, "DIMENSION_MISMATCH"),
        ({"aVector": [0, 0], "bVector": [1, 0]}, "ZERO_VECTOR"),
        ({"aVector": [], "bVector": [1]}, "INVALID_INPUT"),
        ({"aVector": ["x"], "bVector": [1]}, "INVALID_INPUT"),
    ],
)
def test_similarity_validation_errors(model_files: ModelConfig, payload: dict[str, Any], expected_code: str):
    app, _, _ = _make_app(model_files)
    with TestClient(app) as client:
        _assert_error(client.post("/similarity", json=payload), 400, expected_code)


def test_rerank_returns_501(model_files: ModelConfig):
    app, _, _ = _make_app(model_files)
    with TestClient(app) as client:
        _assert_error(client.post("/rerank", json={"query": "q", "passages": ["p"]}), 501, "RERANK_NOT_IMPLEMENTED")


def test_openapi_and_docs(model_files: ModelConfig):
    app, _, _ = _make_app(model_files)
    with TestClient(app) as client:
        schema_resp = client.get("/openapi.json")
        assert schema_resp.status_code == 200
        schema = schema_resp.json()
        assert schema["info"]["title"] == "Amadeus Lab Inference API"
        for path in ("/health", "/models", "/models/{model_id}", "/embed", "/similarity", "/rerank"):
            assert path in schema["paths"]
        assert client.get("/docs").status_code == 200
