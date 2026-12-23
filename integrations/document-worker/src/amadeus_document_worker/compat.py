"""Pure-Python compatibility shim for MarkItDown's optional magika import.

MarkItDown 0.1.10 imports ``magika`` at module import time and instantiates
``magika.Magika()`` in ``MarkItDown.__init__``. Upstream magika resolves to
onnxruntime, which this worker intentionally does not depend on. The worker
validates signatures and OOXML containers itself, so a deterministic shim that
reports "unknown" (and leaves the stream position untouched) lets MarkItDown
fall back to its extension/mimetype base guess without loading any ML model.
"""
from __future__ import annotations

import sys
import types
from typing import Any


def install_magika_shim() -> None:
    """Install the lightweight magika shim into sys.modules (idempotent)."""
    existing = sys.modules.get("magika")
    if existing is not None and getattr(existing, "_amadeus_document_worker_shim", False):
        return

    module = types.ModuleType("magika")
    module._amadeus_document_worker_shim = True  # type: ignore[attr-defined]

    class _Output:
        label = "unknown"
        mime_type = "application/octet-stream"
        extensions: list[str] = []
        is_text = False
        description = "unknown"

    class _Prediction:
        output = _Output()

    class _Result:
        status = "error"
        prediction = _Prediction()

    class Magika:  # noqa: N801 - mirrors upstream class name
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def identify_stream(self, stream: Any) -> _Result:
            return _Result()

        def identify_bytes(self, data: Any) -> _Result:
            return _Result()

        def identify_path(self, path: Any) -> _Result:
            return _Result()

    module.Magika = Magika  # type: ignore[attr-defined]
    module.__all__ = ["Magika"]  # type: ignore[attr-defined]
    sys.modules["magika"] = module
