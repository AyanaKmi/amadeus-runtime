"""Mock tests for the shared inference core (no real model needed)."""
from __future__ import annotations

from typing import Any, Callable

import numpy as np
import pytest

from amadeus_lab.config import ModelConfig
from amadeus_lab.errors import LabError
from amadeus_lab.inference import (
    EmbeddingCore,
    InferenceService,
    cosine_similarity,
    load_embedding_core,
    normalize_vector,
    round_vector,
    validate_batch_size,
    validate_texts,
)
from conftest import FakeBackend, make_fake_core


def _expect_error(code: str, fn: Callable[[], Any]) -> LabError:
    with pytest.raises(LabError) as excinfo:
        fn()
    assert excinfo.value.code == code
    return excinfo.value


# ---------------------------------------------------------------------------
# vector helpers
# ---------------------------------------------------------------------------
def test_normalize_vector_unit_length():
    vec = normalize_vector([3.0, 4.0])
    assert vec.dtype == np.float32
    assert np.allclose(vec, [0.6, 0.8], atol=1e-6)
    assert abs(float(np.linalg.norm(vec)) - 1.0) < 1e-6


def test_normalize_vector_zero_raises():
    _expect_error("ZERO_VECTOR", lambda: normalize_vector([0.0, 0.0, 0.0]))


def test_normalize_vector_invalid_inputs():
    _expect_error("INVALID_INPUT", lambda: normalize_vector([]))
    _expect_error("INVALID_INPUT", lambda: normalize_vector([1.0, float("nan")]))
    _expect_error("INVALID_INPUT", lambda: normalize_vector(["a", "b"]))
    _expect_error("INVALID_INPUT", lambda: normalize_vector([[1.0, 2.0]]))


def test_cosine_similarity_basic():
    assert cosine_similarity([1, 0], [1, 0]) == pytest.approx(1.0)
    assert cosine_similarity([1, 0], [-1, 0]) == pytest.approx(-1.0)
    assert cosine_similarity([1, 0], [0, 1]) == pytest.approx(0.0)
    assert cosine_similarity([1, 2, 3], [2, 4, 6]) == pytest.approx(1.0)


def test_cosine_similarity_dimension_mismatch():
    error = _expect_error("DIMENSION_MISMATCH", lambda: cosine_similarity([1, 0], [1, 0, 0]))
    assert error.http_status == 400
    assert error.exit_code == 2


def test_cosine_similarity_zero_vector():
    _expect_error("ZERO_VECTOR", lambda: cosine_similarity([0, 0], [1, 0]))
    _expect_error("ZERO_VECTOR", lambda: cosine_similarity([1, 0], [0, 0]))


def test_round_vector_six_decimals_and_no_negative_zero():
    rounded = round_vector([0.12345678, -0.0000001, 1.0])
    assert rounded == [0.123457, 0.0, 1.0]
    assert str(rounded[1]) == "0.0"


# ---------------------------------------------------------------------------
# validation
# ---------------------------------------------------------------------------
def test_validate_texts_errors():
    _expect_error("EMPTY_INPUT", lambda: validate_texts([]))
    _expect_error("EMPTY_INPUT", lambda: validate_texts(["   "]))
    _expect_error("INVALID_INPUT", lambda: validate_texts("not-a-list"))
    _expect_error("INVALID_INPUT", lambda: validate_texts(["ok", 123]))
    error = _expect_error("TEXT_TOO_LONG", lambda: validate_texts(["a" * 11], max_chars=10))
    assert error.details == {"index": 0, "length": 11, "max": 10}
    assert validate_texts(["a", "b"]) == ["a", "b"]


def test_validate_batch_size():
    assert validate_batch_size(None) == 16
    assert validate_batch_size(1) == 1
    for bad in (0, -1, 129, "16", 1.5, True):
        _expect_error("INVALID_INPUT", lambda bad=bad: validate_batch_size(bad))


def test_core_rejects_bad_inputs(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    _expect_error("EMPTY_INPUT", lambda: core.embed([]))
    _expect_error("EMPTY_INPUT", lambda: core.embed(["ok", " "]))
    _expect_error("INVALID_INPUT", lambda: core.embed("single string"))
    _expect_error("INVALID_INPUT", lambda: core.embed(["ok"], kind="bogus"))
    _expect_error("INVALID_INPUT", lambda: core.embed(["ok"], batch_size=0))
    _expect_error("TEXT_TOO_LONG", lambda: core.embed(["x" * 20001]))


def test_core_default_metadata(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    meta = core.metadata.model_dump()
    assert meta["id"] == "Xenova/multilingual-e5-small"
    assert meta["revision"] == "main"
    assert meta["dim"] == 8
    assert meta["precision"] == "q8"
    assert meta["pooling"] == "mean"
    assert meta["normalize"] is True
    assert meta["query_prefix"] == "query: "
    assert meta["passage_prefix"] == "passage: "
    assert meta["max_length"] == 512
    assert meta["provider"] == "CPUExecutionProvider"
    assert core.providers == ["CPUExecutionProvider"]
    assert core.load_ms == pytest.approx(1.5)


def test_core_metadata_precision_fp32(tmp_path, make_config: Callable[..., ModelConfig]):
    config = make_config(model_path=tmp_path / "model.onnx")
    assert config.model_metadata().precision == "fp32"
    assert make_config(precision="int8").model_metadata().precision == "int8"


# ---------------------------------------------------------------------------
# prefixes / batching / ordering
# ---------------------------------------------------------------------------
def test_prefixes_raw_query_passage(fake_core: tuple[EmbeddingCore, ModelConfig], make_config: Callable[..., ModelConfig]):
    config = make_config()
    backend = FakeBackend()
    core = EmbeddingCore.from_backend(config, backend)

    core.embed(["hello"], kind="raw")
    core.embed(["hello"], kind="query")
    core.embed(["hello"], kind="passage")
    assert backend.calls == [["hello"], ["query: hello"], ["passage: hello"]]


def test_custom_and_empty_prefixes(make_config: Callable[..., ModelConfig]):
    config = make_config(query_prefix="Q: ", passage_prefix="")
    backend = FakeBackend()
    core = EmbeddingCore.from_backend(config, backend)
    core.embed(["x"], kind="query")
    core.embed(["y"], kind="passage")
    assert backend.calls == [["Q: x"], ["y"]]
    assert core.metadata.query_prefix == "Q: "
    assert core.metadata.passage_prefix == ""


def test_batch_order_stable_and_matches_single(fake_core: tuple[EmbeddingCore, ModelConfig], make_config: Callable[..., ModelConfig]):
    core, config = fake_core
    texts = [f"text-{i}" for i in range(7)]
    batch_vectors = core.embed(texts, kind="raw", batch_size=3)
    assert batch_vectors.shape == (7, 8)
    assert batch_vectors.dtype == np.float32

    # Backend received batches in chronological order.
    assert core.backend.calls == [texts[0:3], texts[3:6], texts[6:7]]

    # Compare against independent single-text embeddings.
    single_core, _ = make_fake_core(config)
    singles = np.stack([single_core.embed([text], kind="raw")[0] for text in texts])
    assert np.allclose(batch_vectors, singles, atol=1e-6)
    norms = np.linalg.norm(batch_vectors, axis=1)
    assert np.allclose(norms, 1.0, atol=1e-5)


def test_backend_zero_row_raises(make_config: Callable[..., ModelConfig]):
    config = make_config()
    backend = FakeBackend(dim=4, fn=lambda _text: [0.0, 0.0, 0.0, 0.0])
    core = EmbeddingCore.from_backend(config, backend)
    _expect_error("ZERO_VECTOR", lambda: core.embed(["a", "b"]))


def test_backend_dimension_mismatch_raises(make_config: Callable[..., ModelConfig]):
    config = make_config()
    backend = FakeBackend(dim=4)
    metadata = config.model_metadata(dim=8)
    core = EmbeddingCore(metadata, backend)
    _expect_error("DIMENSION_MISMATCH", lambda: core.embed(["a"]))


def test_backend_bad_shapes(make_config: Callable[..., ModelConfig]):
    config = make_config()
    metadata = config.model_metadata(dim=4)

    class OneDimBackend:
        dim = 4
        providers = ["CPUExecutionProvider"]
        load_ms = 0.0

        def encode(self, _texts):
            return np.asarray([1.0, 2.0, 3.0, 4.0])

    one_dim = EmbeddingCore(metadata, OneDimBackend())
    _expect_error("DIMENSION_MISMATCH", lambda: one_dim.embed(["a"]))

    wrong_rows = EmbeddingCore(metadata, FakeBackend(dim=4, fn=lambda _t: [[1.0, 2.0, 3.0, 4.0], [1, 1, 1, 1]]))
    _expect_error("DIMENSION_MISMATCH", lambda: wrong_rows.embed(["only-one"]))


# ---------------------------------------------------------------------------
# similarity
# ---------------------------------------------------------------------------
def test_similarity_text_modes(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    assert core.similarity(a="same", b="same") == pytest.approx(1.0, abs=1e-6)
    value = core.similarity(a="alpha", b="beta", kind="query")
    assert -1.0 <= value <= 1.0
    assert core.backend.calls[-1] == ["query: alpha", "query: beta"]


def test_similarity_vector_mode(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    assert core.similarity(a_vector=[1, 0], b_vector=[1, 0]) == pytest.approx(1.0)
    _expect_error("DIMENSION_MISMATCH", lambda: core.similarity(a_vector=[1, 0], b_vector=[1, 0, 0]))
    _expect_error("ZERO_VECTOR", lambda: core.similarity(a_vector=[0, 0], b_vector=[1, 0]))


def test_similarity_input_errors(fake_core: tuple[EmbeddingCore, ModelConfig]):
    core, _ = fake_core
    _expect_error("INVALID_INPUT", lambda: core.similarity())
    _expect_error("INVALID_INPUT", lambda: core.similarity(a="only-a"))
    _expect_error("INVALID_INPUT", lambda: core.similarity(b="only-b"))
    _expect_error("INVALID_INPUT", lambda: core.similarity(a_vector=[1, 0]))
    _expect_error("INVALID_INPUT", lambda: core.similarity(a="x", b="y", a_vector=[1], b_vector=[1]))
    _expect_error("EMPTY_INPUT", lambda: core.similarity(a="", b="y"))
    _expect_error("INVALID_INPUT", lambda: core.similarity(a="x", b="y", kind="nope"))


# ---------------------------------------------------------------------------
# loading and lazy service
# ---------------------------------------------------------------------------
def test_load_missing_model_raises_model_not_found(make_config: Callable[..., ModelConfig]):
    config = make_config()
    error = _expect_error("MODEL_NOT_FOUND", lambda: load_embedding_core(config))
    assert error.exit_code == 1
    assert error.http_status == 503
    assert "missing" in error.to_dict()["details"]


def test_load_with_injected_backend_preserves_metadata(model_files: ModelConfig):
    backend = FakeBackend(dim=6)
    core = load_embedding_core(model_files, backend=backend)
    assert core.dim == 6
    assert core.metadata.dim == 6
    assert core.metadata.id == model_files.model_id
    assert core.metadata.max_length == model_files.max_length


def test_service_lazy_load_and_close(model_files: ModelConfig):
    calls: list[ModelConfig] = []

    def factory(config: ModelConfig) -> EmbeddingCore:
        calls.append(config)
        return EmbeddingCore.from_backend(config, FakeBackend(dim=5))

    service = InferenceService(model_files, core_factory=factory)
    assert service.status == "loading"
    assert service.model_loaded is False
    health = service.health()
    assert health["status"] == "loading"
    assert health["model_loaded"] is False
    assert health["service_ready"] is True
    assert health["protocol"] == "ta01-lab-protocol-1"
    assert health["error"] is None
    assert health["dim"] is None
    assert health["model"]["dim"] == 384  # expected metadata before load

    core = service.ensure_loaded()
    assert core.dim == 5
    assert service.ensure_loaded() is core
    assert len(calls) == 1
    assert service.status == "ready"
    health = service.health()
    assert health["status"] == "ready"
    assert health["model_loaded"] is True
    assert health["dim"] == 5
    assert health["model"]["dim"] == 5
    assert health["load_ms"] == 1.5
    assert "rssMB" in health["memory"]

    backend = core.backend
    service.close()
    assert backend.closed is True
    assert service.model_loaded is False
    assert service.status == "loading"
    # Can load again after close.
    service.ensure_loaded()
    assert service.model_loaded is True


def test_service_preload_failure_is_cached(model_files: ModelConfig):
    calls = {"count": 0}

    def failing_factory(_config: ModelConfig) -> EmbeddingCore:
        calls["count"] += 1
        raise LabError("MODEL_LOAD_FAILED", "boom")

    service = InferenceService(model_files, core_factory=failing_factory)
    error = _expect_error("MODEL_LOAD_FAILED", service.ensure_loaded)
    assert error.message == "boom"
    assert service.status == "model_missing"
    health = service.health()
    assert health["status"] == "model_missing"
    assert health["model_loaded"] is False
    assert health["error"]["code"] == "MODEL_LOAD_FAILED"
    _expect_error("MODEL_LOAD_FAILED", service.ensure_loaded)
    assert calls["count"] == 1


def test_service_unexpected_factory_error_wrapped(model_files: ModelConfig):
    def broken_factory(_config: ModelConfig) -> EmbeddingCore:
        raise RuntimeError("segfault-like failure")

    service = InferenceService(model_files, core_factory=broken_factory)
    error = _expect_error("MODEL_LOAD_FAILED", service.ensure_loaded)
    assert "segfault-like failure" in error.message
    assert service.status == "model_missing"


def test_service_missing_files_reported_before_load(make_config: Callable[..., ModelConfig]):
    config = make_config()
    called = {"count": 0}

    def factory(cfg: ModelConfig) -> EmbeddingCore:
        called["count"] += 1
        return EmbeddingCore.from_backend(cfg, FakeBackend())

    service = InferenceService(config, core_factory=factory)
    assert service.status == "model_missing"
    health = service.health()
    assert health["status"] == "model_missing"
    assert health["error"]["code"] == "MODEL_NOT_FOUND"
    assert called["count"] == 0

    error = _expect_error("MODEL_NOT_FOUND", service.ensure_loaded)
    assert error.http_status == 503
    assert called["count"] == 0

    # Files appear later: cached MODEL_NOT_FOUND allows retry.
    config.model_path.parent.mkdir(parents=True, exist_ok=True)
    config.model_path.write_bytes(b"fake")
    config.tokenizer_path.write_text("{}", encoding="utf-8")
    service.ensure_loaded()
    assert called["count"] == 1
    assert service.status == "ready"
