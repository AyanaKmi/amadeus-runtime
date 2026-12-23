"""Stdio JSONL worker speaking `ta01-lab-protocol-1`.

Transport rules:
  - stdin/stdout are UTF-8 line-delimited JSON (one object per line), even on Windows.
  - stdout carries protocol data only; all logs go to stderr.
  - Requests: {"id": ..., "method": "health"|"embed"|"similarity"|"shutdown", ...}
  - Responses: {"id": ..., "ok": true, ...} or {"id": ..., "ok": false, "error": {"code", "message"}}
  - Invalid JSON / invalid params return an error and the worker keeps serving.
  - Node.js does NOT start this worker automatically; it is experiment-only.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback
from typing import Any, Callable, TextIO

from .config import ModelConfig, add_model_cli_arguments, config_from_args
from .errors import PROTOCOL, LabError
from .inference import (
    EmbeddingCore,
    load_embedding_core,
    round_vector,
)
from .metrics import process_memory_mb


def _reconfigure(stream: Any, mode: str) -> None:
    reconfigure = getattr(stream, "reconfigure", None)
    if callable(reconfigure):
        try:
            reconfigure(encoding="utf-8")
        except Exception:
            pass


def _write_json(stdout: TextIO, payload: dict[str, Any]) -> None:
    stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    stdout.flush()


def _log(stderr: TextIO, message: str) -> None:
    stderr.write(message.rstrip("\n") + "\n")
    stderr.flush()


def build_ready_event(core: EmbeddingCore) -> dict[str, Any]:
    return {
        "event": "ready",
        "protocol": PROTOCOL,
        "model": core.metadata.model_dump(),
        "dim": core.dim,
        "providers": core.providers,
        "load_ms": round(core.load_ms, 2),
        "pid": os.getpid(),
    }


def _request_embed(core: EmbeddingCore, req: dict[str, Any], req_id: Any) -> dict[str, Any]:
    texts = req.get("texts")
    kind = req.get("kind", "raw")
    batch_size = req.get("batch_size", 16)
    t0 = time.perf_counter()
    vectors = core.embed(texts, kind=kind, batch_size=batch_size)
    ms = (time.perf_counter() - t0) * 1000.0
    return {
        "id": req_id,
        "ok": True,
        "vectors": [round_vector(row) for row in vectors],
        "dim": int(vectors.shape[1]),
        "count": int(vectors.shape[0]),
        "kind": kind,
        "model": core.metadata.model_dump(),
        "ms": round(ms, 3),
    }


def _request_similarity(core: EmbeddingCore, req: dict[str, Any], req_id: Any) -> dict[str, Any]:
    a = req.get("a")
    b = req.get("b")
    a_vector = req.get("aVector")
    b_vector = req.get("bVector")
    kind = req.get("kind", "raw")
    text_mode = a is not None or b is not None
    vector_mode = a_vector is not None or b_vector is not None
    t0 = time.perf_counter()
    similarity = core.similarity(
        a=a,
        b=b,
        kind=kind,
        a_vector=a_vector,
        b_vector=b_vector,
    )
    ms = (time.perf_counter() - t0) * 1000.0
    return {
        "id": req_id,
        "ok": True,
        "similarity": round(similarity, 6),
        "mode": "vector" if vector_mode and not text_mode else "text",
        "ms": round(ms, 3),
    }


def handle_request(core: EmbeddingCore, req: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    """Handle one parsed request. Returns (response, should_shutdown)."""
    req_id = req.get("id")
    method = req.get("method")
    if not isinstance(method, str):
        raise LabError("INVALID_INPUT", "method must be a string")
    if method == "health":
        response = {
            "id": req_id,
            "ok": True,
            "status": "ready",
            "protocol": PROTOCOL,
            "model": core.metadata.model_dump(),
            "dim": core.dim,
            "providers": core.providers,
            "load_ms": round(core.load_ms, 2),
            "memory": process_memory_mb(),
            "pid": os.getpid(),
        }
        return response, False
    if method == "embed":
        return _request_embed(core, req, req_id), False
    if method == "similarity":
        return _request_similarity(core, req, req_id), False
    if method == "shutdown":
        return {"id": req_id, "ok": True, "shutting_down": True}, True
    raise LabError("UNKNOWN_METHOD", f"unknown method: {method}")


def serve(
    core: EmbeddingCore,
    *,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
    stderr: TextIO | None = None,
) -> int:
    """Run the JSONL loop over the given streams until shutdown or EOF."""
    in_stream = sys.stdin if stdin is None else stdin
    out_stream = sys.stdout if stdout is None else stdout
    err_stream = sys.stderr if stderr is None else stderr
    _reconfigure(in_stream, "r")
    _reconfigure(out_stream, "w")
    _reconfigure(err_stream, "w")

    _write_json(out_stream, build_ready_event(core))

    for raw_line in in_stream:
        line = raw_line.strip()
        if not line:
            continue
        req: Any = None
        try:
            try:
                req = json.loads(line)
            except json.JSONDecodeError as exc:
                raise LabError(
                    "INVALID_JSON",
                    f"invalid JSON at line {exc.lineno} column {exc.colno}: {exc.msg}",
                ) from exc
            if not isinstance(req, dict):
                raise LabError("INVALID_INPUT", "request must be a JSON object")
            response, should_shutdown = handle_request(core, req)
            _write_json(out_stream, response)
            if should_shutdown:
                return 0
        except LabError as exc:
            req_id = req.get("id") if isinstance(req, dict) else None
            _write_json(out_stream, {"id": req_id, "ok": False, "error": exc.to_dict()})
            _log(err_stream, f"[amadeus-lab worker] request error: {exc}")
        except Exception as exc:
            req_id = req.get("id") if isinstance(req, dict) else None
            _write_json(
                out_stream,
                {"id": req_id, "ok": False, "error": {"code": "INTERNAL_ERROR", "message": str(exc)}},
            )
            _log(err_stream, f"[amadeus-lab worker] internal error: {exc}\n{traceback.format_exc()}")
    return 0


def run_worker_with_config(
    config: ModelConfig,
    *,
    core_factory: Callable[[ModelConfig], EmbeddingCore] | None = None,
) -> int:
    """Load the model and serve; emits an error event on stdout if startup fails."""
    _reconfigure(sys.stdin, "r")
    _reconfigure(sys.stdout, "w")
    _reconfigure(sys.stderr, "w")
    try:
        factory = core_factory or (lambda cfg: load_embedding_core(cfg))
        core = factory(config)
    except LabError as exc:
        _write_json(sys.stdout, {"event": "error", "protocol": PROTOCOL, "ok": False, "error": exc.to_dict()})
        _log(sys.stderr, f"[amadeus-lab worker] startup failed: {exc}")
        return exc.exit_code or 1
    except Exception as exc:
        error = {"code": "INTERNAL_ERROR", "message": str(exc)}
        _write_json(sys.stdout, {"event": "error", "protocol": PROTOCOL, "ok": False, "error": error})
        _log(sys.stderr, f"[amadeus-lab worker] internal startup error: {exc}\n{traceback.format_exc()}")
        return 1
    try:
        return serve(core)
    except KeyboardInterrupt:  # pragma: no cover - signal path
        return 0
    finally:
        core.close()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="amadeus-lab worker",
        description="Run the stdio JSONL embedding worker (protocol ta01-lab-protocol-1).",
    )
    add_model_cli_arguments(parser)
    return parser


def main(argv: list[str] | None = None, *, core_factory: Callable[[ModelConfig], EmbeddingCore] | None = None) -> int:
    _reconfigure(sys.stdin, "r")
    _reconfigure(sys.stdout, "w")
    _reconfigure(sys.stderr, "w")
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        config = config_from_args(args)
    except LabError as exc:
        _write_json(sys.stdout, {"event": "error", "protocol": PROTOCOL, "ok": False, "error": exc.to_dict()})
        _log(sys.stderr, f"[amadeus-lab worker] startup failed: {exc}")
        return exc.exit_code or 1
    return run_worker_with_config(config, core_factory=core_factory)


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
