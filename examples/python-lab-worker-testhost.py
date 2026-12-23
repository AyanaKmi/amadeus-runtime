"""Test host for the migrated Python Lab worker protocol.

Runs the real `amadeus_lab.worker.serve` JSONL loop with a deterministic
hash-derived test backend (4 dimensions). This validates Node <-> Python worker
framing and arithmetic only; it is NOT a semantic model or real inference.
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "labs" / "python" / "src"))

from amadeus_lab.config import resolve_model_config  # noqa: E402
from amadeus_lab.inference import EmbeddingCore  # noqa: E402
from amadeus_lab.worker import serve  # noqa: E402


class DeterministicHashBackend:
    dim = 4
    providers = ["CPUExecutionProvider"]
    load_ms = 1.0

    def encode(self, texts):
        rows = []
        for text in texts:
            digest = hashlib.sha256(text.encode("utf-8")).digest()
            base = np.frombuffer(digest, dtype=np.uint8).astype(np.float32)
            rows.append(np.resize(base, self.dim) + 1.0)
        return np.asarray(rows, dtype=np.float32)


def main() -> int:
    config = resolve_model_config(model_path="test-host-placeholder.onnx", tokenizer_path="test-host-placeholder.json", env={})
    core = EmbeddingCore.from_backend(config, DeterministicHashBackend())
    try:
        return serve(core)
    finally:
        core.close()


if __name__ == "__main__":
    raise SystemExit(main())
