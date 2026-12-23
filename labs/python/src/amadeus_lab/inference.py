"""Shared embedding core (single implementation for CLI, worker and FastAPI).

Algorithm:
  tokenizer -> ONNX session -> mean pooling over attention_mask -> L2 normalize.

Prefixes (e5 convention):
  kind="raw"     -> no prefix (default)
  kind="query"   -> metadata.query_prefix (default "query: ")
  kind="passage" -> metadata.passage_prefix (default "passage: ")
"""
from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable, Protocol, Sequence

import numpy as np

from .config import (
    ModelConfig,
    ModelMetadata,
    DEFAULT_PROVIDER,
)
from .errors import PROTOCOL, LabError
from .metrics import process_memory_mb

VALID_KINDS = ("raw", "query", "passage")
MAX_BATCH_SIZE = 128
ZERO_NORM_EPSILON = 1e-12


# ---------------------------------------------------------------------------
# Validation / vector helpers
# ---------------------------------------------------------------------------
def validate_kind(kind: Any) -> str:
    if not isinstance(kind, str) or kind not in VALID_KINDS:
        raise LabError(
            "INVALID_INPUT",
            f"kind must be one of {list(VALID_KINDS)}, got {kind!r}",
        )
    return kind


def validate_batch_size(batch_size: Any, *, default: int = 16) -> int:
    if batch_size is None:
        return default
    if isinstance(batch_size, bool) or not isinstance(batch_size, int):
        raise LabError("INVALID_INPUT", f"batch_size must be an integer, got {batch_size!r}")
    if not 1 <= batch_size <= MAX_BATCH_SIZE:
        raise LabError("INVALID_INPUT", f"batch_size must be between 1 and {MAX_BATCH_SIZE}")
    return batch_size


def validate_texts(texts: Any, max_chars: int = 20000) -> list[str]:
    if isinstance(texts, (str, bytes)) or not isinstance(texts, (list, tuple)):
        raise LabError("INVALID_INPUT", "texts must be a list of strings")
    if len(texts) == 0:
        raise LabError("EMPTY_INPUT", "texts must contain at least one text")
    result: list[str] = []
    for index, text in enumerate(texts):
        if not isinstance(text, str):
            raise LabError("INVALID_INPUT", f"texts[{index}] must be a string")
        if not text.strip():
            raise LabError("EMPTY_INPUT", f"texts[{index}] is empty", details={"index": index})
        if len(text) > max_chars:
            raise LabError(
                "TEXT_TOO_LONG",
                f"texts[{index}] exceeds max_text_chars ({len(text)} > {max_chars})",
                details={"index": index, "length": len(text), "max": max_chars},
            )
        result.append(text)
    return result


def validate_vector(vector: Any, name: str = "vector") -> np.ndarray:
    if isinstance(vector, (str, bytes, bool)):
        raise LabError("INVALID_INPUT", f"{name} must be a 1-D numeric array")
    try:
        arr = np.asarray(vector, dtype=np.float64)
    except (TypeError, ValueError) as exc:
        raise LabError("INVALID_INPUT", f"{name} must be a 1-D numeric array") from exc
    if arr.ndim != 1 or arr.size == 0:
        raise LabError("INVALID_INPUT", f"{name} must be a non-empty 1-D array")
    if not np.all(np.isfinite(arr)):
        raise LabError("INVALID_INPUT", f"{name} must contain only finite numbers")
    return arr


def normalize_vector(vector: Any) -> np.ndarray:
    """L2-normalize a 1-D vector; zero vectors raise ZERO_VECTOR."""
    arr = validate_vector(vector)
    norm = float(np.linalg.norm(arr))
    if norm <= ZERO_NORM_EPSILON:
        raise LabError("ZERO_VECTOR", "cannot normalize a zero vector")
    return (arr / norm).astype(np.float32)


def cosine_similarity(a: Any, b: Any) -> float:
    """Cosine similarity between two 1-D vectors (dimension and zero checks)."""
    va = validate_vector(a, "a")
    vb = validate_vector(b, "b")
    if va.size != vb.size:
        raise LabError(
            "DIMENSION_MISMATCH",
            f"vector dimensions differ: {va.size} != {vb.size}",
            details={"a": int(va.size), "b": int(vb.size)},
        )
    na = float(np.linalg.norm(va))
    nb = float(np.linalg.norm(vb))
    if na <= ZERO_NORM_EPSILON or nb <= ZERO_NORM_EPSILON:
        raise LabError("ZERO_VECTOR", "cosine similarity is undefined for zero vectors")
    value = float(np.dot(va, vb) / (na * nb))
    return max(-1.0, min(1.0, value))


def round_vector(vector: Any, digits: int = 6) -> list[float]:
    result: list[float] = []
    for value in vector:
        rounded = round(float(value), digits)
        if rounded == 0:
            rounded = 0.0
        result.append(rounded)
    return result


def round_vectors(vectors: np.ndarray, digits: int = 6) -> list[list[float]]:
    return [round_vector(row, digits) for row in vectors]


# ---------------------------------------------------------------------------
# Backends
# ---------------------------------------------------------------------------
class EmbeddingBackend(Protocol):
    dim: int
    providers: list[str]
    load_ms: float

    def encode(self, texts: Sequence[str]) -> np.ndarray: ...


class OnnxEmbeddingBackend:
    """ONNX Runtime + tokenizers backend (mean pooling, no normalization)."""

    def __init__(
        self,
        model_path: str | os.PathLike[str],
        tokenizer_path: str | os.PathLike[str],
        *,
        max_length: int = 512,
        providers: Sequence[str] | None = None,
    ) -> None:
        try:
            import onnxruntime as ort
        except ImportError as exc:
            raise LabError(
                "MODEL_RUNTIME_MISSING",
                'onnxruntime is not installed. Run: pip install -e "labs/python[inference]"',
            ) from exc
        try:
            from tokenizers import Tokenizer
        except ImportError as exc:
            raise LabError(
                "MODEL_RUNTIME_MISSING",
                'tokenizers is not installed. Run: pip install -e "labs/python[inference]"',
            ) from exc

        t0 = time.perf_counter()
        requested = list(providers) if providers else [DEFAULT_PROVIDER]
        available = list(ort.get_available_providers())
        unknown = [p for p in requested if p not in available]
        if unknown:
            raise LabError(
                "INVALID_INPUT",
                f"unsupported ONNX Runtime provider(s): {unknown}; available: {available}",
            )

        try:
            tokenizer = Tokenizer.from_file(str(tokenizer_path))
            self._tokenizer = self._configure_tokenizer(tokenizer, max_length)
        except LabError:
            raise
        except Exception as exc:
            raise LabError("MODEL_LOAD_FAILED", f"failed to load tokenizer {tokenizer_path}: {exc}") from exc

        self._ort = ort
        try:
            options = ort.SessionOptions()
            self._session = ort.InferenceSession(
                str(model_path),
                sess_options=options,
                providers=requested,
            )
        except Exception as exc:
            raise LabError("MODEL_LOAD_FAILED", f"failed to load ONNX model {model_path}: {exc}") from exc

        self.input_names = [i.name for i in self._session.get_inputs()]
        self.output_names = [o.name for o in self._session.get_outputs()]
        shape = self._session.get_outputs()[0].shape
        try:
            dim = int(shape[-1])
        except (TypeError, ValueError) as exc:
            raise LabError("MODEL_LOAD_FAILED", f"cannot determine model output dimension from shape {shape!r}") from exc
        if dim <= 0:
            raise LabError("MODEL_LOAD_FAILED", f"invalid model output dimension: {dim}")
        self.dim = dim
        self.providers = list(self._session.get_providers())
        self.load_ms = (time.perf_counter() - t0) * 1000.0

    @staticmethod
    def _configure_tokenizer(tokenizer: Any, max_length: int) -> Any:
        """Support tokenizers 0.x (enable_*) and 1.x (properties + compile())."""
        if hasattr(tokenizer, "enable_truncation") and hasattr(tokenizer, "enable_padding"):
            tokenizer.enable_truncation(max_length=max_length)
            pad_id = tokenizer.token_to_id("<pad>")
            if pad_id is None:
                pad_id = 1
            tokenizer.enable_padding(pad_id=pad_id, pad_token="<pad>")
            return tokenizer
        if hasattr(tokenizer, "compile"):
            from tokenizers import Padding, Truncation

            tokenizer.truncation = Truncation(max_length=max_length)
            pad_id = 1
            try:
                probe = tokenizer.compile()
                found = probe.token_to_id("<pad>")
                if found is not None:
                    pad_id = int(found)
            except Exception:
                pass
            tokenizer.padding = Padding(pad_id=pad_id, pad_token="<pad>")
            return tokenizer.compile()
        raise LabError("MODEL_RUNTIME_MISSING", "unsupported tokenizers version")

    def encode(self, texts: Sequence[str]) -> np.ndarray:
        encodings = self._tokenizer.encode_batch(list(texts))
        input_ids = np.asarray([e.ids for e in encodings], dtype=np.int64)
        attention_mask = np.asarray([e.attention_mask for e in encodings], dtype=np.int64)
        token_type_ids = np.asarray([e.type_ids for e in encodings], dtype=np.int64)
        feeds = {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
            "token_type_ids": token_type_ids,
        }
        feeds = {k: v for k, v in feeds.items() if k in self.input_names}
        raw = self._session.run([self.output_names[0]], feeds)[0]
        last_hidden = np.asarray(raw, dtype=np.float32)
        mask = attention_mask.astype(np.float32)[..., None]
        summed = (last_hidden * mask).sum(axis=1)
        counts = np.clip(attention_mask.sum(axis=1, keepdims=True).astype(np.float32), 1.0, None)
        return (summed / counts).astype(np.float32)

    def close(self) -> None:  # pragma: no cover - best effort release
        self._session = None  # type: ignore[assignment]


# ---------------------------------------------------------------------------
# Core
# ---------------------------------------------------------------------------
class EmbeddingCore:
    """Single shared implementation: validation, prefixes, batching, normalize."""

    def __init__(
        self,
        metadata: ModelMetadata,
        backend: Any,
        *,
        providers: Sequence[str] | None = None,
        load_ms: float | None = None,
        max_text_chars: int = 20000,
    ) -> None:
        self.metadata = metadata
        self.backend = backend
        self.dim = int(metadata.dim)
        self.providers = list(
            providers or getattr(backend, "providers", None) or [metadata.provider or DEFAULT_PROVIDER]
        )
        self.load_ms = float(load_ms if load_ms is not None else getattr(backend, "load_ms", 0.0))
        self.max_text_chars = int(max_text_chars)

    @classmethod
    def from_backend(
        cls,
        config: ModelConfig,
        backend: Any,
        *,
        providers: Sequence[str] | None = None,
        load_ms: float | None = None,
    ) -> "EmbeddingCore":
        """Build a core around an arbitrary backend (used by tests and mocks)."""
        dim = int(getattr(backend, "dim"))
        backend_providers = list(getattr(backend, "providers", []) or [config.provider])
        resolved_providers = list(providers) if providers is not None else backend_providers
        metadata = config.model_metadata(
            dim=dim,
            provider=resolved_providers[0] if resolved_providers else config.provider,
        )
        return cls(
            metadata,
            backend,
            providers=resolved_providers,
            load_ms=load_ms if load_ms is not None else getattr(backend, "load_ms", 0.0),
            max_text_chars=config.max_text_chars,
        )

    def _prefixes(self, kind: str) -> str:
        validate_kind(kind)
        if kind == "query":
            return self.metadata.query_prefix
        if kind == "passage":
            return self.metadata.passage_prefix
        return ""

    def embed(self, texts: Any, *, kind: str = "raw", batch_size: Any = 16) -> np.ndarray:
        """Embed texts in input order, returning L2-normalized float32 vectors."""
        kind = validate_kind(kind)
        batch_size = validate_batch_size(batch_size)
        items = validate_texts(texts, self.max_text_chars)
        prefix = self._prefixes(kind)
        prefixed = [prefix + text for text in items]
        batches: list[np.ndarray] = []
        for start in range(0, len(prefixed), batch_size):
            batch = prefixed[start : start + batch_size]
            raw = self.backend.encode(batch)
            arr = np.asarray(raw, dtype=np.float64)
            if arr.ndim != 2:
                raise LabError(
                    "DIMENSION_MISMATCH",
                    f"backend returned {arr.ndim}-D output, expected 2-D",
                )
            if arr.shape[0] != len(batch):
                raise LabError(
                    "DIMENSION_MISMATCH",
                    f"backend returned {arr.shape[0]} rows for a batch of {len(batch)} texts",
                )
            if arr.shape[1] != self.dim:
                raise LabError(
                    "DIMENSION_MISMATCH",
                    f"backend output dimension {arr.shape[1]} != model dimension {self.dim}",
                    details={"batch": arr.shape[1], "expected": self.dim},
                )
            if not np.all(np.isfinite(arr)):
                raise LabError("INVALID_INPUT", "backend returned non-finite values")
            norms = np.linalg.norm(arr, axis=1)
            for row_index, norm in enumerate(norms):
                if float(norm) <= ZERO_NORM_EPSILON:
                    raise LabError(
                        "ZERO_VECTOR",
                        "backend returned a zero vector; cannot normalize",
                        details={"index": start + int(row_index)},
                    )
            normalized = (arr / norms[:, None]).astype(np.float32)
            batches.append(normalized)
        return np.concatenate(batches, axis=0)

    def embed_one(self, text: str, *, kind: str = "raw") -> np.ndarray:
        return self.embed([text], kind=kind)[0]

    def similarity(
        self,
        *,
        a: Any = None,
        b: Any = None,
        kind: str = "raw",
        a_vector: Any = None,
        b_vector: Any = None,
    ) -> float:
        text_mode = a is not None or b is not None
        vector_mode = a_vector is not None or b_vector is not None
        if text_mode and vector_mode:
            raise LabError("INVALID_INPUT", "provide either a/b or aVector/bVector, not both")
        if text_mode:
            if not isinstance(a, str) or not isinstance(b, str):
                raise LabError("INVALID_INPUT", "both a and b must be strings")
            validate_kind(kind)
            validate_texts([a, b], self.max_text_chars)
            vectors = self.embed([a, b], kind=kind)
            return cosine_similarity(vectors[0], vectors[1])
        if vector_mode:
            if a_vector is None or b_vector is None:
                raise LabError("INVALID_INPUT", "both aVector and bVector are required")
            return cosine_similarity(a_vector, b_vector)
        raise LabError("INVALID_INPUT", "provide a/b or aVector/bVector")

    def similarity_with_ms(self, **kwargs: Any) -> tuple[float, float]:
        t0 = time.perf_counter()
        value = self.similarity(**kwargs)
        return value, (time.perf_counter() - t0) * 1000.0

    def info(self) -> dict[str, Any]:
        return {
            "protocol": PROTOCOL,
            "model": self.metadata.model_dump(),
            "dim": self.dim,
            "providers": self.providers,
            "load_ms": round(self.load_ms, 2),
        }

    def close(self) -> None:
        closer = getattr(self.backend, "close", None)
        if callable(closer):
            try:
                closer()
            except Exception:
                pass


def load_embedding_core(
    config: ModelConfig,
    *,
    providers: Sequence[str] | None = None,
    backend: Any | None = None,
) -> EmbeddingCore:
    """Load the shared core; checks model files before importing heavy runtimes."""
    if backend is not None:
        return EmbeddingCore.from_backend(config, backend, providers=providers)
    missing = config.missing_files()
    if missing:
        raise config.file_error()
    provider_list = list(providers) if providers else [config.provider]
    onnx_backend = OnnxEmbeddingBackend(
        config.model_path,
        config.tokenizer_path,
        max_length=config.max_length,
        providers=provider_list,
    )
    return EmbeddingCore.from_backend(config, onnx_backend)


# ---------------------------------------------------------------------------
# Lazy service (used by HTTP / health)
# ---------------------------------------------------------------------------
class InferenceService:
    """Lazy-loading model holder shared by API tests and /health reporting."""

    def __init__(
        self,
        config: ModelConfig,
        core_factory: Callable[[ModelConfig], EmbeddingCore] | None = None,
    ) -> None:
        self.config = config
        self._core_factory = core_factory or (lambda cfg: load_embedding_core(cfg))
        self._core: EmbeddingCore | None = None
        self._load_error: LabError | None = None
        self._lock = threading.Lock()

    @property
    def core(self) -> EmbeddingCore | None:
        return self._core

    @property
    def model_loaded(self) -> bool:
        return self._core is not None

    @property
    def status(self) -> str:
        if self._core is not None:
            return "ready"
        if self._load_error is not None:
            return "model_missing"
        if self.config.missing_files():
            return "model_missing"
        return "loading"

    @property
    def load_error(self) -> LabError | None:
        if self._load_error is not None:
            return self._load_error
        missing = self.config.missing_files()
        if self._core is None and missing:
            return self.config.file_error()
        return None

    def configured_metadata(self) -> dict[str, Any]:
        return self.config.model_metadata().model_dump()

    def model_metadata(self) -> dict[str, Any]:
        if self._core is not None:
            return self._core.metadata.model_dump()
        return self.config.model_metadata().model_dump()

    def ensure_loaded(self) -> EmbeddingCore:
        if self._core is not None:
            return self._core
        with self._lock:
            if self._core is not None:
                return self._core
            if self._load_error is not None:
                if self._load_error.code == "MODEL_NOT_FOUND" and not self.config.missing_files():
                    self._load_error = None  # files appeared later; allow retry
                else:
                    raise self._load_error
            if self.config.missing_files():
                error = self.config.file_error()
                self._load_error = error
                raise error
            try:
                core = self._core_factory(self.config)
            except LabError as exc:
                self._load_error = exc
                raise
            except Exception as exc:
                error = LabError("MODEL_LOAD_FAILED", f"failed to load model: {exc}")
                self._load_error = error
                raise error from exc
            self._core = core
            return core

    def health(self) -> dict[str, Any]:
        core = self._core
        error = self.load_error
        return {
            "status": self.status,
            "model_loaded": core is not None,
            "service_ready": True,
            "protocol": PROTOCOL,
            "model": core.metadata.model_dump() if core is not None else self.config.model_metadata().model_dump(),
            "dim": core.dim if core is not None else None,
            "providers": list(core.providers) if core is not None else [self.config.provider],
            "load_ms": round(core.load_ms, 2) if core is not None else None,
            "memory": process_memory_mb(),
            "error": error.to_dict() if error is not None else None,
            "pid": os.getpid(),
        }

    def close(self) -> None:
        with self._lock:
            if self._core is not None:
                self._core.close()
                self._core = None
