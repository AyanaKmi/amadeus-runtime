"""Shared fixtures for mock-based tests (no model files required)."""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any, Callable

import os

import numpy as np
import pytest

from amadeus_lab.config import ModelConfig, resolve_model_config
from amadeus_lab.inference import EmbeddingCore

# Snapshot the developer shell's model configuration before the autouse fixture
# clears AMADEUS_LAB_* variables for the hermetic mock tests.
_ORIGINAL_LAB_ENV = {key: value for key, value in os.environ.items() if key.startswith("AMADEUS_LAB_")}


def _discover_real_model_config() -> ModelConfig | None:
    env = _ORIGINAL_LAB_ENV
    model_dir = env.get("AMADEUS_LAB_MODEL_DIR")
    if model_dir:
        config = resolve_model_config(model_dir=model_dir, env={})
        if not config.missing_files():
            return config
        return None
    model_path = env.get("AMADEUS_LAB_MODEL_PATH")
    tokenizer_path = env.get("AMADEUS_LAB_TOKENIZER_PATH")
    if model_path and tokenizer_path:
        config = resolve_model_config(model_path=model_path, tokenizer_path=tokenizer_path, env={})
        if not config.missing_files():
            return config
        return None
    candidates = [
        Path.cwd() / "models" / "multilingual-e5-small",
        Path.cwd() / "model-cache" / "Xenova" / "multilingual-e5-small",
        Path(__file__).resolve().parents[1] / "models" / "multilingual-e5-small",
    ]
    for candidate in candidates:
        if not candidate.is_dir():
            continue
        config = resolve_model_config(model_dir=candidate, env={})
        if not config.missing_files():
            return config
    return None


@pytest.fixture(scope="session")
def real_config() -> ModelConfig:
    config = _discover_real_model_config()
    if config is None:
        pytest.skip(
            "real ONNX model cache not found; set AMADEUS_LAB_MODEL_DIR to a local "
            "multilingual-e5-small directory (with onnx/model_quantized.onnx and tokenizer.json) "
            "to run real-model tests"
        )
    return config


class FakeBackend:
    """Deterministic hash-based backend with the same interface as the ONNX backend."""

    def __init__(
        self,
        dim: int = 8,
        *,
        providers: list[str] | None = None,
        load_ms: float = 1.5,
        fn: Callable[[str], Any] | None = None,
    ) -> None:
        self.dim = dim
        self.providers = list(providers or ["CPUExecutionProvider"])
        self.load_ms = load_ms
        self.calls: list[list[str]] = []
        self.closed = False
        self._fn = fn

    def encode(self, texts: list[str]) -> np.ndarray:
        batch = [str(t) for t in texts]
        self.calls.append(batch)
        if self._fn is not None:
            return np.asarray([self._fn(t) for t in batch], dtype=np.float32)
        rows = []
        for text in batch:
            digest = hashlib.sha256(text.encode("utf-8")).digest()
            base = np.frombuffer(digest, dtype=np.uint8).astype(np.float32)
            vec = np.resize(base, self.dim) + 1.0
            rows.append(vec)
        return np.asarray(rows, dtype=np.float32)

    def close(self) -> None:
        self.closed = True


@pytest.fixture(autouse=True)
def _clear_lab_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep tests independent from the developer shell's model configuration."""
    import os

    for key in list(os.environ):
        if key.startswith("AMADEUS_LAB_"):
            monkeypatch.delenv(key, raising=False)


@pytest.fixture
def make_config(tmp_path: Path) -> Callable[..., ModelConfig]:
    def _make(**overrides: Any) -> ModelConfig:
        kwargs: dict[str, Any] = {
            "model_path": tmp_path / "model_quantized.onnx",
            "tokenizer_path": tmp_path / "tokenizer.json",
            "env": {},
            "cwd": tmp_path,
        }
        kwargs.update(overrides)
        return resolve_model_config(**kwargs)

    return _make


@pytest.fixture
def model_files(make_config: Callable[..., ModelConfig]) -> ModelConfig:
    """Config whose model/tokenizer placeholders exist on disk."""
    config = make_config()
    config.model_path.parent.mkdir(parents=True, exist_ok=True)
    config.model_path.write_bytes(b"fake-onnx")
    config.tokenizer_path.write_text("{}", encoding="utf-8")
    return config


@pytest.fixture
def fake_backend() -> FakeBackend:
    return FakeBackend()


@pytest.fixture
def fake_core(make_config: Callable[..., ModelConfig], fake_backend: FakeBackend) -> tuple[EmbeddingCore, ModelConfig]:
    config = make_config()
    core = EmbeddingCore.from_backend(config, fake_backend)
    return core, config


def make_fake_core(config: ModelConfig, **backend_kwargs: Any) -> tuple[EmbeddingCore, FakeBackend]:
    backend = FakeBackend(**backend_kwargs)
    return EmbeddingCore.from_backend(config, backend), backend
